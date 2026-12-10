"use server";

import { createClient, createServiceClient } from "@/lib/supabase/server";
import { marcarSalidasDirectasDuplicadas } from "@/lib/salidas-directas-duplicadas";
import { extractSalidasFromPdf, extractPesadasVerification, type Motor } from "@/lib/gemini";
import { estadoMotorAlternativo, MISTRAL_MODEL, type EstadoMotorAlternativo } from "@/lib/mistral";
import {
  buildProposals,
  buildResumenAlerts,
  filterByText,
  normalizeLineUnits,
} from "@/services/pdf-import.service";
import { compareExtractionPasses, pesadasUtiles } from "@/services/pdf-audit.service";
import { pdfVerificacionSchema } from "@/validations/pdf-audit.schema";
import { formatNumber } from "@/utils/format";
import { PuestasService } from "@/services/puestas.service";
import { createSalidaParcial } from "@/app/(dashboard)/puestas/actions";
import { upsertMatricula } from "@/lib/actions/matriculas";
import {
  parsePdfExtraction,
  pdfConfirmSchema,
  pdfConfirmNormalesSchema,
  type PdfAnalysisResult,
  type PdfConfirmItem,
  type PdfConfirmNormalItem,
} from "@/validations/pdf-import.schema";

const MAX_PDF_BYTES = 15 * 1024 * 1024; // 15 MB

// Modelos y presupuestos viven en lib/gemini.ts, compartidos con la auditoría
// (lib/actions/pdf-audit.ts) para que las dos rutas no puedan divergir.

// ============================================================
// ANALIZAR — extrae del PDF y propone (NUNCA graba)
// ============================================================

