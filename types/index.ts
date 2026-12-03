import type { Tables } from "./database.types";

// ============================================================
// ENTIDADES DE DOMINIO (re-exports tipados de la DB)
// ============================================================
export type Warehouse = Tables<"warehouses">;
export type Product = Tables<"products">;
export type Supplier = Tables<"suppliers">;
export type Customer = Tables<"customers">;
export type UserProfile = Tables<"user_profiles">;
export type InboundMovement = Tables<"inbound_movements">;
export type OutboundMovement = Tables<"outbound_movements">;
export type StorageCost = Tables<"storage_costs">;
export type PuestaADisposicion = Tables<"puestas_a_disposicion">;
export type SalidaParcial = Tables<"salidas_parciales">;
export type TarifaTramo = Tables<"tarifa_tramos">;
export type Matricula = Tables<"matriculas">;
export type WarehousePriceHistory = Tables<"warehouse_price_history">;
export type ExcelImportWatermark = Tables<"excel_import_watermarks">;

// ============================================================
// TIPOS ENRIQUECIDOS (con relaciones joined)
// ============================================================
export type InboundMovementWithRelations = InboundMovement & {
  warehouse: Pick<Warehouse, "id" | "code" | "name">;
  product: Pick<Product, "id" | "code" | "name" | "unit">;
  supplier: Pick<Supplier, "id" | "name"> | null;
};

export type OutboundMovementWithRelations = OutboundMovement & {
  warehouse: Pick<Warehouse, "id" | "code" | "name">;
  product: Pick<Product, "id" | "code" | "name" | "unit">;
  customer: Pick<Customer, "id" | "name"> | null;
  /** Puesta a disposición que originó la salida (si viene de una). */
  puesta: Pick<PuestaADisposicion, "id" | "numero_contrato"> | null;
  /** Salida parcial concreta que refleja este movimiento (si aplica). */
  salida_parcial: Pick<SalidaParcial, "id" | "matricula" | "tipo"> | null;
};

/**
 * Tipo de salida en el listado de Salidas:
 * - directa: salida propia, sin puesta a disposición.
 * - retirada_plancha: camión de una puesta DENTRO de su plancha (mueve stock).
 * - retirada_tras_plancha: camión de una puesta DESPUÉS del fin de plancha. No
 *   mueve stock: esa mercancía ya salió con la auto-salida de plancha.
 * - devolucion: retirada en negativo que anula otra (no mueve stock como salida).
 * - auto_salida: traspaso al cliente de lo pendiente al vencer la plancha.
 * - rebase: retirada por encima de lo pendiente de la puesta.
 */
export type TipoSalida =
  | "directa"
  | "retirada_plancha"
  | "retirada_tras_plancha"
  | "devolucion"
  | "auto_salida"
  | "rebase";

/** Fila del listado de Salidas: movimientos de stock + retiradas sin movimiento. */
export type SalidaListado = OutboundMovementWithRelations & {
  tipo_salida: TipoSalida;
  /**
   * true = retirada de una puesta que NO tiene movimiento de stock propio
   * (posterior a la plancha, o devolución). Se lista para ver todos los
   * camiones, pero no se puede borrar desde aquí: se gestiona en su puesta.
   */
  sin_movimiento_stock: boolean;
};

export type StorageCostWithRelations = StorageCost & {
  warehouse: Pick<Warehouse, "id" | "code" | "name">;
  product: Pick<Product, "id" | "code" | "name" | "unit">;
};

// ============================================================
// TIPOS DE STOCK Y KPIs
// ============================================================
// ============================================================
// TIPOS ENRIQUECIDOS — PUESTAS A DISPOSICIÓN
// ============================================================
export type PuestaEstado = "abierta" | "finalizada" | "cerrada_manual" | "traspasada";

export interface PuestaSummary {
  puesta_id: string;
  numero_contrato: string;
  customer_name: string;
  product_name: string;
  product_code: string;
  unit: string;
  warehouse_name: string;
  cantidad_inicial: number;
  cantidad_salida: number;
  cantidad_pendiente: number;
  cantidad_fisica_pendiente: number;
  fecha_puesta: string;
  dias_plancha: number;
  fecha_fin_plancha: string;
  dias_activos: number;
  coste_acumulado: number;
  estado: string;
  created_at: string;
}

export interface PuestaDailyBreakdown {
  dia: string;
  dias_activos: number;
  cantidad_pendiente: number;
  tarifa_diaria: number;
  coste_dia: number;
}

export type PuestaADisposicionWithRelations = PuestaADisposicion & {
  customer: Pick<Customer, "id" | "name"> | null;
  product: Pick<Product, "id" | "code" | "name" | "unit">;
  warehouse: Pick<Warehouse, "id" | "code" | "name">;
  salidas_parciales?: SalidaParcial[];
};

// ============================================================
export interface StockSummaryItem {
  warehouse_id: string;
  warehouse_name: string;
  product_id: string;
  product_name: string;
  product_code: string;
  unit: string;
  total_inbound: number;
  total_outbound: number;
  pending_stock: number;
  daily_price: number;
  daily_cost: number;
}

export interface DashboardKPIs {
  total_cost_today: number;
  total_cost_month: number;
  total_cost_year: number;
  active_warehouses: number;
  active_products: number;
  pending_stock_units: number;
  inbound_month: number;
  outbound_month: number;
}

export interface MonthlyCostEvolution {
  month: string;
  total_cost: number;
}

// ============================================================
// TIPOS DE RESPUESTA DE SERVICIO
// ============================================================
export interface ServiceResult<T> {
  data: T | null;
  error: string | null;
}

export interface PaginatedResult<T> {
  data: T[];
  count: number;
  page: number;
  pageSize: number;
  totalPages: number;
}

// ============================================================
// TIPOS DE FILTROS
// ============================================================
export interface DateRangeFilter {
  from?: Date;
  to?: Date;
}

export interface MovementFilters {
  warehouseId?: string;
  productId?: string;
  dateRange?: DateRangeFilter;
}

export interface InboundFilters extends MovementFilters {
  supplierId?: string;
}

export interface OutboundFilters extends MovementFilters {
  customerId?: string;
}

export interface StorageCostFilters {
  warehouseId?: string;
  productId?: string;
  dateRange?: DateRangeFilter;
}

/** Filtro de la pantalla de Costes; fechas como `yyyy-MM-dd` para no pasar por zona horaria. */
export interface StorageCostListFilters {
  warehouseId?: string;
  productId?: string;
  dateFrom?: string;
  dateTo?: string;
}

export interface PaginationParams {
  page?: number;
  pageSize?: number;
  sortBy?: string;
  sortOrder?: "asc" | "desc";
}

// ============================================================
// TIPOS DE AUTENTICACIÓN
// ============================================================
export type UserRole = "admin" | "user";

export interface AuthUser {
  id: string;
  email: string;
  fullName: string | null;
  role: UserRole;
}

// ============================================================
// TIPOS DE EXPORTACIÓN
// ============================================================
export type ExportFormat = "csv" | "excel" | "pdf";

export interface ExportOptions {
  format: ExportFormat;
  filename?: string;
  title?: string;
}
