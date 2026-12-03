"use client";

import type { ColumnDef } from "@tanstack/react-table";
import Link from "next/link";
import { ExternalLink, MoreHorizontal, Trash2 } from "lucide-react";
import type { SalidaListado, TipoSalida } from "@/types";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";
import { TIPO_SALIDA_LABEL } from "@/services/salidas-listado.service";
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem,
  DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { ConfirmDialog } from "@/components/shared/confirm-dialog";
import { formatDate, formatQuantity } from "@/utils/format";

/** Color de la etiqueta de cada tipo de salida. */
const TIPO_SALIDA_CLASS: Record<TipoSalida, string> = {
  directa: "border-slate-300 bg-slate-100 text-slate-700 dark:border-slate-600 dark:bg-slate-800 dark:text-slate-200",
  retirada_plancha: "border-sky-300 bg-sky-50 text-sky-700 dark:border-sky-700 dark:bg-sky-950 dark:text-sky-300",
  retirada_tras_plancha: "border-indigo-300 bg-indigo-50 text-indigo-700 dark:border-indigo-700 dark:bg-indigo-950 dark:text-indigo-300",
  devolucion: "border-emerald-300 bg-emerald-50 text-emerald-700 dark:border-emerald-700 dark:bg-emerald-950 dark:text-emerald-300",
  auto_salida: "border-amber-300 bg-amber-50 text-amber-800 dark:border-amber-700 dark:bg-amber-950 dark:text-amber-300",
  rebase: "border-rose-300 bg-rose-50 text-rose-700 dark:border-rose-700 dark:bg-rose-950 dark:text-rose-300",
};

export function getOutboundColumns(
  onDelete: (id: string) => void
): ColumnDef<SalidaListado>[] {
  return [
    {
      accessorKey: "movement_date",
      header: "Fecha",
      cell: ({ row }) => (
        <span className="font-medium whitespace-nowrap">{formatDate(row.getValue("movement_date"))}</span>
      ),
    },
    {
      id: "tipo_salida",
      header: "Tipo de salida",
      cell: ({ row }) => (
        <Badge
          variant="outline"
          className={cn("whitespace-nowrap font-medium", TIPO_SALIDA_CLASS[row.original.tipo_salida])}
          title={
            row.original.sin_movimiento_stock
              ? "Retirada de la puesta sin movimiento de stock propio (la mercancía ya había salido del almacén con la auto-salida de fin de plancha, o es una devolución)"
              : undefined
          }
        >
          {TIPO_SALIDA_LABEL[row.original.tipo_salida]}
        </Badge>
      ),
    },
    {
      id: "warehouse",
      header: "Almacén",
      // Código y nombre EN LÍNEA, no apilados: es lo que hacía que cada fila
      // ocupara el doble de alto. Mismo criterio que las filas del Buscador.
      cell: ({ row }) => (
        <div className="flex items-baseline gap-1.5 min-w-0">
          <span className="font-mono text-xs text-muted-foreground shrink-0">{row.original.warehouse.code}</span>
          <span className="text-sm font-medium truncate">{row.original.warehouse.name}</span>
        </div>
      ),
    },
    {
      id: "product",
      header: "Producto",
      cell: ({ row }) => (
        <div className="flex items-baseline gap-1.5 min-w-0">
          <span className="font-mono text-xs text-muted-foreground shrink-0">{row.original.product.code}</span>
          <span className="text-sm font-medium truncate">{row.original.product.name}</span>
        </div>
      ),
    },
    {
      id: "customer",
      header: "Cliente",
      cell: ({ row }) => (
        <span className="text-sm text-muted-foreground truncate block max-w-[240px]">
          {row.original.customer?.name ?? "-"}
        </span>
      ),
    },
    {
      accessorKey: "quantity",
      header: "Cantidad",
      cell: ({ row }) => (
        <span className="tabular-nums font-medium whitespace-nowrap">
          {formatQuantity(row.getValue("quantity"), row.original.product.unit)}
        </span>
      ),
    },
    {
      accessorKey: "matricula",
      header: "Matrícula",
      cell: ({ row }) => (
        <span className="font-mono text-sm">
          {row.original.matricula ?? row.original.salida_parcial?.matricula ?? "-"}
        </span>
      ),
    },
    {
      id: "pta_disposicion",
      header: "Nº pta. a disposición",
      cell: ({ row }) => (
        <span className="font-mono text-sm">
          {row.original.puesta?.numero_contrato ?? "-"}
        </span>
      ),
    },
    {
      accessorKey: "comments",
      header: "Comentarios",
      cell: ({ row }) => (
        <span
          className="text-sm text-muted-foreground truncate block max-w-[280px]"
          title={(row.getValue("comments") as string | null) ?? undefined}
        >
          {(row.getValue("comments") as string | null) ?? "-"}
        </span>
      ),
    },
    {
      id: "actions",
      header: "",
      cell: ({ row }) => (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="ghost" size="icon" className="h-8 w-8">
              <MoreHorizontal className="h-4 w-4" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuLabel>Acciones</DropdownMenuLabel>
            <DropdownMenuSeparator />
            {row.original.puesta && (
              <DropdownMenuItem asChild>
                <Link href={`/puestas/${row.original.puesta.id}`}>
                  <ExternalLink className="mr-2 h-4 w-4" />Ver puesta
                </Link>
              </DropdownMenuItem>
            )}
            {/* Las retiradas sin movimiento de stock se gestionan desde su
                puesta: aquí no hay ningún movimiento que borrar. */}
            {!row.original.sin_movimiento_stock && (
            <ConfirmDialog
              trigger={
                <DropdownMenuItem className="text-destructive focus:text-destructive" onSelect={(e) => e.preventDefault()}>
                  <Trash2 className="mr-2 h-4 w-4" />Eliminar
                </DropdownMenuItem>
              }
              title="¿Eliminar salida?"
              description="Esta acción eliminará el movimiento de salida permanentemente."
              confirmLabel="Eliminar"
              onConfirm={() => onDelete(row.original.id)}
            />
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      ),
    },
  ];
}
