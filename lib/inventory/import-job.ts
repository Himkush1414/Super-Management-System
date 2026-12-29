/**
 * lib/inventory/import-job.ts — what the import page's worker does: read the
 * picked file into rows, find the columns, compare with the Inventory.
 *
 * The file never leaves this device: it is opened here, in memory, and
 * nothing in this file stores, logs or sends it or its name. The bytes, the
 * unpacked XML and the PDF's text pieces are only local variables of one
 * read; once the rows exist nothing refers to them any more. The rows (plain
 * text) stay in the worker so another column can be chosen without the file;
 * the screen gets the comparison only.
 *
 * No browser APIs here (they are passed in), so node --test runs it.
 */
import { LIMITS, SheetError, deadline, readSheet, type Check, type FileKind, type Inflate, type PdfItem, type ReadStep } from "@/lib/inventory/sheet-read";
import { detectColumns, planImport, toRecords, type Detected, type KnownProduct, type Mapping, type Plan } from "@/lib/inventory/sheet-map";

export type JobIn =
  | { type: "read"; file: { size: number; arrayBuffer(): Promise<ArrayBuffer> }; products: KnownProduct[] }
  | { type: "map"; id: number; mapping: Mapping };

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

/** One worker's job. `post` sends an answer to the page. */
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

  async function read(m: Extract<JobIn, { type: "read" }>) {
    if (m.file.size > LIMITS.maxBytes) throw new SheetError("too_big", `The file is larger than ${LIMITS.maxBytes / 1024 / 1024} MB.`);
    if (m.file.size === 0) throw new SheetError("empty", "The file is empty.");
    products = m.products;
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
    step = "compare";
    tell(0, true);
    // a cell cut out of the file's text can keep that whole text in memory: copied, it doesn't
    rows = structuredClone(r.rows);
    const detected = detectColumns(rows);
    header = detected.header;
    const result = compare(detected.mapping);
    post({
      type: "read",
      info: { kind: r.kind, rows: rows.length, notes: r.notes, detected, headings: header >= 0 ? rows[header].map((c) => c.trim().slice(0, 28)) : [] },
      result,
    });
  }

  return async (m: JobIn) => {
    try {
      if (m.type === "read") await read(m);
      else post({ type: "mapped", id: m.id, result: compare(m.mapping) });
    } catch (e) {
      // our own reasons only: never the file's name or content
      post({ type: "error", code: e instanceof SheetError ? e.code : "corrupt", message: e instanceof SheetError ? e.message : UNREADABLE });
    }
  };
}
