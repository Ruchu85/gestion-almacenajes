"use client";

import { useRef, useState, useCallback } from "react";
import { useRouter } from "next/navigation";
import {
  FileUp, FileText, Loader2, ScanSearch, X, ArrowLeft, CheckCircle2, TriangleAlert, Info, Undo2,
} from "lucide-react";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { useToast } from "@/hooks/use-toast";
import { cn } from "@/lib/utils";
import type { EstadoMotorAlternativo } from "@/lib/mistral";
import { formatNumber } from "@/utils/format";
import { analyzePdfAction } from "@/lib/actions/pdf-import";
import { grabarSalidasPorTandas, type FilaAGrabar } from "@/lib/grabar-salidas-por-tandas";
import { applyRebases, buildSplitProposal, idsParaQuitarPartida } from "@/services/pdf-import.service";
import { resumirMotivos } from "@/validations/pdf-import.schema";
import type {
  PdfConfirmItem,
  PdfConfirmNormalItem,
  PdfLineaDescartada,
  PdfResumenAlert,
  PuestaMatchRef,
} from "@/validations/pdf-import.schema";
import { ProposalTable, type EditableProposal } from "./proposal-table";

interface PdfImportDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

const MAX_MB = 15;

/** Estilos y copy del panel de control cruzado contra el resumen del informe. */
const ALERT_STYLES: Record<
  PdfResumenAlert["level"],
  { box: string; icon: typeof TriangleAlert; iconClass: string; text: string }
> = {
  error: {
    box: "border-2 border-red-600 bg-red-100 dark:border-red-500 dark:bg-red-950/60",
    icon: TriangleAlert,
    iconClass: "text-red-600 dark:text-red-400",
    text: "text-red-800 dark:text-red-200 font-medium",
  },
  warning: {
    box: "border-2 border-amber-500 bg-amber-100 dark:border-amber-500 dark:bg-amber-950/60",
    icon: TriangleAlert,
    iconClass: "text-amber-600 dark:text-amber-400",
    text: "text-amber-900 dark:text-amber-200 font-medium",
  },
  info: {
    box: "border-2 border-brand-500 bg-brand-100 dark:border-brand-500 dark:bg-brand-950/60",
    icon: Info,
    iconClass: "text-brand-600 dark:text-brand-400",
    text: "text-brand-900 dark:text-brand-200",
  },
};

/**
 * Contraste entre el resumen de retiradas por cliente que declara el informe
 * (página de saldos) y lo que hay en la aplicación.
 */
function ResumenAlerts({ alerts }: { alerts: PdfResumenAlert[] }) {
  const order: PdfResumenAlert["level"][] = ["error", "warning", "info"];
  const sorted = [...alerts].sort(
    (a, b) => order.indexOf(a.level) - order.indexOf(b.level)
  );

  return (
    <div className="space-y-2">
      {sorted.map((alert, i) => {
        const style = ALERT_STYLES[alert.level];
        const AlertIcon = style.icon;
        return (
          <div
            key={`${alert.level}-${alert.cliente}-${i}`}
            className={cn("flex gap-3 rounded-lg border p-3", style.box)}
          >
            <AlertIcon className={cn("h-5 w-5 shrink-0 mt-0.5", style.iconClass)} />
            <p className={cn("text-sm", style.text)}>{alert.message}</p>
          </div>
        );
      })}
    </div>
  );
}

/** Aviso en las filas ya grabadas cuando la grabación se corta a medias. */
const AVISO_YA_GRABADA = "Ya grabada en este intento: no vuelvas a marcarla.";

