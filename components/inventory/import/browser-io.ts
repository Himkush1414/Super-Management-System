/**
 * The import page's side of its two workers (reader.worker.ts). The picked
 * file is handed to the opener as a File handle; its bytes are only ever
 * read there, in memory, and the opener is ended as soon as the rows have
 * been compared. Nothing is uploaded, written to disk, kept in the
 * browser's storage or logged.
 */
import { LIMITS, SheetError } from "@/lib/inventory/sheet-read";
import { UNREADABLE, type Compared, type FileInfo, type JobIn, type JobOut, type JobStep } from "@/lib/inventory/import-job";
import type { KnownProduct, Mapping } from "@/lib/inventory/sheet-map";

export type Progress = { step: JobStep; part: number };

const startWorker = () => new Worker(new URL("./reader.worker.ts", import.meta.url), { type: "module" });

/** One file's reader: read it, compare it again with other columns, or stop at any moment. */
export class DocumentReader {
  /** holds the file while it is read; ended as soon as the rows are out */
  private opener: Worker | null = null;
  /** holds the rows, for choosing other columns */
  private worker: Worker | null = null;
  private fail: ((e: SheetError) => void) | null = null;
  private make: () => Worker;
  private timeoutMs: number;
  private asked = 0;

  constructor(make: () => Worker = startWorker, timeoutMs = LIMITS.timeoutMs + 1000) {
    this.make = make;
    this.timeoutMs = timeoutMs;
  }

  read(file: File, products: KnownProduct[], onProgress: (p: Progress) => void): Promise<{ info: FileInfo; result: Compared; ms: number }> {
    this.close();
    if (file.size > LIMITS.maxBytes) return Promise.reject(new SheetError("too_big", `The file is larger than ${LIMITS.maxBytes / 1024 / 1024} MB.`));
    if (file.size === 0) return Promise.reject(new SheetError("empty", "The file is empty."));
    const t0 = performance.now();
    const { port1, port2 } = new MessageChannel();
    return this.ask({ type: "compare", products, from: port1 }, [port1], { type: "open", file, to: port2 }, [port2], (m) => (m.type === "read" ? { info: m.info, result: m.result, ms: Math.round(performance.now() - t0) } : null), onProgress);
  }

  /** The same rows under other columns (the file isn't needed again). */
  map(mapping: Mapping): Promise<Compared> {
    this.fail?.(new SheetError("cancelled", "Replaced by a newer choice."));
    const id = ++this.asked; // an answer to an earlier choice is not this one's
    return this.ask({ type: "map", id, mapping }, [], null, [], (m) => (m.type === "mapped" && m.id === id ? m.result : null));
  }

  private end() {
    this.opener?.terminate();
    this.worker?.terminate();
    this.opener = this.worker = null;
  }

  /** Stop now: the workers, pdf.js and everything they hold are gone. */
  close() {
    const fail = this.fail;
    this.fail = null;
    this.end();
    fail?.(new SheetError("cancelled", "Stopped."));
  }

  private ask<T>(
    msg: JobIn, ports: MessagePort[], open: JobIn | null, openPorts: MessagePort[],
    pick: (m: JobOut) => T | null, onProgress?: (p: Progress) => void,
  ): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const over = () => {
        clearTimeout(timer);
        this.fail = null;
      };
      const stop = (e: SheetError) => {
        over();
        this.end();
        reject(e);
      };
      this.fail = (e) => {
        over();
        reject(e);
      };
      // a hard limit from outside too: a worker stuck in one step can't check its own clock
      const timer = setTimeout(() => stop(new SheetError("timeout", "The file took too long to read.")), this.timeoutMs);
      const listen = (w: Worker) => {
        w.onmessage = (e: MessageEvent<JobOut>) => {
          if (this.worker !== w && this.opener !== w) return; // from a reader already stopped
          const m = e.data;
          if (m.type === "progress") onProgress?.({ step: m.step, part: m.part });
          else if (m.type === "error") stop(new SheetError(m.code as SheetError["code"], m.message));
          else {
            const v = pick(m);
            if (v === null) return;
            over();
            this.opener?.terminate(); // the document is gone from here on
            this.opener = null;
            resolve(v);
          }
        };
        w.onerror = (e) => {
          e.preventDefault?.();
          stop(new SheetError("corrupt", "The reader stopped (the file may be too large for this device, or the connection dropped). Try again, or split the file."));
        };
        return w;
      };
      try {
        this.worker ??= this.make();
        if (open) listen((this.opener = this.make())).postMessage(open, openPorts);
        listen(this.worker).postMessage(msg, ports);
      } catch {
        stop(new SheetError("unsupported", "This browser can't read files here. Update it and try again."));
      }
    });
  }
}

/** A message for the screen: never the file's name or content. */
export function readError(e: unknown): string {
  return e instanceof SheetError ? e.message : UNREADABLE;
}
export const isCancelled = (e: unknown) => e instanceof SheetError && e.code === "cancelled";

const STEP_TEXT: Record<JobStep, string> = {
  open: "Opening the file", unpack: "Unpacking", pages: "Reading the pages", rows: "Reading the rows", compare: "Comparing with the Inventory",
};
const FROM: Record<JobStep, [number, number]> = { open: [0, 5], unpack: [5, 25], pages: [5, 80], rows: [25, 90], compare: [90, 100] };
/** The progress line: which step, and how much of the whole read is done (never backwards). */
export function progressView(p: Progress, before = 0): { text: string; percent: number } {
  const [a, b] = FROM[p.step];
  return { text: STEP_TEXT[p.step], percent: Math.max(before, Math.round(a + (b - a) * p.part)) };
}

/**
 * An import's rows for the server: as they are when small, gzipped when a
 * long list would come near the request limit (2 MB here, 4.5 MB at Vercel).
 */
export async function packRows(json: string): Promise<Uint8Array | null> {
  if (json.length < 1_000_000) return null;
  const stream = new Blob([json]).stream().pipeThrough(new CompressionStream("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}
