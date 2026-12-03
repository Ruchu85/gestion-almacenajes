/**
 * Listado completo de Salidas: TODAS las salidas de mercancía, sean o no un
 * movimiento de stock.
 *
 * `outbound_movements` solo guarda lo que mueve el stock del almacén: salidas
 * directas, retiradas de puestas DENTRO de plancha, la auto-salida de fin de
 * plancha y los rebases. Las retiradas de camión POSTERIORES al fin de
 * plancha no tienen movimiento (esa mercancía ya salió del stock con la
 * auto-salida) y las devoluciones tampoco; sin añadirlas, la pantalla Salidas
 * no enseñaba todos los camiones de un día (caso real: Avilés / CEBADA,
 * 01-02/10/2026, puesta D02600712_30-1).
 *
 * Al juntarlo todo la suma de cantidades cuenta dos veces lo traspasado (la
 * auto-salida y luego los camiones que lo retiran). Decisión del usuario
 * (03/12/2026): se muestran todas igualmente, cada una con su tipo.
 *
 * Módulo puro: no toca la base de datos.
 */
import type { OutboundMovementWithRelations, SalidaListado, TipoSalida } from "@/types";

export const TIPO_SALIDA_LABEL: Record<TipoSalida, string> = {
  directa: "Salida directa",
  retirada_plancha: "Retirada en plancha",
  retirada_tras_plancha: "Retirada tras plancha",
  devolucion: "Devolución",
  auto_salida: "Auto-salida fin de plancha",
  rebase: "Rebase",
};

/** Orden de los tipos en el filtro. */
export const TIPOS_SALIDA: TipoSalida[] = [
  "directa",
  "retirada_plancha",
  "retirada_tras_plancha",
  "devolucion",
  "auto_salida",
  "rebase",
];

/** Retirada de una puesta sin movimiento de stock propio, con su puesta. */
export interface RetiradaSinMovimiento {
  id: string;
  puesta_id: string;
  fecha_salida: string;
  cantidad: number;
  matricula: string | null;
  comentarios: string | null;
  created_by: string | null;
  created_at: string;
  puesta: {
    id: string;
    numero_contrato: string | null;
    fecha_fin_plancha: string;
    warehouse_id: string;
    product_id: string;
    customer_id: string | null;
    warehouse: { id: string; code: string; name: string };
    product: { id: string; code: string; name: string; unit: string };
    customer: { id: string; name: string } | null;
  };
}

/**
 * ¿Esta retirada real de una puesta NO tiene movimiento de stock propio?
 * Las de dentro de plancha con cantidad positiva sí lo tienen (su espejo);
 * las posteriores al fin de plancha y las negativas (devoluciones), no.
 */
export function esRetiradaSinMovimiento(s: {
  fecha_salida: string;
  cantidad: number;
  fecha_fin_plancha: string;
}): boolean {
  return s.cantidad < 0 || s.fecha_salida > s.fecha_fin_plancha;
}

/** Tipo de un movimiento de stock de salida. */
export function tipoDeMovimiento(m: OutboundMovementWithRelations): TipoSalida {
  if (!m.from_puesta) return "directa";
  if (m.salida_parcial?.tipo === "plancha") return "auto_salida";
  if (m.salida_parcial?.tipo === "real") return "retirada_plancha";
  // Sin salida parcial vinculada: rebases y movimientos antiguos anteriores
  // al vínculo (migración 016), que se reconocen por su comentario.
  const c = (m.comments ?? "").toLowerCase();
  if (c.startsWith("rebase")) return "rebase";
  if (c.startsWith("auto-salida")) return "auto_salida";
  return "retirada_plancha";
}

/** Convierte una retirada sin movimiento en una fila del listado. */
function filaDeRetirada(r: RetiradaSinMovimiento): SalidaListado {
  const p = r.puesta;
  return {
    // Prefijo para que nunca choque con el id de un movimiento de stock.
    id: `sp-${r.id}`,
    warehouse_id: p.warehouse_id,
    product_id: p.product_id,
    customer_id: p.customer_id,
    quantity: Number(r.cantidad),
    movement_date: r.fecha_salida,
    free_days: 0,
    comments: r.comentarios,
    created_by: r.created_by,
    created_at: r.created_at,
    updated_at: r.created_at,
    numero_albaran: null,
    matricula: r.matricula,
    from_puesta: true,
    puesta_id: p.id,
    salida_parcial_id: r.id,
    warehouse: p.warehouse,
    product: p.product,
    customer: p.customer,
    puesta: { id: p.id, numero_contrato: p.numero_contrato },
    salida_parcial: { id: r.id, matricula: r.matricula, tipo: "real" },
    tipo_salida: Number(r.cantidad) < 0 ? "devolucion" : "retirada_tras_plancha",
    sin_movimiento_stock: true,
  };
}

/** Junta movimientos de stock y retiradas sin movimiento, de más reciente a más antigua. */
export function construirListadoSalidas(
  movimientos: OutboundMovementWithRelations[],
  retiradas: RetiradaSinMovimiento[]
): SalidaListado[] {
  const filas: SalidaListado[] = [
    ...movimientos.map((m) => ({ ...m, tipo_salida: tipoDeMovimiento(m), sin_movimiento_stock: false })),
    ...retiradas.map(filaDeRetirada),
  ];
  return filas.sort(
    (a, b) => b.movement_date.localeCompare(a.movement_date) || a.id.localeCompare(b.id)
  );
}