export function PdfImportDialog({ open, onOpenChange }: PdfImportDialogProps) {
  const router = useRouter();
  const { toast } = useToast();
  const inputRef = useRef<HTMLInputElement>(null);

  const [file, setFile] = useState<File | null>(null);
  const [isDragging, setIsDragging] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);
  /**
   * Gemini ha fallado y hay un motor alternativo disponible. No se usa solo:
   * se ofrece, y solo se lee con él si el usuario pulsa el botón.
   */
  const [motorAlt, setMotorAlt] = useState<EstadoMotorAlternativo>("no_aplica");
  /** Hay motor alternativo y merece la pena ofrecerlo. */
  const ofreceMistral = motorAlt === "disponible";
  /** El documento en pantalla lo ha leído el motor alternativo. */
  const [leidoConMistral, setLeidoConMistral] = useState(false);
  const [analyzing, setAnalyzing] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [progreso, setProgreso] = useState<{ hechas: number; total: number } | null>(null);
  const [proposals, setProposals] = useState<EditableProposal[] | null>(null);
  const [alerts, setAlerts] = useState<PdfResumenAlert[]>([]);
  /**
   * Filas que la IA devolvió y el servidor descartó por no ser salidas (casi
   * siempre filas de ENTRADA de un bloque cuya columna "Salidas" está a 0). Se
   * enseñan: el usuario tiene que poder comprobar contra el papel que no se ha
   * quedado fuera nada que sí era una retirada.
   */
  const [descartadas, setDescartadas] = useState<PdfLineaDescartada[]>([]);

  // ── Reset al cerrar ──────────────────────────────────────
  function reset() {
    setFile(null);
    setIsDragging(false);
    setUploadError(null);
    setMotorAlt("no_aplica");
    setLeidoConMistral(false);
    setAnalyzing(false);
    setConfirming(false);
    setProposals(null);
    setAlerts([]);
    setDescartadas([]);
  }

  function handleOpenChange(next: boolean) {
    if (!next) reset();
    onOpenChange(next);
  }

  // ── Validación y selección de archivo ────────────────────
  const validateAndSet = useCallback((candidate: File | undefined) => {
    setUploadError(null);
    if (!candidate) return;
    const isPdf =
      candidate.type === "application/pdf" || candidate.name.toLowerCase().endsWith(".pdf");
    if (!isPdf) {
      setUploadError("El archivo no es un PDF. Solo se admiten documentos PDF.");
      return;
    }
    if (candidate.size > MAX_MB * 1024 * 1024) {
      setUploadError(`El PDF supera el tamaño máximo (${MAX_MB} MB).`);
      return;
    }
    setFile(candidate);
  }, []);

  function onDrop(e: React.DragEvent) {
    e.preventDefault();
    setIsDragging(false);
    validateAndSet(e.dataTransfer.files?.[0]);
  }

  // ── Analizar ─────────────────────────────────────────────
  async function handleAnalyze(motor: "gemini" | "mistral" = "gemini") {
    if (!file) return;
    setAnalyzing(true);
    setUploadError(null);
    setMotorAlt("no_aplica");
    try {
      const formData = new FormData();
      formData.append("file", file);
      // Solo se manda el motor alternativo cuando el usuario lo ha aceptado.
      if (motor === "mistral") formData.append("motor", "mistral");
      const res = await analyzePdfAction(formData);
      if (res.error || !res.data) {
        setUploadError(res.error ?? "No se pudo analizar el documento.");
        setMotorAlt(res.motorAlternativo ?? "no_aplica");
        return;
      }
      setLeidoConMistral(motor === "mistral");
      const editable: EditableProposal[] = res.data.proposals.map((p) => ({
        ...p,
        // Se preseleccionan las filas resueltas sin dudas: puestas con match de
        // confianza alta y salidas directas con almacén y producto identificados.
        // NO vienen marcadas: las cifras que las dos lecturas del PDF no leen
        // igual (las valida el usuario contra el papel) ni las devoluciones en
        // negativo (no se pueden grabar desde la importación).
        selected:
          (p.verificacion && !p.verificacion.coincide) || p.line.cantidad < 0 || !!p.rebase
            ? false
            : p.tipo === "normal"
              ? !!(p.resolvedWarehouseId && p.resolvedProductId) && p.warnings.length === 0
              : p.confidence === "alta",
        chosenPuestaId: p.match?.puesta_id ?? null,
        edited: {
          fecha: p.line.fecha,
          matricula: p.line.matricula.toUpperCase(),
          cantidad: p.line.cantidad,
        },
      }));
      setProposals(editable);
      setAlerts(res.data.alerts);
      setDescartadas(res.data.descartadas);
    } catch (err) {
      setUploadError(`Error inesperado: ${(err as Error).message}`);
    } finally {
      setAnalyzing(false);
    }
  }

  // ── Edición de la tabla ──────────────────────────────────
  function updateItem(index: number, patch: Partial<EditableProposal>) {
    setProposals((prev) =>
      prev ? prev.map((it, i) => (i === index ? { ...it, ...patch } : it)) : prev
    );
  }

  function handleToggle(index: number, selected: boolean) {
    updateItem(index, { selected });
  }

  /**
   * Rehace el cálculo de rebase sobre la lista entera.
   *
   * Hace falta porque el rebase es ACUMULATIVO: no depende solo de la fila que
   * se toca, sino de todas las que van a la misma puesta. Cambiar una cantidad
   * o mover un camión a otra puesta puede quitar el aviso rojo a una fila
   * posterior, o ponérselo. `applyRebases` es la misma función que usa el
   * servidor al analizar, así que las dos cuentas no pueden discrepar.
   */
  function withRebases(list: EditableProposal[]): EditableProposal[] {
    const copia = list.map((it) => ({ ...it, warnings: [...it.warnings] }));
    applyRebases(copia);
    return copia;
  }

  function handleEdit(index: number, field: "fecha" | "matricula" | "cantidad", value: string | number) {
    setProposals((prev) =>
      prev
        ? withRebases(
            prev.map((it, i) =>
              i === index ? { ...it, edited: { ...it.edited, [field]: value } } : it
            )
          )
        : prev
    );
  }

  function handleChoosePuesta(index: number, puestaId: string) {
    setProposals((prev) =>
      prev
        ? withRebases(
            prev.map((it, i) => (i === index ? { ...it, chosenPuestaId: puestaId } : it))
          )
        : prev
    );
  }

  /**
   * "Partir": inserta una fila idéntica justo debajo de la original, apuntando
   * a otra puesta del mismo cliente por defecto. El reparto de cantidad entre
   * las dos lo hace el usuario a mano — es lo único que de verdad requiere su
   * criterio, así que no se adivina.
   */
  const splitCounterRef = useRef(0);
  function handleSplit(index: number) {
    setProposals((prev) => {
      if (!prev) return prev;
      const original = prev[index];
      splitCounterRef.current += 1;
      const nueva = buildSplitProposal(original, `${original.id}::split-${splitCounterRef.current}`);
      const copia = [...prev];
      copia.splice(index + 1, 0, nueva);
      return withRebases(copia);
    });
  }

  /**
   * Quita una fila generada por "Partir". La fila original nunca se toca
   * aquí. Si a su vez se había partido ESA fila (partir dos veces), sus
   * propias particiones se van con ella — ver idsParaQuitarPartida.
   */
  function handleRemoveSplit(index: number) {
    setProposals((prev) => {
      if (!prev) return prev;
      const aQuitar = idsParaQuitarPartida(prev, prev[index].id);
      const copia = prev.filter((p) => !aQuitar.has(p.id));
      return withRebases(copia);
    });
  }

  // ── Confirmar ────────────────────────────────────────────
  function resolveRef(item: EditableProposal): PuestaMatchRef | null {
    const all = [item.match, ...item.candidates].filter(Boolean) as PuestaMatchRef[];
    return all.find((r) => r.puesta_id === item.chosenPuestaId) ?? item.match;
  }

  /** Traza del origen de la fila en el PDF (ticket, remolque, cantidad original). */
  function traceComment(p: EditableProposal): string[] {
    const parts: string[] = [];
    if (p.line.ticket) parts.push(`Ticket ${p.line.ticket}`);
    if (p.line.remolque) parts.push(`Remolque ${p.line.remolque}`);
    if (p.line.cantidad_origen != null) {
      parts.push(
        `${formatNumber(p.line.cantidad_origen)} ${p.line.unidad_origen ?? ""} en el PDF`.trim()
      );
    }
    // Deja constancia en el propio movimiento de que esta fila es la mitad
    // (o el tercio, etc.) de un camión que se repartió entre varias puestas.
    if (p.partidaDeId) parts.push("Partida de otra línea del mismo documento");
    return parts;
  }

  function isSelectedAndValid(p: EditableProposal): boolean {
    if (!p.selected) return false;
    if (p.tipo === "normal") return !!(p.resolvedWarehouseId && p.resolvedProductId);
    return !!resolveRef(p);
  }

  async function handleConfirm() {
    if (!proposals) return;
    const selected = proposals.filter(isSelectedAndValid);
    if (selected.length === 0) {
      toast({ variant: "destructive", title: "Nada que grabar", description: "Selecciona al menos una fila válida." });
      return;
    }

    const puestaItems: PdfConfirmItem[] = selected
      .filter((p) => p.tipo === "puesta")
      .map((p) => {
        const ref = resolveRef(p)!;
        return {
          puesta_id: ref.puesta_id,
          fecha_salida: p.edited.fecha,
          matricula: p.edited.matricula,
          cantidad: p.edited.cantidad,
          cantidad_pendiente: ref.cantidad_pendiente,
          n_camion: null,
          comentarios: [`Importada desde PDF (puesta ${ref.numero_contrato})`, ...traceComment(p)].join(
            " · "
          ),
        };
      });

    const normalItems: PdfConfirmNormalItem[] = selected
      .filter((p) => p.tipo === "normal")
      .map((p) => {
        const parts = [...traceComment(p)];
        if (p.line.numero_puesta) parts.push(`Contrato ref. ${p.line.numero_puesta}`);
        return {
          warehouse_id: p.resolvedWarehouseId!,
          product_id: p.resolvedProductId!,
          fecha_salida: p.edited.fecha,
          matricula: p.edited.matricula,
          cantidad: p.edited.cantidad,
          comentarios: parts.length > 0 ? parts.join(" · ") : null,
        };
      });

    // Cada fila del envío, con el id de su propuesta (mismo orden que los items).
    const puestaProps = selected.filter((p) => p.tipo === "puesta");
    const normalProps = selected.filter((p) => p.tipo === "normal");
    const filas: FilaAGrabar[] = [
      ...puestaItems.map((item, i) => ({ proposalId: puestaProps[i].id, kind: "puesta" as const, item })),
      ...normalItems.map((item, i) => ({ proposalId: normalProps[i].id, kind: "normal" as const, item })),
    ];

    setConfirming(true);
    try {
      // Por tandas: ver lib/grabar-salidas-por-tandas.ts (corte por tiempo con 44 filas).
      const res = await grabarSalidasPorTandas(filas, (hechas, total) => setProgreso({ hechas, total }));
      const okCount = res.grabadas.length;
      const yaExistian = res.grabadas.filter((g) => g.yaExistia).length;
      const failCount = res.fallidas.length;

      // Lo ya grabado sale de la selección (y se marca), para que un reintento
      // solo mande lo que falta.
      if (okCount > 0) {
        const grabadasIds = new Set(res.grabadas.map((g) => g.proposalId));
        setProposals((prev) =>
          prev
            ? prev.map((p) =>
                grabadasIds.has(p.id)
                  ? {
                      ...p,
                      selected: false,
                      warnings: p.warnings.includes(AVISO_YA_GRABADA)
                        ? p.warnings
                        : [AVISO_YA_GRABADA, ...p.warnings],
                    }
                  : p
              )
            : prev
        );
      }

      if (res.interrumpido) {
        toast({
          variant: "destructive",
          title: `Grabación interrumpida: ${okCount} de ${filas.length} grabada(s)`,
          description: `${res.interrumpido} Las ya grabadas se han desmarcado; pulsa Confirmar otra vez para grabar el resto.`,
        });
      } else if (okCount > 0) {
        toast({
          title: `${okCount} salida(s) grabada(s)`,
          description:
            (yaExistian > 0 ? `${yaExistian} ya estaban grabadas de un intento anterior y no se han duplicado. ` : "") +
            (failCount > 0 ? `${failCount} fila(s) fallaron.` : "Las salidas se han registrado correctamente."),
        });
      }
      if (failCount > 0) {
        toast({
          variant: "destructive",
          title: `${failCount} fila(s) no se grabaron`,
          description: res.fallidas[0]?.error ?? "Revisa los datos.",
        });
      }

      if (!res.interrumpido && failCount === 0) {
        window.location.reload();
      } else {
        router.refresh();
      }
    } catch (err) {
      toast({ variant: "destructive", title: "Error inesperado", description: (err as Error).message });
    } finally {
      setConfirming(false);
      setProgreso(null);
    }
  }

  const selectedCount = proposals?.filter(isSelectedAndValid).length ?? 0;
  const showResults = proposals !== null;

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent
        className={cn(
          showResults ? "sm:max-w-[92vw]" : "sm:max-w-[480px]",
          // Cabecera y pie FIJOS, y una única zona central con scroll. Sin
          // esto, un PDF con muchos avisos (bloque de rebases, filas
          // dudosas, tabla entera) hacía crecer el diálogo más allá de la
          // ventana: se salía por arriba y por abajo a la vez (está
          // centrado con translate, así que crece a los dos lados) y no
          // había forma de llegar al botón "Confirmar".
          "flex max-h-[90vh] flex-col overflow-hidden"
        )}
        // Un clic fuera (en el overlay) YA NO cierra el diálogo. Con una
        // tabla grande y muchas filas marcadas a mano, un cierre accidental
        // tira toda la revisión y obliga a volver a analizar el documento
        // desde cero. Solo se cierra desde dentro: el aspa, "Volver" o tras
        // confirmar. Esc sigue funcionando (no se ha tocado): es una acción
        // deliberada, no un clic perdido.
        onPointerDownOutside={(e) => e.preventDefault()}
      >
        <DialogHeader className="shrink-0">
          <DialogTitle className="flex items-center gap-2">
            <FileUp className="h-5 w-5 text-brand-500" />
            {showResults ? "Propuesta de salidas" : "Subir Salidas Puerto (PDF)"}
          </DialogTitle>
          <DialogDescription>
            {showResults
              ? "Revisa, ajusta y selecciona las salidas que quieras grabar. Nada se guarda hasta que confirmes."
              : "Arrastra un PDF de salidas/retiradas o búscalo en tu equipo, y pulsa Analizar."}
          </DialogDescription>
        </DialogHeader>

        {/* Única zona con scroll entre cabecera y pie: cubre tanto la vista
            de carga como la de propuestas, para que el pie con los botones
            quede siempre visible sin importar cuánto crezcan los avisos. */}
        <div className="flex-1 overflow-y-auto">
        {/* ── Vista de carga ── */}
        {!showResults && (
          <div className="space-y-4">
            <div
              role="button"
              tabIndex={0}
              onClick={() => inputRef.current?.click()}
              onKeyDown={(e) => (e.key === "Enter" || e.key === " ") && inputRef.current?.click()}
              onDragOver={(e) => { e.preventDefault(); setIsDragging(true); }}
              onDragLeave={() => setIsDragging(false)}
              onDrop={onDrop}
              className={cn(
                "flex flex-col items-center justify-center gap-2 rounded-lg border-2 border-dashed px-6 py-10 text-center transition-colors cursor-pointer",
                isDragging
                  ? "border-brand-500 bg-brand-500/5"
                  : "border-muted-foreground/25 hover:border-brand-500/50 hover:bg-muted/40"
              )}
            >
              <input
                ref={inputRef}
                type="file"
                accept="application/pdf,.pdf"
                className="hidden"
                onChange={(e) => validateAndSet(e.target.files?.[0] ?? undefined)}
              />
              {file ? (
                <>
                  <FileText className="h-9 w-9 text-brand-500" />
                  <div className="flex items-center gap-2 font-medium">
                    {file.name}
                    <button
                      type="button"
                      onClick={(e) => { e.stopPropagation(); setFile(null); if (inputRef.current) inputRef.current.value = ""; }}
                      className="rounded-full p-0.5 hover:bg-muted"
                      aria-label="Quitar archivo"
                    >
                      <X className="h-4 w-4" />
                    </button>
                  </div>
                  <span className="text-xs text-muted-foreground">
                    {(file.size / 1024 / 1024).toFixed(2)} MB
                  </span>
                </>
              ) : (
                <>
                  <FileUp className="h-9 w-9 text-muted-foreground" />
                  <p className="text-sm font-medium">Arrastra el PDF aquí</p>
                  <p className="text-xs text-muted-foreground">o haz clic para buscar en tu equipo</p>
                </>
              )}
            </div>

            {uploadError && (
              <p className="text-sm text-red-600 dark:text-red-400 flex items-start gap-1.5">
                <X className="h-4 w-4 shrink-0 mt-0.5" /> <span>{uploadError}</span>
              </p>
            )}

            {/* Gemini ha fallado. NO se cambia de motor por iniciativa propia:
                se ofrece y decide el usuario, porque leer con el alternativo
                deja el documento sin la segunda lectura de verificación. */}
            {/* No hay motor alternativo configurado en el servidor. Se dice,
                en vez de no enseñar nada: si no, "no me sale la opción de
                Mistral" es indistinguible de que el botón esté roto. */}
            {motorAlt === "sin_configurar" && (
              <p className="rounded-lg border border-slate-300 bg-slate-100 px-3 py-2 text-xs font-medium text-slate-700 dark:border-slate-700 dark:bg-slate-900/70 dark:text-slate-300">
                El motor alternativo de lectura no está disponible: falta configurar su clave
                (<span className="font-mono">MISTRAL_API_KEY</span>) en el servidor.
              </p>
            )}
            {ofreceMistral && (
              <div className="rounded-lg border-2 border-amber-500 bg-amber-100 dark:bg-amber-950/60 p-3 space-y-2">
                <div className="flex gap-2">
                  <TriangleAlert className="h-5 w-5 shrink-0 text-amber-600 dark:text-amber-400 mt-0.5" />
                  <div className="text-sm text-amber-900 dark:text-amber-200">
                    <p className="font-bold">¿Probamos con el motor alternativo?</p>
                    <p className="mt-1">
                      Gemini no ha podido leer el documento. Hay un segundo motor de otro
                      proveedor que puede intentarlo, pero ten en cuenta que{" "}
                      <strong>sus cantidades no se contrastan con una segunda lectura</strong>,
                      así que habrá que revisarlas todas contra el papel.
                    </p>
                  </div>
                </div>
                <div className="flex flex-wrap gap-2 pl-7">
                  <Button
                    size="sm"
                    onClick={() => handleAnalyze("mistral")}
                    disabled={analyzing}
                    className="bg-amber-600 text-white hover:bg-amber-700"
                  >
                    {analyzing ? (
                      <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                    ) : (
                      <ScanSearch className="mr-2 h-4 w-4" />
                    )}
                    Leer con el motor alternativo
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => handleAnalyze("gemini")}
                    disabled={analyzing}
                  >
                    <Undo2 className="mr-2 h-4 w-4" />
                    Reintentar con Gemini
                  </Button>
                </div>
              </div>
            )}
          </div>
        )}

        {/* ── Vista de propuestas ── */}
        {showResults && proposals && (() => {
          const unmatchedItems = proposals.filter((p) => {
            if (p.tipo === "normal") return !(p.resolvedWarehouseId && p.resolvedProductId);
            return p.confidence === "nula";
          });
          const dudosas = proposals
            .map((p, i) => ({ p, n: i + 1 }))
            .filter(({ p }) => p.verificacion && !p.verificacion.coincide);
          const devoluciones = proposals
            .map((p, i) => ({ p, n: i + 1 }))
            .filter(({ p }) => p.line.cantidad < 0);
          /** Filas que dejan su puesta con pendiente negativo. */
          const rebasadas = proposals
            .map((p, i) => ({ p, n: i + 1 }))
            .filter(({ p }) => !!p.rebase);
          return (
            <div className="space-y-3">
              {/* Leído por el motor alternativo: va primero y se queda visible
                  toda la revisión, porque cambia el nivel de confianza de TODA
                  la tabla (no hay segunda lectura con la que contrastar). */}
              {leidoConMistral && (
                <div className="flex gap-3 rounded-lg border-4 border-amber-500 bg-amber-100 dark:bg-amber-950/70 p-4 shadow-lg shadow-amber-500/20">
                  <TriangleAlert className="h-7 w-7 shrink-0 text-amber-600 dark:text-amber-400" />
                  <div className="text-sm text-amber-900 dark:text-amber-200">
                    <p className="text-base font-extrabold uppercase tracking-wide">
                      Leído con el motor alternativo
                    </p>
                    <p className="mt-1 font-medium">
                      Gemini no respondió, así que este documento lo ha leído el segundo motor
                      y <strong>no se ha podido hacer la doble lectura</strong>. Ninguna cantidad
                      viene contrastada: revísalas <strong>todas</strong> contra el papel antes de
                      grabarlas.
                    </p>
                  </div>
                </div>
              )}
              {/* Filas que la IA devolvió y NO se han traído a la tabla. Se
                  listan a propósito: en un sistema que mueve toneladas, un
                  descarte silencioso es peor que un aviso de más. El caso
                  normal es un bloque de ENTRADAS del informe (columna "Salidas"
                  a 0,00), que no aporta ninguna retirada. */}
              {descartadas.length > 0 && (
                <details className="rounded-lg border-2 border-slate-400 bg-slate-100 dark:border-slate-600 dark:bg-slate-900/70 p-3">
                  <summary className="cursor-pointer text-sm font-bold text-slate-800 dark:text-slate-200">
                    {descartadas.length} fila{descartadas.length > 1 ? "s" : ""} del documento
                    descartada{descartadas.length > 1 ? "s" : ""} por no ser una salida
                    <span className="ml-1 font-medium text-slate-600 dark:text-slate-400">
                      — {resumirMotivos(descartadas)}. Haz clic para verlas.
                    </span>
                  </summary>
                  <p className="mt-2 text-xs font-medium text-slate-700 dark:text-slate-300">
                    Suelen ser las filas de <strong>entrada</strong> de mercancía del informe (las
                    que llevan 0,00 en la columna &quot;Salidas&quot;), que no generan ninguna
                    retirada. Si reconoces aquí una salida de verdad, <strong>no la grabes desde
                    aquí</strong>: métela a mano o vuelve a analizar el documento.
                  </p>
                  <ul className="mt-2 max-h-40 space-y-0.5 overflow-y-auto text-xs text-slate-700 dark:text-slate-300">
                    {descartadas.map((d, i) => (
                      <li key={i} className="flex flex-wrap items-baseline gap-x-2">
                        <span className="font-mono">{d.descripcion}</span>
                        {d.cantidad !== null && (
                          <span className="tabular-nums font-semibold">
                            {formatNumber(d.cantidad)}
                          </span>
                        )}
                      </li>
                    ))}
                  </ul>
                </details>
              )}
              {/* Devoluciones: el informe las trae en negativo y no se pueden grabar aquí. */}
              {devoluciones.length > 0 && (
                <div className="rounded-lg border-4 border-violet-600 bg-violet-100 dark:bg-violet-950/70 p-4 shadow-lg shadow-violet-500/20">
                  <div className="flex gap-3">
                    <Undo2 className="h-7 w-7 shrink-0 text-violet-600 dark:text-violet-400" />
                    <div className="space-y-2">
                      <p className="text-base font-extrabold uppercase tracking-wide text-violet-800 dark:text-violet-200">
                        {devoluciones.length} devolución{devoluciones.length > 1 ? "es" : ""} en el documento
                      </p>
                      <p className="text-sm font-medium text-violet-800 dark:text-violet-300">
                        Estas líneas vienen en <strong>negativo</strong>: anulan una retirada y la
                        mercancía vuelve al almacén. <strong>Ninguna viene marcada</strong>:
                        revísalas y márcalas tú.
                      </p>
                      <ul className="space-y-1 text-sm font-semibold text-violet-900 dark:text-violet-200">
                        {devoluciones.map(({ p, n }) => {
                          const grabable = !!p.devolucion?.tieneSalidaPositiva && !!p.match;
                          return (
                            <li key={p.id} className="flex flex-wrap items-center gap-x-2">
                              <span>Fila {n}</span>
                              <span className="font-mono text-xs">{p.line.matricula}</span>
                              {p.line.cliente && <span className="text-xs">{p.line.cliente}</span>}
                              <span className="tabular-nums">{formatNumber(p.line.cantidad)}</span>
                              <span
                                className={cn(
                                  "rounded px-1.5 py-0.5 text-[11px] font-bold uppercase text-white",
                                  grabable ? "bg-violet-600" : "bg-red-600"
                                )}
                              >
                                {grabable
                                  ? "devuelve pendiente al cliente"
                                  : "ajústala a mano"}
                              </span>
                            </li>
                          );
                        })}
                      </ul>
                      {devoluciones.some((d) => !d.p.devolucion?.tieneSalidaPositiva || !d.p.match) && (
                        <p className="text-sm font-medium text-red-800 dark:text-red-300">
                          Las marcadas en rojo llegan <strong>sin la retirada que anulan</strong>, así
                          que no se sabe contra qué van: ajusta las salidas de ese cliente a mano.
                        </p>
                      )}
                    </div>
                  </div>
                </div>
              )}
              {/* Rebases: el PDF retira más de lo que le queda a la puesta. */}
              {rebasadas.length > 0 && (
                <div className="rounded-lg border-4 border-red-600 bg-red-100 dark:bg-red-950/70 p-4 shadow-lg shadow-red-500/20">
                  <div className="flex gap-3">
                    <TriangleAlert className="h-7 w-7 shrink-0 text-red-600 dark:text-red-400 animate-pulse" />
                    <div className="space-y-2">
                      <p className="text-base font-extrabold uppercase tracking-wide text-red-800 dark:text-red-200">
                        {rebasadas.length} camión{rebasadas.length > 1 ? "es" : ""} rebasa
                        {rebasadas.length > 1 ? "n" : ""} su puesta a disposición
                      </p>
                      <p className="text-sm font-medium text-red-800 dark:text-red-300">
                        Al incluir{rebasadas.length > 1 ? "los" : "lo"}, la puesta se queda con{" "}
                        <strong>cantidad pendiente NEGATIVA</strong>: el PDF retira más de lo que
                        quedaba. Puede ser que falte una puesta por dar de alta, que el camión vaya
                        contra otro contrato, o que la cantidad esté mal leída. Se{" "}
                        {rebasadas.length > 1 ? "han dejado" : "ha dejado"}{" "}
                        <strong>sin marcar</strong>: revísalo y márcalo tú si la retirada es correcta.
                      </p>
                      <ul className="space-y-1 text-sm text-red-800 dark:text-red-200">
                        {rebasadas.map(({ p, n }) => (
                          <li key={p.id} className="flex flex-wrap items-center gap-x-2">
                            <span className="font-semibold">Fila {n}</span>
                            <span className="font-mono text-xs">{p.line.matricula}</span>
                            <span>
                              puesta <strong>{p.rebase!.numero_contrato}</strong>
                            </span>
                            <span className="tabular-nums">
                              quedaría en {formatNumber(p.rebase!.pendienteDespues)}{" "}
                              {p.rebase!.unit} ({formatNumber(p.rebase!.exceso)} de más)
                            </span>
                          </li>
                        ))}
                      </ul>
                    </div>
                  </div>
                </div>
              )}
              {/* Lo más grave primero: cifras que el PDF no ha leído igual dos veces. */}
              {dudosas.length > 0 && (
                <div className="rounded-lg border-4 border-red-600 bg-red-100 dark:bg-red-950/70 p-4 shadow-lg shadow-red-500/20">
                  <div className="flex gap-3">
                    <TriangleAlert className="h-7 w-7 shrink-0 text-red-600 dark:text-red-400 animate-pulse" />
                    <div className="space-y-2">
                      <p className="text-base font-extrabold uppercase tracking-wide text-red-800 dark:text-red-200">
                        Revisa {dudosas.length} cantidad{dudosas.length > 1 ? "es" : ""} antes de grabar
                      </p>
                      <p className="text-sm font-medium text-red-800 dark:text-red-300">
                        El documento se ha leído dos veces y estas cifras <strong>no han salido
                        iguales</strong>, así que alguna puede estar mal interpretada. Se han dejado{" "}
                        <strong>sin marcar</strong> a propósito: compruébalas en el PDF original y
                        márcalas tú si son correctas.
                      </p>
                      <ul className="space-y-1 text-sm text-red-800 dark:text-red-200">
                        {dudosas.map(({ p, n }) => (
                          <li key={p.id} className="flex flex-wrap items-center gap-x-2">
                            <span className="font-semibold">Fila {n}</span>
                            <span className="font-mono text-xs">{p.line.matricula}</span>
                            {p.line.ticket && (
                              <span className="text-xs opacity-80">ticket {p.line.ticket}</span>
                            )}
                            <span className="tabular-nums">
                              {formatNumber(p.line.cantidad_origen ?? p.line.cantidad)}
                              {" vs "}
                              {formatNumber(p.verificacion!.neto)}{" "}
                              {p.line.unidad_origen ?? p.line.unidad ?? ""}
                            </span>
                          </li>
                        ))}
                      </ul>
                    </div>
                  </div>
                </div>
              )}
              {/* Resumen de avisos: el detalle de cada uno se abre desde el
                  icono ⚠ de su propia fila. */}
              {(() => {
                const duplicadas = proposals.filter((p) =>
                  p.warnings.some((w) => w.includes("Ya existe una salida idéntica"))
                ).length;
                const conAvisos = proposals.filter((p) => p.warnings.length > 0).length;
                if (conAvisos === 0) return null;
                return (
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-1 rounded-lg border-2 border-amber-500 bg-amber-100 dark:bg-amber-950/60 px-3 py-2 text-sm">
                    <TriangleAlert className="h-5 w-5 shrink-0 text-amber-600 dark:text-amber-400" />
                    <span className="font-bold text-amber-900 dark:text-amber-200">
                      {conAvisos} fila{conAvisos > 1 ? "s" : ""} con avisos
                    </span>
                    {duplicadas > 0 && (
                      <span className="font-semibold text-red-700 dark:text-red-400">
                        · {duplicadas} parece{duplicadas > 1 ? "n" : ""} ya registrada
                        {duplicadas > 1 ? "s" : ""}
                      </span>
                    )}
                    <span className="text-xs text-amber-800/80 dark:text-amber-300/80">
                      — pulsa el icono ⚠ de cada fila para ver el detalle
                    </span>
                  </div>
                );
              })()}
              {alerts.length > 0 && <ResumenAlerts alerts={alerts} />}
              {unmatchedItems.length > 0 && (
                <div className="flex gap-3 rounded-lg border-2 border-red-600 bg-red-100 dark:border-red-500 dark:bg-red-950/60 p-3">
                  <TriangleAlert className="h-6 w-6 shrink-0 text-red-600 dark:text-red-400 mt-0.5" />
                  <div className="text-sm text-red-800 dark:text-red-300">
                    <p className="font-bold text-red-900 dark:text-red-200">
                      {unmatchedItems.length} línea{unmatchedItems.length > 1 ? "s" : ""} del PDF no se pueden procesar
                    </p>
                    <p className="mt-0.5 text-xs text-red-700/90 dark:text-red-300/90">
                      {unmatchedItems.map((p) => p.line.matricula || "sin matrícula").join(", ")}
                      {" "}— no se han encontrado en el sistema. Estas salidas{" "}
                      <strong>no se grabarán</strong>. Comprueba que la puesta está abierta o que el
                      almacén/producto coincide con los de la aplicación.
                    </p>
                  </div>
                </div>
              )}
              {/* Antes esta tabla tenía su propio "max-h-[60vh] overflow-auto"
                  independiente del resto del diálogo: con muchos avisos por
                  encima, quedaban DOS scrolls anidados sin límite conjunto y
                  el diálogo entero crecía más allá de la ventana igualmente.
                  Ahora fluye dentro del único scroll de más arriba. */}
              <ProposalTable
                items={proposals}
                onToggle={handleToggle}
                onEdit={handleEdit}
                onChoosePuesta={handleChoosePuesta}
                onSplit={handleSplit}
                onRemoveSplit={handleRemoveSplit}
              />
            </div>
          );
        })()}
        </div>

        <DialogFooter className="shrink-0">
          {!showResults ? (
            <>
              <Button variant="outline" onClick={() => handleOpenChange(false)} disabled={analyzing}>
                Cancelar
              </Button>
              <Button onClick={() => handleAnalyze("gemini")} disabled={!file || analyzing}>
                {analyzing ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <ScanSearch className="mr-2 h-4 w-4" />}
                {analyzing ? "Analizando…" : "Analizar Documento"}
              </Button>
            </>
          ) : (
            <>
              <Button
                variant="outline"
                onClick={() => { setProposals(null); setAlerts([]); setDescartadas([]); }}
                disabled={confirming}
              >
                <ArrowLeft className="mr-2 h-4 w-4" /> Volver
              </Button>
              <Button onClick={handleConfirm} disabled={confirming || selectedCount === 0}>
                {confirming ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <CheckCircle2 className="mr-2 h-4 w-4" />}
                {confirming
                  ? progreso
                    ? `Grabando ${progreso.hechas} de ${progreso.total}…`
                    : "Grabando…"
                  : `Confirmar ${selectedCount} salida(s)`}
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
