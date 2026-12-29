import { MAX_QTY, paiseToText, parsePaise, parseQty, qtyToText } from "@/lib/inventory/numbers";

/** An import's rows between the page and the server action. */
export interface ImportRows {
  batchKey: string;
  rows: number;
  counts: { id: string; key: string; counted: string }[];
  added: { serial: string; description: string; specification: string; rate: string | null; balance: string }[];
  fills: { id: string; specification: string | null; rate: string | null }[];
  archive: string[];
  /** archived products to bring back first (their balance is in `counts`) */
  restore: string[];
}

export const MAX_IMPORT_ROWS = 20_000;
/**
 * Lines sent to inv_import_apply (0033) in one go. It takes up to 5,000, but
 * looks through every product for each NEW one: 1,000 stay well inside the
 * database's 8 seconds, 5,000 new ones don't.
 */
export const IMPORT_PART = 1000;
/** Without 0034: this much is safe in parts (time, and 10 imports in 10 minutes). */
const PARTS_NEW = 3000;
const PARTS_LINES = 8000;
export const fitsInParts = (x: ImportRows) =>
  x.added.length <= PARTS_NEW && Math.max(x.counts.length + x.added.length, x.fills.length, x.archive.length) <= PARTS_LINES;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const KEY = /^[A-Za-z0-9:_-]{8,100}$/;
const UNUSABLE = "Some rows in the import are not usable. Please read the file again.";

/** Untrusted input -> checked, normalised rows (or the reason they can't be used). */
export function cleanImport(raw: unknown): { ok: true; rows: ImportRows } | { ok: false; error: string } {
  const x = raw as Partial<Record<keyof ImportRows, unknown>> | null;
  if (!x || typeof x !== "object" || typeof x.batchKey !== "string" || !KEY.test(x.batchKey)) return { ok: false, error: "Please read the file again." };
  const list = (v: unknown) => (Array.isArray(v) ? v : []) as Record<string, unknown>[];
  const str = (v: unknown, max: number) => (typeof v === "string" ? v.replace(/\s+/g, " ").trim().slice(0, max) : "");
  const qty = (v: unknown) => {
    const q = typeof v === "string" ? parseQty(v) : null;
    return q !== null && q >= BigInt(0) && q < MAX_QTY ? qtyToText(q) : null;
  };
  const rate = (v: unknown) => {
    if (v === null || v === undefined || v === "") return null;
    const p = typeof v === "string" ? parsePaise(v) : null;
    return p !== null && p >= BigInt(0) ? paiseToText(p) : undefined;
  };
  const [counts, added, fills, archive, restore] = [list(x.counts), list(x.added), list(x.fills), list(x.archive), list(x.restore)];
  if (counts.length + added.length > MAX_IMPORT_ROWS || [fills, archive, restore].some((l) => l.length > MAX_IMPORT_ROWS)) {
    return { ok: false, error: `At most ${MAX_IMPORT_ROWS.toLocaleString("en-IN")} rows per import.` };
  }
  const c2 = counts.map((c) => ({ id: String(c?.id), key: str(c?.key, 80), counted: qty(c?.counted) }));
  const a2 = added.map((a) => ({
    serial: str(a?.serial, 40), description: str(a?.description, 300), specification: str(a?.specification, 300), rate: rate(a?.rate), balance: qty(a?.balance),
  }));
  const f2 = fills.map((f) => ({ id: String(f?.id), specification: str(f?.specification, 300) || null, rate: rate(f?.rate) }));
  const ids = (l: unknown[]) => l.every((id) => typeof id === "string" && UUID.test(id));
  if (c2.some((c) => !UUID.test(c.id) || !c.key || c.counted === null) || f2.some((f) => !UUID.test(f.id) || f.rate === undefined)
      || a2.some((a) => !a.serial || !a.description || a.balance === null || a.rate === undefined) || !ids(archive) || !ids(restore)) {
    return { ok: false, error: UNUSABLE };
  }
  return {
    ok: true,
    rows: {
      batchKey: x.batchKey, rows: Math.max(0, Math.min(100000, Math.trunc(Number(x.rows) || 0))),
      counts: c2 as ImportRows["counts"], added: a2 as ImportRows["added"], fills: f2 as ImportRows["fills"],
      archive: archive as unknown as string[], restore: restore as unknown as string[],
    },
  };
}

/** More than one part, or something to restore: for inv_import_apply2 (0034). */
export const isLongImport = (x: ImportRows) =>
  x.restore.length > 0 || x.counts.length + x.added.length > IMPORT_PART || x.fills.length > IMPORT_PART || x.archive.length > IMPORT_PART;

/**
 * The import cut into parts for inv_import_apply (0033). Each part has its
 * own key made from the import's, so sending the whole import again applies
 * only what is missing.
 */
export function importParts(x: ImportRows): ImportRows[] {
  const lines = [...x.counts.map((c) => ({ c })), ...x.added.map((a) => ({ a }))] as { c?: ImportRows["counts"][number]; a?: ImportRows["added"][number] }[];
  const n = Math.max(1, Math.ceil(lines.length / IMPORT_PART), Math.ceil(x.fills.length / IMPORT_PART), Math.ceil(x.archive.length / IMPORT_PART));
  return Array.from({ length: n }, (_, i) => {
    const cut = <T>(l: T[]) => l.slice(i * IMPORT_PART, (i + 1) * IMPORT_PART);
    const part = cut(lines);
    return {
      batchKey: `${x.batchKey}:p${i + 1}`, rows: part.length, counts: part.flatMap((l) => (l.c ? [l.c] : [])), added: part.flatMap((l) => (l.a ? [l.a] : [])),
      fills: cut(x.fills), archive: cut(x.archive), restore: [],
    };
  });
}
