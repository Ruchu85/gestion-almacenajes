import { BaseRepository, type SupabaseClientType } from "./base.repository";
import type { Database } from "@/types/database.types";
import { fetchAllBatches } from "./fetch-all";
import {
  esRetiradaSinMovimiento,
  type RetiradaSinMovimiento,
} from "@/services/salidas-listado.service";

type SalidaRow    = Database["public"]["Tables"]["salidas_parciales"]["Row"];
type SalidaInsert = Database["public"]["Tables"]["salidas_parciales"]["Insert"];
type SalidaUpdate = Database["public"]["Tables"]["salidas_parciales"]["Update"];

export class SalidasParcialesRepository extends BaseRepository<SalidaRow, SalidaInsert, SalidaUpdate> {
  constructor(supabase: SupabaseClientType) {
    super(supabase, "salidas_parciales");
  }

  async findByPuesta(puestaId: string): Promise<SalidaRow[]> {
    const { data, error } = await this.supabase
      .from("salidas_parciales")
      .select("*")
      .eq("puesta_id", puestaId)
      .order("fecha_salida", { ascending: false });
    if (error) throw new Error(`[salidas_parciales] findByPuesta: ${error.message}`);
    return data ?? [];
  }

  /**
   * Retiradas reales de puestas que NO tienen movimiento de stock propio:
   * las posteriores al fin de plancha y las devoluciones (negativas). Ver
   * services/salidas-listado.service.ts.
   */
  async findRetiradasSinMovimiento(): Promise<RetiradaSinMovimiento[]> {
    const rows = await fetchAllBatches<RetiradaSinMovimiento>(
      "[salidas_parciales] findRetiradasSinMovimiento",
      (from, to) =>
        this.supabase
          .from("salidas_parciales")
          .select(
            `id, puesta_id, fecha_salida, cantidad, matricula, comentarios, created_by, created_at,
             puesta:puestas_a_disposicion!inner(
               id, numero_contrato, fecha_fin_plancha, warehouse_id, product_id, customer_id,
               warehouse:warehouses(id, code, name),
               product:products(id, code, name, unit),
               customer:customers(id, name)
             )`
          )
          .eq("tipo", "real")
          .order("fecha_salida", { ascending: false })
          .order("id", { ascending: true })
          .range(from, to)
    );
    return rows.filter((r) =>
      esRetiradaSinMovimiento({
        fecha_salida: r.fecha_salida,
        cantidad: Number(r.cantidad),
        fecha_fin_plancha: r.puesta.fecha_fin_plancha,
      })
    );
  }

  async totalSalidaByPuesta(puestaId: string): Promise<number> {
    const { data, error } = await this.supabase
      .from("salidas_parciales")
      .select("cantidad")
      .eq("puesta_id", puestaId);
    if (error) throw new Error(`[salidas_parciales] totalSalidaByPuesta: ${error.message}`);
    return (data ?? []).reduce((sum, row) => sum + row.cantidad, 0);
  }
}
