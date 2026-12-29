// Starting the Inventory fresh: every product archived, new ones added, and
// the 1 January 2027 rollover, with a fake clock. Also inv_import_apply2
// (0034). PGlite (Postgres 17, in-process), fake data only.
import "../helpers/alias.mjs";
import test from "node:test";
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { makeDb, asUser } from "./harness.mjs";
import { UNTOUCHED, archiveSql, checkBackup, countsSql } from "../../scripts/inventory/archive-all.mjs";
import { dryRunSql } from "../../scripts/inventory/rollover-dry-run.mjs";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "../..");
const ROLES = ["head_admin", "admin", "marketing", "production", "dispatcher", "inventory"];

async function setup(migrations) {
  const db = await makeDb(REPO, migrations);
  const ids = {};
  for (const role of ROLES) {
    const id = randomUUID();
    ids[role] = id;
    await db.query(`insert into auth.users (id, email, raw_user_meta_data) values ($1, $2, $3)`,
      [id, `test-${role}@example.invalid`, JSON.stringify({ username: `test_${role}`, full_name: `Test ${role}`, role })]);
    await db.query(`update public.profiles set role = $2::user_role where id = $1`, [id, role]);
  }
  await db.query(`update public.inv_count_settings set counts_from = '2026-12-01'`);
  return { db, ids };
}
const setToday = (db, iso) => db.exec(`create or replace function public.inv_today() returns date language sql stable
                 set search_path = public as $$ select '${iso}'::date $$;`);
const rpc = (db, who, fn, args = {}) => asUser(db, who, (tx) => {
  const names = Object.keys(args);
  return tx.query(`select public.${fn}(${names.map((n, i) => `${n} => $${i + 1}`).join(", ")}) as r`, Object.values(args)).then((x) => x.rows[0].r);
});
const denied = (p) => assert.rejects(p, (e) => /not permitted|permission denied/.test(e.message));
const one = async (db, sql, args = []) => (await db.query(sql, args)).rows[0];
const add = async (db, ids, serial, opening, rate = "2.00", spec = "Sample") => {
  const r = await rpc(db, ids.inventory, "inv_add_product_v2", { p_serial_no: serial, p_description: `Dummy ${serial}`, p_specification: spec,
    p_rate: rate, p_opening_qty: opening, p_custom: "{}", p_min_stock: null });
  assert.equal(r.status, "ok", JSON.stringify(r));
  return r.id;
};
const entry = (db, ids, id, kind, qty, date) => rpc(db, ids.inventory, "inv_record_entry2", { p_product_id: id, p_kind: kind, p_qty: qty,
  p_entry_date: date, p_note: null, p_idempotency_key: randomUUID() });
const count = (db, ids, id, counted) => rpc(db, ids.inventory, "inv_record_stock_count", { p_product_id: id, p_counted: counted, p_note: null, p_idempotency_key: randomUUID() });
const page = (db, who, month = null) => rpc(db, who, "inv_page3", { p_month: month, p_analytics: true });
const bySerial = (pg) => Object.fromEntries(pg.rows.map((r) => [r[1], Object.fromEntries(pg.fields.map((f, i) => [f, r[i]]))]));
const hashes = async (db, tables = UNTOUCHED) => {
  const out = {};
  for (const t of tables) out[t] = (await one(db, `select md5(coalesce(string_agg(x::text, '|' order by x::text), '')) h from public.${t} x`)).h;
  return out;
};
const dryRun = async (db, asOf) => {
  await db.exec("begin read only");
  try {
    return await one(db, dryRunSql(asOf));
  } finally {
    await db.exec("rollback");
  }
};
const apply2 = (db, who, a) => rpc(db, who, "inv_import_apply2", { p_batch_key: a.key ?? randomUUID(), p_counts: JSON.stringify(a.counts ?? []),
  p_new: JSON.stringify(a.added ?? []), p_fills: JSON.stringify(a.fills ?? []), p_archive: a.archive ?? [], p_restore: a.restore ?? [], p_rows: a.rows ?? 0 });

