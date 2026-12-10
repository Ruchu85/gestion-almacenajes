import { confirmSalidasAction, confirmSalidasNormalesAction } from "@/lib/actions/pdf-import";
import type { PdfConfirmItem, PdfConfirmNormalItem } from "@/validations/pdf-import.schema";

/**
 * Graba las salidas de una importación (PDF o Excel) por TANDAS pequeñas, cada
 * una en su propia llamada al servidor.
 *
 * Por qué: antes todas las filas iban en una sola Server Action, y cada
 * retirada de puesta hace bastante trabajo detrás (reconciliar el stock de la
 * puesta, recalcular costes, auto-finalizar). Con 44 filas (10/12/2026) la
 * función se quedaba sin tiempo a mitad (cortes a los ~26-30 s, el tope de
 * Netlify), el navegador mostraba "Error
 * inesperado" sin decir cuántas se habían grabado, y al reintentar se volvían
 * a mandar TODAS: tres intentos dejaron 64 retiradas grabadas de 44, con
 * duplicados. Ahora:
 *  - cada tanda es corta y cabe de sobra en el tiempo de la función;
 *  - se sabe exactamente qué filas se grabaron, aunque una tanda falle;
 *  - si algo falla se para ahí, y el diálogo deja fuera de la selección lo
 *    ya grabado, para que un reintento solo mande lo que falta.
 */

/**
 * Filas por llamada. Cada retirada de puesta tarda ~1,5 s, así que una tanda
 * de 3 son ~4-5 s. La web está en Netlify (desde el 9/12/2026), donde el
 * `maxDuration` de Next NO se aplica: manda el tope de la plataforma, 10 s
 * por defecto y 26 s como máximo para funciones síncronas. Con 3 hay margen
 * aunque el tope sea el de por defecto.
 */
const TAMANO_TANDA = 3;

export type FilaAGrabar =
  | { proposalId: string; kind: "puesta"; item: PdfConfirmItem }
  | { proposalId: string; kind: "normal"; item: PdfConfirmNormalItem };

export interface ResultadoGrabacion {
  /** Filas grabadas (o que ya estaban grabadas de un intento anterior). */
  grabadas: { proposalId: string; fecha: string; yaExistia: boolean }[];
  /** Filas que el servidor rechazó, con su motivo. */
  fallidas: { proposalId: string; error: string }[];
  /** Si la grabación se cortó a medias, el motivo. Las filas no intentadas no están en ninguna lista. */
  interrumpido: string | null;
}

export async function grabarSalidasPorTandas(
  filas: FilaAGrabar[],
  onProgreso?: (hechas: number, total: number) => void
): Promise<ResultadoGrabacion> {
  const resultado: ResultadoGrabacion = { grabadas: [], fallidas: [], interrumpido: null };
  // Retiradas de puestas primero y luego las salidas directas, en el orden de
  // la tabla: dentro de una misma puesta el orden importa (el pendiente).
  const ordenadas = [
    ...filas.filter((f) => f.kind === "puesta"),
    ...filas.filter((f) => f.kind === "normal"),
  ];
  let hechas = 0;
  onProgreso?.(0, ordenadas.length);

  for (let i = 0; i < ordenadas.length; i += TAMANO_TANDA) {
    const tanda = ordenadas.slice(i, i + TAMANO_TANDA);
    const kind = tanda[0].kind;
    // Una tanda nunca mezcla tipos: se corta donde cambia.
    const mismas = tanda.filter((f) => f.kind === kind);
    if (mismas.length < tanda.length) i -= tanda.length - mismas.length;

    let res: Awaited<ReturnType<typeof confirmSalidasAction>>;
    try {
      res =
        kind === "puesta"
          ? await confirmSalidasAction(mismas.map((f) => f.item as PdfConfirmItem))
          : await confirmSalidasNormalesAction(mismas.map((f) => f.item as PdfConfirmNormalItem));
    } catch (err) {
      resultado.interrumpido = (err as Error).message || "Se perdió la conexión con el servidor.";
      return resultado;
    }

    if (res.error || !res.data) {
      resultado.interrumpido = res.error ?? "El servidor no devolvió resultado.";
      return resultado;
    }

    mismas.forEach((fila, idx) => {
      const r = res.data![idx];
      if (r?.ok) {
        resultado.grabadas.push({
          proposalId: fila.proposalId,
          fecha: fila.item.fecha_salida,
          yaExistia: !!r.yaExistia,
        });
      } else {
        resultado.fallidas.push({ proposalId: fila.proposalId, error: r?.error ?? "Error desconocido" });
      }
    });

    hechas += mismas.length;
    onProgreso?.(hechas, ordenadas.length);
  }

  return resultado;
}
