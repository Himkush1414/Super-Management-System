/**
 * lib/inventory/as-of.ts — a finished period shows the products that were
 * active when it ended.
 *
 * The database marks a product archived NOW. Archiving one in December must
 * not take it out of November: its figures there are closed. So for a closed
 * month, or an export that ends in one, a product archived after the period's
 * last day still counts as active in it. The current month follows the live
 * state (archived, pending) as before.
 *
 * Pure functions (tested); the reads are in data.ts.
 */
import { addDays } from "@/lib/inventory/ranges";
import type { InvPage3, InvProductRow, InvRangeReport } from "@/lib/inventory/types";

/** An archived product as the table holds it (numbers as text). */
export interface ArchivedRow {
  id: string;
  serial_no: string;
  description: string;
  specification: string;
  rate: string | null;
  custom: Record<string, string> | null;
  opening_month: string;
  archived_at: string | null;
}

const IST_MS = 5.5 * 60 * 60 * 1000;
/** The day in India of a timestamp ("2026-12-29T19:00:00Z" -> "2026-12-30"). */
export const istDay = (at: string) => new Date(Date.parse(at) + IST_MS).toISOString().slice(0, 10);

/** Archived, but only after `day` (so still active on it). */
export const archivedAfter = (p: Pick<ArchivedRow, "archived_at">, day: string) => p.archived_at !== null && istDay(p.archived_at) > day;

/** "2026-11-01" -> "2026-11-30" */
export function monthEnd(month: string): string {
  const [y, m] = month.split("-").map(Number);
  return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
}

/** A closed month's page with the products archived since then active again (in that month only). */
export function pageAsOf(page: InvPage3, archived: ArchivedRow[]): InvPage3 {
  if (page.is_current) return page;
  const end = monthEnd(page.month);
  const later = new Set(archived.filter((p) => archivedAfter(p, end)).map((p) => p.id));
  if (!later.size) return page;
  const id = page.fields.indexOf("id");
  const active = page.fields.indexOf("is_active");
  return { ...page, rows: page.rows.map((r) => (later.has(r[id] as string) ? r.map((v, i) => (i === active ? true : v)) : r)) };
}

/** The products a report ending on `to` needs besides the database's answer. */
export const activeOn = (archived: ArchivedRow[], to: string) => archived.filter((p) => p.opening_month <= to && archivedAfter(p, to));

/**
 * A finished range's report with the products archived since then. The
 * database leaves out an archived product with no entry in the range; its
 * opening and closing are its balance on the last day:
 *   `later`   the report from the day after to today: its opening is that balance
 *   `balance` the balance now, for a product with nothing after the range
 */
export function reportAsOf(report: InvRangeReport, active: ArchivedRow[], later: InvProductRow[], balance: Map<string, string>): InvRangeReport {
  if (!active.length) return report;
  const byId = new Map(active.map((p) => [p.id, p]));
  const listed = new Set(report.products.map((p) => p.id));
  const after = new Map(later.map((p) => [p.id, p.opening]));
  const products = report.products.map((p) => (byId.has(p.id) ? { ...p, is_active: true } : p));
  for (const p of active) {
    if (listed.has(p.id)) continue;
    const b = after.get(p.id) ?? balance.get(p.id) ?? "0";
    products.push({
      id: p.id, serial_no: p.serial_no, description: p.description, specification: p.specification, rate: p.rate, custom: p.custom ?? {},
      is_active: true, opening: b, adjustment: "0", received: "0", issued: "0", balance: b, pending: false,
    });
  }
  products.sort((a, b) => (a.serial_no < b.serial_no ? -1 : a.serial_no > b.serial_no ? 1 : 0));
  return { ...report, products };
}

export const dayAfter = (day: string) => addDays(day, 1);