export async function analyzePdfAction(
  formData: FormData
): Promise<{ data?: PdfAnalysisResult; error?: string; motorAlternativo?: EstadoMotorAlternativo }> {
  // Motor de lectura. Por defecto Gemini SIEMPRE. "mistral" solo llega aquí
  // cuando el usuario lo ha aceptado a mano en el diálogo tras un fallo.
  const motor: Motor = formData.get("motor") === "mistral" ? "mistral" : "gemini";
  /**
   * Qué se le puede ofrecer al usuario si falla la IA. Se acompaña SOLO a los
   * errores de la IA, no a los de validación del archivo: cambiar de motor no
   * arregla un PDF de 20 MB. Cuando no hay motor alternativo configurado se
   * dice explícitamente, para que "no sale el botón" nunca vuelva a ser un
   * silencio sin explicación.
   */
  const motorAlternativo = estadoMotorAlternativo(motor);
  // 1. Auth
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return { error: "Sesión no válida. Vuelve a iniciar sesión." };

  // 2. Validar archivo
  const file = formData.get("file");
  if (!(file instanceof File)) return { error: "No se ha recibido ningún archivo." };
  if (file.type !== "application/pdf") return { error: "El archivo debe ser un PDF." };
  if (file.size === 0) return { error: "El PDF está vacío." };
  if (file.size > MAX_PDF_BYTES) return { error: "El PDF supera el tamaño máximo (15 MB)." };

  // 3. Extraer — DOS lecturas del mismo documento, en paralelo. La segunda usa
  //    un prompt distinto y enfocado solo en las cantidades: si las dos
  //    lecturas no coinciden en una cifra, es que ese número no se lee de forma
  //    estable y el usuario tiene que mirarlo antes de grabar.
  //
  //    Con motor 'mistral' la verificación se OMITE: se llega ahí porque Gemini
  //    no responde, así que la segunda lectura fallaría igual y solo añadiría
  //    espera. Se degrada al mismo aviso de "cantidades sin contrastar" que ya
  //    existe para cuando la verificación falla.
  const base64 = Buffer.from(await file.arrayBuffer()).toString("base64");
  const [principal, verificacion] = await Promise.allSettled([
    extractSalidasFromPdf(base64, motor),
    motor === "gemini"
      ? extractPesadasVerification(base64)
      : Promise.reject(new Error("Verificación omitida al leer con un motor alternativo.")),
  ]);

  if (principal.status === "rejected") {
    return {
      error: (principal.reason as Error)?.message ?? "No se pudo analizar el PDF.",
      motorAlternativo,
    };
  }

  // Lectura TOLERANTE: descarta fila a fila lo que no es una salida grabable en
  // vez de tirar el documento entero. Ver parsePdfExtraction para el porqué (un
  // bloque de entradas coló 69 filas basura y se perdieron 18 buenas).
  const parsed = parsePdfExtraction(principal.value);
  if (!parsed.ok) {
    return { error: parsed.error, motorAlternativo };
  }

  // 4. Cargar maestros y puestas abiertas
  const [summaryRes, warehousesRes, productsRes] = await Promise.all([
    new PuestasService(supabase).getAllSummary(),
    supabase.from("warehouses").select("id, name").eq("active", true),
    supabase.from("products").select("id, name, unit").eq("active", true),
  ]);

  if (summaryRes.error || !summaryRes.data) {
    return { error: summaryRes.error ?? "No se pudieron cargar las puestas a disposición." };
  }
  const abiertas = summaryRes.data.filter((p) => p.estado === "abierta");
  const warehouses = warehousesRes.data ?? [];
  const products = productsRes.data ?? [];

  // 5. Normalizar unidades (p. ej. el listado de pesadas viene en kg y el
  //    sistema gestiona el producto en TNS) y construir propuestas.
  const lineas = normalizeLineUnits(parsed.lineas, products);
  const proposals = buildProposals(lineas, abiertas);

  // 5.b Contrastar con el resumen de saldos del informe (KG RETIRADOS por
  //     cliente de la primera página): todo cliente que retira debe tener una
  //     puesta abierta a su nombre, y los kilos deben cuadrar con las pesadas.
  const alerts = buildResumenAlerts(parsed.resumen_clientes, proposals, abiertas, products);

  // 5.c Cruzar la segunda lectura contra la principal. Las discrepancias se
  //     cuelgan de la propia fila para que salten a la vista en el diálogo.
  const verificado =
    verificacion.status === "fulfilled"
      ? pdfVerificacionSchema.safeParse(verificacion.value)
      : null;

  if (verificado?.success) {
    // buildProposals genera el id de cada fila con esta misma fórmula.
    const ids = lineas.map((l, i) => `${i}-${l.matricula}-${l.cantidad}`);
    const comparacion = compareExtractionPasses(
      lineas,
      ids,
      // La segunda lectura pasa por el MISMO filtro que la principal: si el
      // documento trae un bloque de entradas, también puede colárselas, y sin
      // esto aparecerían como decenas de "pesadas que la principal no ha
      // listado" — un aviso rojo alarmante y falso.
      pesadasUtiles(verificado.data.pesadas)
    );

    for (const proposal of proposals) {
      const check = comparacion.byLineId.get(proposal.id);
      proposal.verificacion = check ?? null;
      if (check && !check.coincide) {
        const leido = proposal.line.cantidad_origen ?? proposal.line.cantidad;
        const unidad = proposal.line.unidad_origen ?? proposal.line.unidad ?? "";
        proposal.warnings.push(
          `Las dos lecturas del PDF no coinciden en la cantidad: ${formatNumber(leido)} frente a ` +
            `${formatNumber(check.neto)} ${unidad}. Comprueba esta cifra en el documento antes de grabarla.`
        );
      }
    }

    if (comparacion.soloEnVerificacion.length > 0) {
      alerts.push({
        level: "error",
        cliente: "",
        message:
          `La segunda lectura del PDF encontró ${comparacion.soloEnVerificacion.length} pesada(s) que ` +
          `la principal no ha listado (netos: ${comparacion.soloEnVerificacion
            .map((p) => formatNumber(p.neto))
            .join(", ")}). Revisa el documento: puede que falten filas por importar.`,
      });
    }
  } else if (verificacion.status === "rejected" || verificado?.success === false) {
    alerts.push({
      level: "warning",
      cliente: "",
      message:
        motor === "mistral"
          ? `Este documento lo ha leído el motor alternativo (${MISTRAL_MODEL}) porque Gemini no ` +
            "respondió. Al no haber una segunda lectura con la que contrastar, NINGUNA cantidad " +
            "está verificada: compruébalas todas contra el papel antes de grabarlas."
          : "No se ha podido hacer la segunda lectura de verificación del PDF, así que las cantidades " +
            "no se han podido contrastar. Revísalas con más atención de lo habitual.",
    });
  }

  // 6. Resolver almacén y producto para filas de tipo 'normal' (salidas directas)
  for (const proposal of proposals.filter((p) => p.tipo === "normal")) {
    const almacenRaw = proposal.line.almacen ?? "";
    const productoRaw = proposal.line.producto ?? "";

    const whMatches = filterByText(warehouses, almacenRaw, (w) => w.name);
    if (whMatches.length > 0) {
      proposal.resolvedWarehouseId = whMatches[0].id;
      proposal.resolvedWarehouseName = whMatches[0].name;
      if (whMatches.length > 1) {
        proposal.warnings.push(
          `El almacén "${almacenRaw}" encaja con ${whMatches.length} almacenes (${whMatches
            .map((w) => w.name)
            .join(", ")}). Se propone el primero; revísalo.`
        );
      }
    }

    const prMatches = filterByText(products, productoRaw, (p) => p.name);
    if (prMatches.length > 0) {
      proposal.resolvedProductId = prMatches[0].id;
      proposal.resolvedProductName = prMatches[0].name;
      if (prMatches.length > 1) {
        proposal.warnings.push(
          `El producto "${productoRaw}" encaja con ${prMatches.length} productos (${prMatches
            .map((p) => p.name)
            .join(", ")}). Se propone el primero; revísalo.`
        );
      }
    }

    if (!proposal.resolvedWarehouseId || !proposal.resolvedProductId) {
      const missingParts: string[] = [];
      if (!proposal.resolvedWarehouseId) missingParts.push(`almacén "${almacenRaw || "desconocido"}"`);
      if (!proposal.resolvedProductId) missingParts.push(`producto "${productoRaw || "desconocido"}"`);
      proposal.warnings.push(
        `No se pudo identificar el ${missingParts.join(" ni el ")} en el sistema. Revisa el nombre.`
      );
    }
  }

  // 6.b Comprobar stock físico para las salidas directas resueltas. Que el
  //     nombre del almacén/producto encaje no basta: si en Nogueira no hay
  //     stock de DDG DE MAIZ, proponerla como salida directa la daría por
  //     buena sin poder llegar a grabarse nunca (la BD no admite stock
  //     negativo). Stock = entradas − salidas de todo el histórico, igual que
  //     valida MovementsService.create() al dar de alta una salida a mano.
  const normalesResueltas = proposals.filter(
    (p) => p.tipo === "normal" && p.resolvedWarehouseId && p.resolvedProductId
  );
  if (normalesResueltas.length > 0) {
    const warehouseIds = [...new Set(normalesResueltas.map((p) => p.resolvedWarehouseId!))];
    const productIds = [...new Set(normalesResueltas.map((p) => p.resolvedProductId!))];

    const [inboundRes, outboundRes] = await Promise.all([
      supabase
        .from("inbound_movements")
        .select("warehouse_id, product_id, quantity")
        .in("warehouse_id", warehouseIds)
        .in("product_id", productIds),
      supabase
        .from("outbound_movements")
        .select("warehouse_id, product_id, quantity")
        .in("warehouse_id", warehouseIds)
        .in("product_id", productIds),
    ]);

    const stockPorPar = new Map<string, number>();
    const key = (whId: string, prId: string) => `${whId}::${prId}`;
    for (const m of inboundRes.data ?? []) {
      const k = key(m.warehouse_id, m.product_id);
      stockPorPar.set(k, (stockPorPar.get(k) ?? 0) + Number(m.quantity));
    }
    for (const m of outboundRes.data ?? []) {
      const k = key(m.warehouse_id, m.product_id);
      stockPorPar.set(k, (stockPorPar.get(k) ?? 0) - Number(m.quantity));
    }

    for (const proposal of normalesResueltas) {
      const disponible = stockPorPar.get(key(proposal.resolvedWarehouseId!, proposal.resolvedProductId!)) ?? 0;
      proposal.stockDisponible = disponible;

      if (proposal.line.cantidad > disponible) {
        proposal.stockInsuficiente = true;
        proposal.warnings.push(
          disponible <= 0
            ? `No hay stock de "${proposal.resolvedProductName}" en ${proposal.resolvedWarehouseName}. No se puede registrar esta salida directa.`
            : `Solo quedan ${formatNumber(disponible)} de "${proposal.resolvedProductName}" en ${proposal.resolvedWarehouseName}, y la línea pide ${formatNumber(proposal.line.cantidad)}. No se puede registrar esta salida directa.`
        );
      }
    }
  }

  // 6.c Duplicados de salidas directas: la misma pesada importada dos veces.
  await marcarSalidasDirectasDuplicadas(supabase, proposals);

  // 7. Detección de duplicados (requiere DB): misma puesta + fecha + matrícula + cantidad
  const puestaIds = [
    ...new Set(proposals.filter((p) => p.match).map((p) => p.match!.puesta_id)),
  ];
  if (puestaIds.length > 0) {
    const { data: existentes } = await supabase
      .from("salidas_parciales")
      .select("puesta_id, fecha_salida, matricula, cantidad")
      .in("puesta_id", puestaIds);

    for (const proposal of proposals) {
      if (!proposal.match) continue;
      const dup = (existentes ?? []).some(
        (s) =>
          s.puesta_id === proposal.match!.puesta_id &&
          s.fecha_salida === proposal.line.fecha &&
          (s.matricula ?? "").toUpperCase() === proposal.line.matricula.toUpperCase() &&
          Math.abs(Number(s.cantidad) - proposal.line.cantidad) < 0.01
      );
      if (dup) {
        proposal.warnings.push("Ya existe una salida idéntica registrada para esta puesta.");
        // Lo normal es que sea una salida ya grabada, así que nunca se propone
        // como buena: baja a "Revisar" para que no venga marcada y la valide
        // el usuario antes de arriesgarse a duplicarla.
        proposal.confidence = "media";
      }
    }
  }

  return { data: { proposals, alerts, descartadas: parsed.descartadas } };
}

