#!/usr/bin/env node
// ============================================================================
// ONE TIME: start the Inventory fresh by ARCHIVING every active product.
//
//   node scripts/inventory/archive-all.mjs                      # dry run: counts only, writes nothing
//   node scripts/inventory/archive-all.mjs --apply --expect N   # N = the active count the dry run printed
//
// Archiving is what the app's own Archive button does (is_active = false and
// a line in the product's change log). NOTHING is deleted: products, ledger
// entries, stock counts, month snapshots and history all stay, and every
// product can be restored from the Archive tab.
//
// It refuses to run (--apply) unless:
//   - a backup from scripts/inventory/backup.mjs, at most one hour old, is in
//     the backup folder, its checksum is right, it is of this project, and its
//     row counts are the live ones;
//   - --expect is exactly the number of active products now;
//   - it has not been applied before (a marker beside the backups).
// Everything happens in one transaction under the ledger lock; the ledger,
// stock counts and snapshots are hashed before and after inside it, and any
// difference undoes everything. It prints counts only.
//
// Needs SUPABASE_ACCESS_TOKEN + SUPABASE_PROJECT_REF in the shell.
// ============================================================================
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadEnv, localPath, managementQuery, projectRef } from "./lib.mjs";

/** The tables that must be byte-for-byte the same afterwards. */
export const UNTOUCHED = [
  "inv_transactions", "inv_stock_counts", "inv_month_snapshots", "inv_closed_months",
  "inv_month_snapshots2", "inv_closed_months2", "inv_import_runs", "inv_product_tombstones",
];
const HOUR = 60 * 60 * 1000;

/** Read-only: the counts the dry run prints and --apply compares with the backup. */
export const countsSql = () => `
select count(*) filter (where is_active)::int as active, count(*) filter (where not is_active)::int as archived, count(*)::int as inv_products,
       (select count(*)::int from public.inv_transactions) as inv_transactions,
       (select count(*)::int from public.inv_stock_counts) as inv_stock_counts,
       (select count(*)::int from public.inv_month_snapshots) as inv_month_snapshots,
       (select count(*)::int from public.inv_month_snapshots2) as inv_month_snapshots2
  from public.inv_products`;

/** The one write, all or nothing. `expect` is a checked whole number. */
export function archiveSql(expect) {
  if (!Number.isSafeInteger(expect) || expect < 1) throw new Error("--expect must be the number of active products");
  const hash = UNTOUCHED.map((t) => `(select md5(coalesce(string_agg(x::text, '|' order by x::text), '')) from public.${t} x)`).join(" || ");
  return `
begin;
do $archive$
declare
  v_ids    uuid[];
  v_before text;
  v_total  int;
  v_n      int;
  v_logs   int;
begin
  perform public.inv_ledger_lock(true);          -- no entry, count or import runs meanwhile
  perform 1 from public.inv_products order by id for update;
  select array_agg(id) into v_ids from public.inv_products where is_active;
  if coalesce(cardinality(v_ids), 0) <> ${expect} then
    raise exception 'expected ${expect} active products, found %: nothing changed', coalesce(cardinality(v_ids), 0);
  end if;
  select ${hash} into v_before;
  select count(*) into v_total from public.inv_products;

  insert into public.inv_product_log (product_id, action, before, after)
  select p.id, 'archive', public.inv_product_json(p), public.inv_product_json(p) || '{"is_active": false}'::jsonb
    from public.inv_products p where p.id = any(v_ids) order by p.serial_no;
  get diagnostics v_logs = row_count;
  update public.inv_products set is_active = false, archived_at = now(), archived_by = null where id = any(v_ids);
  get diagnostics v_n = row_count;

  if v_n <> ${expect} or v_logs <> ${expect} or exists (select 1 from public.inv_products where is_active)
     or (select count(*) from public.inv_products) <> v_total or v_before is distinct from (select ${hash}) then
    raise exception 'the check after archiving failed: nothing changed';
  end if;
end $archive$;
commit;
${countsSql()};`;
}

/** The newest backup, checked: {ok, why?, counts?}. `now` and `ref` are passed in (tested). */
export function checkBackup(dir, ref, now = Date.now()) {
  if (!existsSync(dir)) return { ok: false, why: "the backup folder doesn't exist" };
  const file = readdirSync(dir).filter((f) => /^inventory-backup-.*\.json$/.test(f)).sort().at(-1);
  if (!file) return { ok: false, why: "no backup found" };
  const text = readFileSync(join(dir, file));
  const sums = join(dir, file.replace(/\.json$/, ".sha256"));
  const sha = createHash("sha256").update(text).digest("hex");
  if (!existsSync(sums) || !readFileSync(sums, "utf8").includes(sha)) return { ok: false, why: "the newest backup's checksum is missing or wrong" };
  const b = JSON.parse(text.toString("utf8"));
  const age = now - Date.parse(b.taken_at);
  if (!(age >= 0 && age <= HOUR)) return { ok: false, why: "the newest backup is older than one hour" };
  if (b.project_ref !== ref) return { ok: false, why: "the newest backup is of another project" };
  return { ok: true, counts: Object.fromEntries(Object.entries(b.tables).map(([k, v]) => [k, v.count])) };
}

async function main() {
  const env = loadEnv();
  const apply = process.argv.includes("--apply");
  const ref = projectRef(env);
  if (!env.get("SUPABASE_ACCESS_TOKEN") || !ref) throw new Error("set SUPABASE_ACCESS_TOKEN and SUPABASE_PROJECT_REF in the shell");
  const dir = resolve(localPath(env.get("INVENTORY_BACKUP_DIR") || "D:\\NR-Backups\\inventory"));
  const marker = join(dir, `archive-all-${ref}.applied.json`);
  const [now] = await managementQuery(env, `begin read only;\n${countsSql()};\nrollback;`);
  const line = (r) => `${r.active} active, ${r.archived} archived, ${r.inv_products} products in all; ${r.inv_transactions} ledger entries, ${r.inv_stock_counts} stock counts, ${r.inv_month_snapshots} + ${r.inv_month_snapshots2} month snapshots`;
  console.log(`Now:    ${line(now)}`);
  const backup = checkBackup(dir, ref);
  const same = backup.ok && Object.entries(backup.counts).every(([k, v]) => now[k] === undefined || now[k] === v);
  console.log(`Backup: ${!backup.ok ? backup.why : same ? "less than an hour old, checksum right, same row counts" : "its row counts are not the live ones"}`);
  if (!apply) {
    console.log(`DRY RUN: nothing was written. It would archive ${now.active} products and delete nothing.`);
    if (now.active) console.log(`To apply: --apply --expect ${now.active}`);
    return;
  }
  if (existsSync(marker)) throw new Error("already applied once on this project: refusing to run again");
  if (!backup.ok || !same) throw new Error("take a fresh backup first (scripts/inventory/backup.mjs)");
  const i = process.argv.indexOf("--expect");
  const expect = i > 0 ? Number(process.argv[i + 1]) : NaN;
  if (expect !== now.active) throw new Error(`--expect must be ${now.active} (the active products now)`);
  const [after] = await managementQuery(env, archiveSql(expect));
  writeFileSync(marker, JSON.stringify({ applied_at: new Date().toISOString(), archived: expect }) + "\n");
  console.log(`After:  ${line(after)}`);
  console.log(`APPLIED: ${expect} products archived, 0 deleted. The ledger, stock counts and snapshots are unchanged (checked inside the transaction).`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  main().catch((e) => {
    console.error(`Stopped: ${String(e.message).replace(/sbp_[A-Za-z0-9]+/g, "<token>")}`);
    process.exit(1);
  });
}