/** Like live on 29 December: a November with entries, December opened, one product counted, one archived earlier. */
async function december(db, ids) {
  await setToday(db, "2026-11-17");
  const a = await add(db, ids, "ZZ-801", "10");
  const b = await add(db, ids, "ZZ 802", "4.5", null, "");
  const c = await add(db, ids, "ZZ-803", "0");
  const old = await add(db, ids, "ZZ-804", "7");
  assert.equal((await entry(db, ids, a, "receive", "5", "2026-11-17")).status, "ok");
  assert.equal((await entry(db, ids, a, "issue", "3", "2026-11-17")).status, "ok");
  assert.equal((await rpc(db, ids.inventory, "inv_set_product_active", { p_product_id: old, p_active: false })).status, "ok");
  await setToday(db, "2026-12-29");
  await page(db, ids.inventory); // closes November
  assert.equal((await count(db, ids, a, "11")).status, "ok");
  assert.equal((await entry(db, ids, a, "issue", "1", "2026-12-29")).status, "ok");
  return { a, b, c, old };
}
const archiveAll = async (db, n) => (await db.exec(archiveSql(n))).at(-1).rows[0];

test("archive-all: every active product archived, nothing deleted, history untouched, all can be restored", async () => {
  const { db, ids } = await setup();
  const p = await december(db, ids);
  const nov = await page(db, ids.admin, "2026-11-01");
  const before = await hashes(db);
  const logs = (await one(db, `select count(*)::int n from public.inv_product_log`)).n;
  assert.deepEqual((({ active, archived }) => ({ active, archived }))(await one(db, countsSql())), { active: 3, archived: 1 });

  // the wrong number: refused, nothing changed
  await assert.rejects(db.exec(archiveSql(2)), /expected 2 active products, found 3/);
  await db.exec("rollback");
  assert.equal((await one(db, countsSql())).active, 3);

  const after = await archiveAll(db, 3);
  assert.equal(after.active, 0);
  assert.equal(after.archived, 4);
  assert.deepEqual(await hashes(db), before, "ledger, counts and snapshots byte for byte the same");
  assert.equal((await one(db, `select count(*)::int n from public.inv_product_log`)).n, logs + 3);
  await assert.rejects(db.exec(archiveSql(3)), /expected 3 active products, found 0/); // a second run changes nothing
  await db.exec("rollback");

  // the page with nothing active: whole numbers everywhere, for both reading roles
  for (const who of [ids.inventory, ids.admin, ids.head_admin]) {
    const pg = await page(db, who);
    assert.deepEqual([pg.active_count, pg.pending_count, pg.low_count], [0, 0, 0]);
    assert.ok(pg.rows.every((r) => r[pg.fields.indexOf("is_active")] === false && r[pg.fields.indexOf("pending")] === false));
  }
  // November reads exactly as before
  const novAfter = await page(db, ids.admin, "2026-11-01");
  const strip = (x) => x.rows.map((r) => r.filter((_, i) => x.fields[i] !== "is_active"));
  assert.deepEqual(strip(novAfter), strip(nov));

  // reversible: restore gives the same balances back
  const r = await rpc(db, ids.inventory, "inv_restore_products", { p_product_ids: [p.a, p.b, p.c] });
  assert.equal(r.restored, 3);
  const back = bySerial(await page(db, ids.inventory));
  assert.equal(back["ZZ-801"].balance, "10");
  assert.equal(back["ZZ-801"].pending, false, "counted this month");
  assert.equal(back["ZZ 802"].balance, "4.5");
  assert.deepEqual(await hashes(db), before);
});