// ============================================================
// CONFIRMAR — graba las salidas seleccionadas (reutiliza la
// lógica existente de createSalidaParcial: plancha, outbound,
// auto-finalización, etc.)
// ============================================================

export interface ConfirmResult {
  id: string;
  matricula: string;
  cantidad: number;
  ok: boolean;
  error?: string;
  /** La fila ya estaba grabada (reintento tras un corte): no se ha vuelto a grabar. */
  yaExistia?: boolean;
}

/**
 * Ventana en la que una fila IDÉNTICA (mismo destino, fecha, matrícula,
 * cantidad y comentario de traza) se considera un reintento y no se graba
 * otra vez. El comentario lleva ticket/remolque del documento, así que dos
 * camiones distintos no coinciden. Caso real 10/12/2026: un corte por tiempo
 * a mitad de 44 filas y dos reintentos dejaron 64 retiradas grabadas.
 */
const VENTANA_REINTENTO_MS = 6 * 60 * 60 * 1000;

function desdeVentanaReintento(): string {
  return new Date(Date.now() - VENTANA_REINTENTO_MS).toISOString();
}

export async function confirmSalidasAction(
  items: PdfConfirmItem[]
): Promise<{ data?: ConfirmResult[]; error?: string }> {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return { error: "Sesión no válida. Vuelve a iniciar sesión." };

  const parsed = pdfConfirmSchema.safeParse({ items });
  if (!parsed.success) {
    return { error: parsed.error.errors[0]?.message ?? "Datos de confirmación inválidos." };
  }

  const results: ConfirmResult[] = [];
  const serviceClient = await createServiceClient();

  for (const item of parsed.data.items) {
    const comentarios = item.comentarios ?? "Registrada desde PDF";

    // ¿Reintento de una fila que ya se grabó en un intento anterior?
    let existente = serviceClient
      .from("salidas_parciales")
      .select("id")
      .eq("puesta_id", item.puesta_id)
      .eq("tipo", "real")
      .eq("fecha_salida", item.fecha_salida)
      .eq("cantidad", item.cantidad)
      .eq("comentarios", comentarios)
      .gte("created_at", desdeVentanaReintento())
      .limit(1);
    existente = item.matricula ? existente.eq("matricula", item.matricula) : existente.is("matricula", null);
    const { data: yaGrabada } = await existente;
    if (yaGrabada && yaGrabada.length > 0) {
      results.push({
        id: item.puesta_id,
        matricula: item.matricula,
        cantidad: item.cantidad,
        ok: true,
        yaExistia: true,
      });
      continue;
    }

    const res = await createSalidaParcial(
      {
        puesta_id: item.puesta_id,
        fecha_salida: item.fecha_salida,
        matricula: item.matricula,
        cantidad: item.cantidad,
        n_camion: item.n_camion ?? null,
        comentarios,
      },
      item.cantidad_pendiente,
      true // el usuario ya revisó los avisos en la propuesta
    );

    results.push({
      id: item.puesta_id,
      matricula: item.matricula,
      cantidad: item.cantidad,
      ok: !res.error,
      error: res.error,
    });
  }

  return { data: results };
}

