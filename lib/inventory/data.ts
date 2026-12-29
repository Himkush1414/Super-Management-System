import "server-only";

import { createClient } from "@/lib/supabase/server";
import { ReadError } from "@/lib/data/read";
import { perf } from "@/lib/perf";
import { activeOn, dayAfter, pageAsOf, reportAsOf, type ArchivedRow } from "@/lib/inventory/as-of";
import { istToday } from "@/lib/inventory/ranges";
import type { InvHistory, InvOverview, InvPage3, InvRangeReport } from "@/lib/inventory/types";

/**
 * Inventory reads. Always with the signed-in account's own session (never
 * the service role): the RPCs check the role in Postgres and RLS limits
 * every inv_ table, so the database enforces who sees what on its own.
 */

/** The main page: columns, settings, products with the month's figures, trend, top 10. */
export async function getInventoryOverview(month: string | null): Promise<InvOverview> {
  const pf = perf("inventory.overview");
  const supabase = await createClient();
  const { data, error } = await pf.time("rpc.inv_overview", supabase.rpc("inv_overview", { p_month: month }));
  pf.end({ ok: !error });
  if (error || !data) throw new ReadError("the inventory", error ?? "empty answer");
  return data as InvOverview;
}

/**
 * The main page, compact (inv_page, 0029): the same figures as
 * inv_overview with field names once and no trailing zeros. The trend /
 * top 10 come back only for the admin tier (the database decides), so this
 * can run before the caller's role is known.
 */
export async function getInventoryPage(month: string | null): Promise<InvPage3> {
  const archivedP = month ? getArchivedRows() : Promise.resolve([]);
  archivedP.catch(() => {}); // handled below; never an unhandled rejection
  const pf = perf("inventory.page");
  const supabase = await createClient();
  // inv_page3 (0031) = inv_page2 (minimum stock, last receipt, low count, party names)
  // + each row's stock count adjustment and pending state: one call
  const { data, error } = await pf.time("rpc.inv_page3", supabase.rpc("inv_page3", { p_month: month, p_analytics: true }));
  pf.end({ ok: !error });
  if (error || !data) throw new ReadError("the inventory", error ?? "empty answer");
  // a closed month keeps the products that were active when it ended
  return pageAsOf(data as InvPage3, await archivedP);
}

/** Every archived product (read page by page: the API answers 1,000 rows at most). */
async function getArchivedRows(): Promise<ArchivedRow[]> {
  const supabase = await createClient();
  const out: ArchivedRow[] = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await supabase
      .from("inv_products")
      .select("id, serial_no, description, specification, rate::text, custom, opening_month, archived_at")
      .eq("is_active", false)
      .order("id")
      .range(from, from + 999);
    if (error) throw new ReadError("the archived products", error);
    out.push(...(data as unknown as ArchivedRow[]));
    if (data.length < 1000) return out;
  }
}

/** Party search's data (all months): per product and party, quantity and last challan / bill / date. */
export async function getPartyIndex(): Promise<{ fields: string[]; rows: unknown[][] }> {
  const supabase = await createClient();
  const { data, error } = await supabase.rpc("inv_party_index");
  if (error || !data) throw new ReadError("the party list", error ?? "empty answer");
  return data as { fields: string[]; rows: unknown[][] };
}

export async function getInventoryHistory(productId: string): Promise<InvHistory> {
  const supabase = await createClient();
  // inv_product_history3 (0031) = inv_product_history2 (each entry's details)
  // + the stock counts and the closed months with their adjustment
  const { data, error } = await supabase.rpc("inv_product_history3", { p_product_id: productId, p_limit: 30 });
  if (error || !data) throw new ReadError("the product history", error ?? "empty answer");
  return data as InvHistory;
}

/**
 * `from` null = from the first month any product has stock ("All").
 * inv_range_report2 (0031): every row also carries its stock count
 * adjustment, so Opening + Adjustment + Received − Issued = Closing, and
 * whether it is pending in the current month.
 *
 * A range that ends before this month keeps the products that were active on its
 * last day, also the ones archived since (as-of.ts).
 */
export async function getInventoryRange(from: string | null, to: string): Promise<InvRangeReport> {
  const today = istToday();
  const over = to < `${today.slice(0, 7)}-01`; // the current month always follows the live state
  const [report, archived] = await Promise.all([rangeReport(from, to), over ? getArchivedRows() : []]);
  const active = activeOn(archived, to);
  if (!active.length) return report;
  const [later, list] = await Promise.all([rangeReport(dayAfter(to), today), getArchiveList()]);
  return reportAsOf(report, active, later.products, new Map(list.products.map((p) => [p.id, p.balance])));
}

async function rangeReport(from: string | null, to: string): Promise<InvRangeReport> {
  const supabase = await createClient();
  const { data, error } = await supabase.rpc("inv_range_report2", { p_from: from, p_to: to });
  if (error || !data) throw new ReadError("the inventory report", error ?? "empty answer");
  return data as InvRangeReport;
}

/** One archived product for the Archive tab (0032). */
export interface InvArchivedProduct {
  id: string;
  serial_no: string;
  description: string;
  specification: string;
  archived_at: string | null;
  /** the balance it was archived with (opening + every entry + every stock count) */
  balance: string;
  /** any ledger entry, stock count or closed month: can only be restored, never deleted */
  has_history: boolean;
  entries: number;
}

/** The Archive tab: archived products, newest archive first, and how many were ever deleted. */
export async function getArchiveList(): Promise<{ products: InvArchivedProduct[]; deleted: number }> {
  const supabase = await createClient();
  const { data, error } = await supabase.rpc("inv_archive_list");
  if (error || !data) throw new ReadError("the archive", error ?? "empty answer");
  const d = data as { fields: string[]; rows: unknown[][]; deleted: number };
  const at = (f: string) => d.fields.indexOf(f);
  return {
    deleted: Number(d.deleted ?? 0),
    products: d.rows.map((r) => ({
      id: r[at("id")] as string,
      serial_no: r[at("serial_no")] as string,
      description: (r[at("description")] as string) ?? "",
      specification: (r[at("specification")] as string) ?? "",
      archived_at: (r[at("archived_at")] as string | null) ?? null,
      balance: (r[at("balance")] as string) ?? "0",
      has_history: r[at("has_history")] === true,
      entries: Number(r[at("entries")] ?? 0),
    })),
  };
}