test("archive-all refuses without a fresh, matching backup", () => {
  const dir = mkdtempSync(join(tmpdir(), "nr-arch-"));
  const now = Date.parse("2026-12-29T10:00:00Z");
  const put = (name, taken, ref = "fakeproject", spoil = false) => {
    const text = JSON.stringify({ taken_at: taken, project_ref: ref, tables: { inv_products: { count: 4, rows: [] } } });
    writeFileSync(join(dir, `inventory-backup-${name}.json`), text);
    writeFileSync(join(dir, `inventory-backup-${name}.sha256`), createHash("sha256").update(spoil ? "x" : text).digest("hex"));
  };
  assert.match(checkBackup(join(dir, "none"), "fakeproject", now).why, /doesn't exist/);
  assert.match(checkBackup(dir, "fakeproject", now).why, /no backup/);
  put("1", "2026-12-29T08:59:00Z");
  assert.match(checkBackup(dir, "fakeproject", now).why, /older than one hour/);
  put("2", "2026-12-29T09:30:00Z", "fakeproject", true);
  assert.match(checkBackup(dir, "fakeproject", now).why, /checksum/);
  put("3", "2026-12-29T09:30:00Z", "other");
  assert.match(checkBackup(dir, "fakeproject", now).why, /another project/);
  put("4", "2026-12-29T09:30:00Z");
  assert.deepEqual(checkBackup(dir, "fakeproject", now), { ok: true, counts: { inv_products: 4 } });
});

test("1 January 2027 with ZERO active products: December closes, history kept, nothing pending", async () => {
  const { db, ids } = await setup();
  await december(db, ids);
  await archiveAll(db, 3);
  const kept = await hashes(db, ["inv_transactions", "inv_stock_counts", "inv_month_snapshots", "inv_closed_months"]);
  const dry = await dryRun(db, "2027-01-01");
  assert.deepEqual(dry.months_to_close.map((m) => [m.month, m.table, Number(m.snapshot_rows)]), [["2026-12-01", "inv_month_snapshots2", 4]]);
  assert.equal(Number(dry.pending_on_as_of), 0);

  // 31 December: still December, nothing closes
  await setToday(db, "2026-12-31");
  assert.equal((await page(db, ids.inventory)).current_month, "2026-12-01");
  assert.equal((await one(db, `select count(*)::int n from public.inv_closed_months2`)).n, 0);

  await setToday(db, "2027-01-01");
  const pg = await page(db, ids.inventory);
  assert.equal(pg.current_month, "2027-01-01");
  assert.deepEqual([pg.active_count, pg.pending_count, pg.low_count], [0, 0, 0]);
  assert.deepEqual(pg.months, ["2026-12-01", "2026-11-01"]);
  assert.equal((await one(db, `select count(*)::int n from public.inv_month_snapshots2 where month = '2026-12-01'`)).n, 4);
  // opening + adjustment + received − issued = closing, and December's closing is the balance it was archived with
  const s = await one(db, `select s.opening::float o, s.adjustment::float a, s.received::float r, s.issued::float i, s.closing::float c
                             from public.inv_month_snapshots2 s join public.inv_products p on p.id = s.product_id where p.serial_no = 'ZZ-801'`);
  assert.deepEqual(s, { o: 12, a: -1, r: 0, i: 1, c: 10 });
  // a second open (or a second person) closes nothing more
  assert.equal(await rpc(db, ids.admin, "inv_rollover2"), 0);
  assert.deepEqual(await hashes(db, Object.keys(kept)), kept, "November and every entry untouched");
});

test("1 January 2027 with NO product at all, then the first one added", async () => {
  const { db, ids } = await setup();
  await setToday(db, "2027-01-01");
  const pg = await page(db, ids.inventory);
  assert.deepEqual([pg.rows.length, pg.active_count, pg.pending_count, pg.months.length], [0, 0, 0, 0]);
  await add(db, ids, "ZZ-NEW-1", "3");
  const d = bySerial(await page(db, ids.inventory))["ZZ-NEW-1"];
  assert.deepEqual([d.balance, d.pending], ["3", false], "confirmed at creation");
});

test("1 January 2027 with new AND archived products: only the new ones are pending, opening = December's closing", async () => {
  const { db, ids } = await setup();
  const p = await december(db, ids);
  await archiveAll(db, 3);
  // fresh start: one added by hand, one imported, one archived product restored with a count
  const x = await add(db, ids, "ZZ-NEW-1", "20");
  assert.equal((await entry(db, ids, x, "issue", "2.5", "2026-12-29")).status, "ok");
  const imp = await apply2(db, ids.inventory, { counts: [{ id: p.b, key: "ZZ802", counted: "6" }], restore: [p.b],
    added: [{ serial: "ZZ-NEW-2", description: "Dummy new 2", specification: "", rate: "1.50", balance: "8" }], rows: 2 });
  assert.deepEqual([imp.status, imp.added, imp.counted, imp.restored], ["ok", 1, 1, 1], JSON.stringify(imp));
  const dec = bySerial(await page(db, ids.inventory));
  for (const s of ["ZZ-NEW-1", "ZZ-NEW-2", "ZZ 802"]) assert.equal(dec[s].pending, false, `${s} confirmed in December`);

  const dry = await dryRun(db, "2027-01-01");
  assert.equal(Number(dry.pending_on_as_of), 3);
  await setToday(db, "2027-01-01");
  const pg = await page(db, ids.inventory);
  assert.deepEqual([pg.active_count, pg.pending_count], [3, 3]);
  const jan = bySerial(pg);
  assert.deepEqual([jan["ZZ-NEW-1"].opening, jan["ZZ-NEW-2"].opening, jan["ZZ 802"].opening], ["17.5", "8", "6"]);
  for (const s of ["ZZ-801", "ZZ-803", "ZZ-804"]) assert.deepEqual([jan[s].is_active, jan[s].pending], [false, false], s);
  // January works: count, then issue; December stays closed
  const closed = await hashes(db, ["inv_month_snapshots2", "inv_closed_months2"]);
  assert.equal((await entry(db, ids, x, "issue", "1", "2027-01-01")).status, "pending");
  assert.equal((await count(db, ids, x, "17")).status, "ok");
  assert.equal((await entry(db, ids, x, "issue", "1", "2027-01-01")).balance_after, "16");
  assert.equal((await page(db, ids.inventory)).pending_count, 2);
  assert.deepEqual(await hashes(db, ["inv_month_snapshots2", "inv_closed_months2"]), closed);
  // nobody opened it for two months: January and February close in order
  await setToday(db, "2027-03-02");
  assert.deepEqual((await page(db, ids.admin)).months, ["2027-02-01", "2027-01-01", "2026-12-01", "2026-11-01"]);
});

test("the month turns at midnight in India, not in UTC", async () => {
  const db = await makeDb(REPO);
  const src = (await one(db, `select prosrc s from pg_proc where proname = 'inv_today'`)).s;
  assert.match(src, /Asia\/Kolkata/);
  const at = async (utc) => (await one(db, `select (timestamptz '${utc}' at time zone 'Asia/Kolkata')::date::text d`)).d;
  assert.equal(await at("2026-12-31T18:29:59Z"), "2026-12-31");
  assert.equal(await at("2026-12-31T18:30:00Z"), "2027-01-01");
});

test("a serial in the Archive never hits a unique-serial error (by hand and by import)", async () => {
  const { db, ids } = await setup();
  const p = await december(db, ids);
  await archiveAll(db, 3);
  const r = await rpc(db, ids.inventory, "inv_add_product_v2", { p_serial_no: "zz-801", p_description: "Dummy", p_specification: "",
    p_rate: null, p_opening_qty: "1", p_custom: "{}", p_min_stock: null });
  assert.deepEqual([r.status, r.archived], ["duplicate", true]);
  // the import: refused with the reason, nothing written
  const h = await hashes(db);
  const i = await apply2(db, ids.inventory, { added: [{ serial: "ZZ 801".replace(" ", "-"), description: "Dummy", specification: "", rate: null, balance: "1" }] });
  assert.equal(i.status, "stale");
  assert.match(i.message, /is in the Archive: Restore it or use a new serial/);
  assert.deepEqual(await hashes(db), h);
  // restored by the import with the file's balance: history continues, one product
  const ok = await apply2(db, ids.inventory, { counts: [{ id: p.a, key: "ZZ-801", counted: "33" }], restore: [p.a], rows: 1 });
  assert.deepEqual([ok.status, ok.restored, ok.adjusted], ["ok", 1, 1]);
  const row = bySerial(await page(db, ids.inventory))["ZZ-801"];
  assert.deepEqual([row.balance, row.pending, row.is_active], ["33", false, true]);
  assert.equal((await one(db, `select count(*)::int n from public.inv_products where upper(serial_no) = 'ZZ-801'`)).n, 1);
  // restoring one that is active now, or counting an archived one without restoring it: stale
  assert.equal((await apply2(db, ids.inventory, { restore: [p.a] })).status, "stale");
  assert.equal((await apply2(db, ids.inventory, { counts: [{ id: p.c, key: "ZZ-803", counted: "1" }] })).status, "stale");
});

test("inv_import_apply2 = inv_import_apply: the same import gives the same rows", async () => {
  const run = async (fn) => {
    const { db, ids } = await setup();
    const p = await december(db, ids);
    const args = { p_batch_key: "same-batch-1", p_counts: JSON.stringify([{ id: p.a, key: "ZZ-801", counted: "9.5" }, { id: p.b, key: "ZZ802", counted: "4.5" }]),
      p_new: JSON.stringify([{ serial: " ZZ-N1 ", description: "Dummy n1", specification: "", rate: "3.25", balance: "2" }, { serial: "ZZ-N2", description: "Dummy n2", specification: "s", rate: null, balance: "0" }]),
      p_fills: JSON.stringify([{ id: p.b, specification: "Filled", rate: "7.00" }, { id: p.a, specification: "never", rate: "9.00" }]),
      p_archive: [p.c], p_rows: 4, ...(fn === "inv_import_apply2" ? { p_restore: [] } : {}) };
    const r = await rpc(db, ids.inventory, fn, args);
    const again = await rpc(db, ids.inventory, fn, args);
    assert.equal(again.status, "duplicate");
    const q = async (sql) => (await db.query(sql)).rows;
    return { r: { ...r, restored: undefined }, 
      products: await q(`select serial_no, description, specification, rate, opening_qty, opening_month::text, is_active from public.inv_products order by 1`),
      counts: await q(`select p.serial_no, c.month::text, c.entry_date::text, c.counted, c.balance_before, c.adjustment, c.source, c.note, right(c.idempotency_key, 3) k from public.inv_stock_counts c join public.inv_products p on p.id = c.product_id where c.source = 'import' order by c.id`),
      log: await q(`select p.serial_no, l.action, l.before, l.after from public.inv_product_log l join public.inv_products p on p.id = l.product_id order by 1, l.id`),
      runs: await q(`select batch_key, rows_in_file, counted, adjusted, added, filled, archived from public.inv_import_runs`) };
  };
  const [a, b] = [await run("inv_import_apply"), await run("inv_import_apply2")];
  assert.equal(a.r.status, "ok", JSON.stringify(a.r));
  assert.deepEqual(b, a);
});

test("inv_import_apply2: bad values are refused, nothing written; only the inventory account", async () => {
  const { db, ids } = await setup();
  const p = await december(db, ids);
  const h = await hashes(db);
  const products = (await one(db, `select count(*)::int n from public.inv_products`)).n;
  const nw = (o) => ({ serial: "ZZ-N1", description: "d", specification: "", rate: null, balance: "1", ...o });
  for (const [args, status] of [
    [{ counts: [{ id: p.a, key: "ZZ-801", counted: "-1" }] }, "invalid"],
    [{ counts: [{ id: p.a, key: "ZZ-801", counted: "NaN" }] }, "invalid"],
    [{ counts: [{ id: p.a, key: "OTHER", counted: "1" }] }, "stale"],
    [{ counts: [{ id: p.a, key: "ZZ-801", counted: "1" }, { id: p.a, key: "ZZ-801", counted: "2" }] }, "invalid"],
    [{ counts: [{ id: "x'; --", key: "ZZ-801", counted: "1" }] }, "invalid"],
    [{ added: [nw({ balance: "1.2345" })] }, "invalid"],
    [{ added: [nw({ rate: "-2" })] }, "invalid"],
    [{ added: [nw({ description: " " })] }, "invalid"],
    [{ added: [nw({}), nw({ serial: "zz -n1" })] }, "invalid"],
    [{ archive: [p.a], counts: [{ id: p.a, key: "ZZ-801", counted: "1" }] }, "stale"],
    [{ key: "short" }, "invalid"],
  ]) assert.equal((await apply2(db, ids.inventory, args)).status, status, JSON.stringify(args));
  assert.deepEqual(await hashes(db), h);
  assert.equal((await one(db, `select count(*)::int n from public.inv_products`)).n, products);
  for (const role of ROLES.filter((r) => r !== "inventory")) await denied(apply2(db, ids[role], { added: [nw({})] }));
  await denied(asUser(db, null, (tx) => tx.query(`select public.inv_import_apply2('abcdefgh', '[]', '[]', '[]', '{}', '{}', 0)`), { role: "anon" }));
});

test("inv_import_apply2: 20,000 rows in one transaction, inside the database's 8 s limit; 20,001 refused", async () => {
  const { db, ids } = await setup();
  await setToday(db, "2026-12-29");
  const rows = Array.from({ length: 20000 }, (_, i) => ({ serial: `ZZ-L${i}`, description: `Dummy long list ${i}`, specification: "6 mm", rate: "12.50", balance: String(i % 90) }));
  let t = performance.now();
  const r = await apply2(db, ids.inventory, { added: rows, rows: rows.length });
  const addMs = performance.now() - t;
  assert.deepEqual([r.status, r.added], ["ok", 20000]);
  const got = (await db.query(`select id, serial_no from public.inv_products`)).rows;
  t = performance.now();
  const c = await apply2(db, ids.inventory, { counts: got.map((g) => ({ id: g.id, key: g.serial_no, counted: "5" })), rows: got.length });
  const countMs = performance.now() - t;
  assert.deepEqual([c.status, c.counted], ["ok", 20000]);
  assert.ok(addMs < 8000 && countMs < 8000, `add ${addMs | 0} ms, count ${countMs | 0} ms`);
  console.log(`# 20,000 new: ${addMs | 0} ms; 20,000 counted: ${countMs | 0} ms`);
  assert.equal((await apply2(db, ids.inventory, { added: [...rows, rows[0]] })).status, "invalid");
});

test("0034 changes no existing function, table, column, trigger or policy", async () => {
  const snap = async (db) => (await db.query(`
    select 'f ' || p.oid::regprocedure::text as k, md5(pg_get_functiondef(p.oid)) as h from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'public' and p.prokind = 'f' and p.proname <> 'inv_import_apply2'
    union all select 'c ' || table_name || '.' || column_name, data_type || is_nullable || coalesce(column_default, '') from information_schema.columns where table_schema = 'public'
    union all select 't ' || c.relname || '.' || tgname, md5(pg_get_triggerdef(g.oid)) from pg_trigger g join pg_class c on c.oid = g.tgrelid where not tgisinternal
    union all select 'p ' || tablename || '.' || policyname, coalesce(qual, '') || coalesce(with_check, '') from pg_policies order by 1`)).rows;
  const before = await makeDb(REPO, { upTo: "0033_inventory_import.sql" });
  const after = await makeDb(REPO);
  assert.deepEqual(await snap(after), await snap(before));
});

test("old months and past exports read the same after the archive (as-of.ts)", async () => {
  const { pageAsOf, reportAsOf, activeOn, dayAfter } = await import("../../lib/inventory/as-of.ts");
  const { buildExportModel } = await import("../../lib/inventory/export-model.ts");
  const { db, ids } = await setup();
  const p = await december(db, ids);
  await db.query(`update public.inv_products set archived_at = '2026-11-17T10:00:00Z' where id = $1`, [p.old]); // the fake clock doesn't reach now()
  await add(db, ids, "ZZ-DEC", "4"); // added in December: never in November's report
  const today = "2026-12-29";
  const report = (from, to) => rpc(db, ids.admin, "inv_range_report2", { p_from: from, p_to: to });
  const archivedRows = () => asUser(db, ids.admin, (tx) => tx.query(`select id, serial_no, description, specification, rate::text, custom, opening_month::text, archived_at::text from public.inv_products where not is_active`)).then((r) => r.rows);
  // exactly what data.ts does
  const range = async (from, to) => {
    const r = await report(from, to);
    const active = activeOn(await archivedRows(), to);
    if (!active.length) return r;
    const list = await rpc(db, ids.admin, "inv_archive_list");
    return reportAsOf(r, active, (await report(dayAfter(to), today)).products, new Map(list.rows.map((x) => [x[list.fields.indexOf("id")], x[list.fields.indexOf("balance")]])));
  };
  const ranges = [["2026-11-01", "2026-11-30"], ["2026-11-01", "2026-11-10"], ["2026-11-18", "2026-11-30"], [null, "2026-11-30"]];
  const model = (r) => { const m = buildExportModel(r, "x", new Date(0)); return { rows: m.rows.map((x) => ({ ...x, pending: false })), received: m.totals.received, issued: m.totals.issued, value: m.totals.value, counts: m.counts.active }; };
  const read = async () => {
    const pg = pageAsOf(await page(db, ids.admin, "2026-11-01"), await archivedRows());
    return { rows: pg.rows, reports: await Promise.all(ranges.map(async ([a, b]) => model(await range(a, b)))) };
  };
  const before = await read();
  await archiveAll(db, 4);
  assert.notDeepEqual((await page(db, ids.admin, "2026-11-01")).rows, before.rows, "without as-of the month would change");
  const after = await read();
  assert.deepEqual(after.rows, before.rows, "November, row by row");
  assert.deepEqual(after.reports, before.reports, "every range in a finished month: rows, totals, closing value");
  // the product archived in November stays archived there; the current month is not touched by this
  const pg = pageAsOf(await page(db, ids.admin, "2026-11-01"), await archivedRows());
  assert.equal(bySerial(pg)["ZZ-804"].is_active, false);
  const cur = await page(db, ids.admin);
  assert.equal(pageAsOf(cur, await archivedRows()), cur);
});

test("0034_verify.sql: every row says ok", async () => {
  const { db } = await setup();
  const sql = readFileSync(new URL("../../supabase/scripts/0034_verify.sql", import.meta.url), "utf8");
  const rows = (await db.query(sql)).rows;
  assert.equal(rows.length, 4);
  assert.deepEqual(rows.filter((r) => !r.ok), []);
});
