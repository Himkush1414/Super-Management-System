/**
 * lib/inventory/import-job.ts — what the import page's two workers do.
 *
 *   the opener    reads the picked file into rows, hands the rows to the
 *                 other worker and is then ended by the page: the file's
 *                 bytes, its unpacked XML and pdf.js go with it, for certain,
 *                 not whenever memory happens to be cleaned up;
 *   the comparer  gets the rows (plain text), finds the columns, compares
 *                 with the Inventory, and does it again when the person
 *                 chooses another column. The screen gets the result only.
 *
 * The file never leaves this device: nothing in this file stores, logs or
 * sends it or its name.
 *
 * No browser APIs here (they are passed in), so node --test runs it.
 */
import { LIMITS, SheetError, deadline, readSheet, type Check, type FileKind, type Inflate, type PdfItem, type ReadResult, type ReadStep } from "@/lib/inventory/sheet-read";
import { detectColumns, planImport, toRecords, type Detected, type KnownProduct, type Mapping, type Plan } from "@/lib/inventory/sheet-map";

export type JobIn =
  | { type: "open"; file: { size: number; arrayBuffer(): Promise<ArrayBuffer> }; to: { postMessage(m: Opened): void } }
  | { type: "compare"; products: KnownProduct[]; from: { onmessage: ((e: MessageEvent<Opened>) => unknown) | null } }
  | { type: "map"; id: number; mapping: Mapping };

/** What the opener hands over: the rows, nothing else of the file. */
export type Opened = Pick<ReadResult, "kind" | "rows" | "notes">;

export interface Compared {
  /** null: more rows than the limit under this mapping */
  plan: Plan | null;
  repeatedHeadings: number;
  artefacts: number;
}
export interface FileInfo {
  kind: FileKind;
  rows: number;
  notes: string[];
  detected: Detected;
  /** the heading row's texts, for the column menus */
  headings: string[];
}
export type JobStep = "open" | ReadStep | "compare";
export type JobOut =
  | { type: "progress"; step: JobStep; part: number }
  | { type: "read"; info: FileInfo; result: Compared }
  | { type: "mapped"; id: number; result: Compared }
  | { type: "error"; code: string; message: string };

export interface JobIo {
  inflate: Inflate;
  pdfItems: (bytes: Uint8Array, check: Check) => Promise<PdfItem[][]>;
}

export const UNREADABLE =
  "The file couldn't be read. Use PDF (with text), Word (.docx), Excel (.xlsx) or CSV, or enter the balances by hand.";

/** One worker's job (either of the two). `post` sends an answer to the page. */
export function importJob(io: JobIo, post: (m: JobOut) => void) {
  let rows: string[][] | null = null;
  let products: KnownProduct[] = [];
  let header = -1;

  function compare(mapping: Mapping): Compared {
    try {
      const r = toRecords(rows ?? [], { header, mapping }, LIMITS.maxRows);
      return { plan: planImport(r.records, products), repeatedHeadings: r.repeatedHeadings, artefacts: r.artefacts };
    } catch (e) {
      if ((e as { code?: string })?.code === "too_many_rows") return { plan: null, repeatedHeadings: 0, artefacts: 0 };
      throw e;
    }
  }

  async function open(m: Extract<JobIn, { type: "open" }>) {
    if (m.file.size > LIMITS.maxBytes) throw new SheetError("too_big", `The file is larger than ${LIMITS.maxBytes / 1024 / 1024} MB.`);
    if (m.file.size === 0) throw new SheetError("empty", "The file is empty.");
    let step: JobStep = "open";
    let last = 0;
    const tell = (part: number, always = false) => {
      const t = Date.now();
      if (!always && t - last < 80) return; // the screen can't show more
      last = t;
      post({ type: "progress", step, part: Math.min(1, Math.max(0, part)) });
    };
    tell(0, true);
    const r = await readSheet(new Uint8Array(await m.file.arrayBuffer()), io, deadline(LIMITS.timeoutMs, tell), (s) => {
      step = s;
      tell(0, true);
    });
    if (!r.rows.length) throw new SheetError("no_table", "No rows were found.");
    m.to.postMessage({ kind: r.kind, rows: r.rows, notes: r.notes });
  }

  function receive(r: Opened) {
    post({ type: "progress", step: "compare", part: 0 });
    rows = r.rows;
    const detected = detectColumns(rows);
    header = detected.header;
    const result = compare(detected.mapping);
    post({
      type: "read",
      info: { kind: r.kind, rows: rows.length, notes: r.notes, detected, headings: header >= 0 ? rows[header].map((c) => c.trim().slice(0, 28)) : [] },
      result,
    });
  }

  // our own reasons only: never the file's name or content
  const failed = (e: unknown) =>
    post({ type: "error", code: e instanceof SheetError ? e.code : "corrupt", message: e instanceof SheetError ? e.message : UNREADABLE });

  return async (m: JobIn) => {
    try {
      if (m.type === "open") await open(m);
      else if (m.type === "map") post({ type: "mapped", id: m.id, result: compare(m.mapping) });
      else {
        products = m.products;
        m.from.onmessage = (e) => {
          try {
            receive(e.data);
          } catch (x) {
            failed(x);
          }
        };
      }
    } catch (e) {
      failed(e);
    }
  };
}
