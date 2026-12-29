/**
 * The import page's worker: the file is read and compared here, off the
 * screen's thread, so the page never freezes. Ending the worker (Cancel, a
 * timeout, leaving the page) stops everything at once and frees its memory,
 * including pdf.js's own worker, which is started from this one.
 */
import { SheetError, pdfTextItems, type PdfJs } from "@/lib/inventory/sheet-read";
import { importJob, type JobIn, type JobOut } from "@/lib/inventory/import-job";

const scope = self as unknown as { onmessage: ((e: MessageEvent<JobIn>) => void) | null; postMessage(m: JobOut): void };

const TOO_OLD = "This browser can't open Word / Excel files. Update it, or use a PDF or CSV.";

/** Inflate a zip part with the browser's DecompressionStream, never writing past `maxOut` bytes. */
async function inflate(data: Uint8Array, maxOut: number): Promise<Uint8Array> {
  let ds: DecompressionStream;
  try {
    ds = new DecompressionStream("deflate-raw" as CompressionFormat);
  } catch {
    throw new SheetError("unsupported", TOO_OLD);
  }
  // one buffer of the declared size (already capped): no second copy of a large part
  const out = new Uint8Array(maxOut);
  let at = 0;
  const reader = new Blob([data as BlobPart]).stream().pipeThrough(ds).getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (at + value.length > maxOut) {
        await reader.cancel().catch(() => {});
        throw new SheetError("zip_bomb", "A part of the file is larger than it says.");
      }
      out.set(value, at);
      at += value.length;
    }
  } catch (e) {
    if (e instanceof SheetError) throw e;
    throw new SheetError("corrupt", "The file is damaged.");
  }
  return out.subarray(0, at);
}

/** pdf.js, loaded only when a PDF is picked. */
async function loadPdfJs(): Promise<PdfJs> {
  const pdfjs = await import("pdfjs-dist");
  pdfjs.GlobalWorkerOptions.workerPort ??= new Worker(new URL("pdfjs-dist/build/pdf.worker.min.mjs", import.meta.url), { type: "module" });
  return pdfjs as unknown as PdfJs;
}

const job = importJob(
  { inflate, pdfItems: async (bytes, check) => pdfTextItems(await loadPdfJs(), bytes, check, true) },
  (m) => scope.postMessage(m),
);
scope.onmessage = (e) => void job(e.data);