// ============================================================
// CONFIRMAR SALIDAS NORMALES — outbound_movements directos
// (sin puesta a disposición: salidas propias desde puerto)
// ============================================================

export async function confirmSalidasNormalesAction(
  items: PdfConfirmNormalItem[]
): Promise<{ data?: ConfirmResult[]; error?: string }> {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return { error: "Sesión no válida. Vuelve a iniciar sesión." };

  const parsed = pdfConfirmNormalesSchema.safeParse({ items });
  if (!parsed.success) {
    return { error: parsed.error.errors[0]?.message ?? "Datos de confirmación inválidos." };
  }

  const serviceClient = await createServiceClient();
  const results: ConfirmResult[] = [];

  for (const item of parsed.data.items) {
    const comments = `Salida propia${item.matricula ? ` — matrícula: ${item.matricula}` : ""}${item.comentarios ? ` — ${item.comentarios}` : ""} · Importada desde ${item.origen ?? "PDF"}`;

    // ¿Reintento de una fila que ya se grabó en un intento anterior?
    const { data: yaGrabada } = await serviceClient
      .from("outbound_movements")
      .select("id")
      .eq("warehouse_id", item.warehouse_id)
      .eq("product_id", item.product_id)
      .eq("movement_date", item.fecha_salida)
      .eq("quantity", item.cantidad)
      .eq("from_puesta", false)
      .eq("comments", comments)
      .gte("created_at", desdeVentanaReintento())
      .limit(1);
    if (yaGrabada && yaGrabada.length > 0) {
      results.push({
        id: `normal-${item.warehouse_id}-${item.fecha_salida}`,
        matricula: item.matricula,
        cantidad: item.cantidad,
        ok: true,
        yaExistia: true,
      });
      continue;
    }

    const { error } = await serviceClient.from("outbound_movements").insert({
      warehouse_id: item.warehouse_id,
      product_id: item.product_id,
      quantity: item.cantidad,
      movement_date: item.fecha_salida,
      free_days: 0,
      customer_id: null,
      comments,
      matricula: item.matricula ?? null,
      from_puesta: false,
      created_by: user.id,
    });

    if (!error && item.matricula) {
      await upsertMatricula(item.matricula);
    }

    results.push({
      id: `normal-${item.warehouse_id}-${item.fecha_salida}`,
      matricula: item.matricula,
      cantidad: item.cantidad,
      ok: !error,
      error: error?.message,
    });
  }

  return { data: results };
}
