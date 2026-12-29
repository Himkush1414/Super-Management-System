// Freshness (when a page reads its data again), full lists, lost answers, sign-out. No network, fake clock.
import "./helpers/alias.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
const { Freshness, AWAY_MS } = await import("../lib/freshness.ts");
const { allRows, PAGE_ROWS } = await import("../lib/data/all-rows.ts");
const { isUuid } = await import("../lib/ids.ts");
const { istDay } = await import("../lib/periods.ts");

function tab() {
  const t = { at: 1_000_000, hidden: false, refreshes: [], timers: new Map(), n: 0 };
  t.f = new Freshness({
    refresh: () => t.refreshes.push(t.at), hidden: () => t.hidden, now: () => t.at, random: () => 0.5,
    later: (fn, ms) => (t.timers.set(++t.n, { fn, due: t.at + ms }), t.n), cancel: (id) => t.timers.delete(id),
  });
  t.pass = (ms) => {
    const end = t.at + ms;
    for (;;) {
      const next = [...t.timers].filter(([, x]) => x.due <= end).sort((a, b) => a[1].due - b[1].due)[0];
      if (!next) break;
      t.timers.delete(next[0]);
      t.at = next[1].due;
      next[1].fn();
    }
    t.at = end;
  };
  return t;
}

test("a burst of live changes is one refresh, and a steady stream can't hold it back", () => {
  const t = tab();
  t.f.changed();
  t.f.changed();
  t.pass(1000);
  assert.equal(t.refreshes.length, 1);
  for (let i = 0; i < 40; i++) {
    t.f.changed();
    t.pass(100); // 4 s of changes, one every 0.1 s
  }
  assert.ok(t.refreshes.length >= 5 && t.refreshes.length <= 8, `${t.refreshes.length}`);
});

test("a hidden tab asks for nothing and catches up once when shown", () => {
  const t = tab();
  t.hidden = true;
  t.f.changed();
  t.pass(5000);
  t.f.changed();
  t.pass(5000);
  assert.equal(t.refreshes.length, 0);
  t.hidden = false;
  t.f.shown(10_000);
  assert.equal(t.refreshes.length, 1);
  t.f.shown(10_000);
  assert.equal(t.refreshes.length, 1, "nothing changed since");
});

test("the app back from the background: shown + resumed + online = one refresh", () => {
  const t = tab();
  t.f.shown(AWAY_MS + 1);
  t.f.returned();
  t.pass(200);
  t.f.returned();
  assert.equal(t.refreshes.length, 1);
  t.pass(10_000);
  t.f.shown(AWAY_MS - 1); // a quick look elsewhere costs nothing
  assert.equal(t.refreshes.length, 1);
  t.f.changed(); // the live connection joins again a little later: that refresh is needed
  t.pass(1000);
  assert.equal(t.refreshes.length, 2);
});

test("leaving the page drops its waiting refresh", () => {
  const t = tab();
  t.f.changed();
  t.f.drop();
  t.pass(5000);
  assert.equal(t.refreshes.length, 0);
});

test("allRows: more than the API's 1,000 rows, none twice, an error is an error", async () => {
  const all = Array.from({ length: 2300 }, (_, i) => ({ id: `r${i}` }));
  const calls = [];
  const r = await allRows(async (a, b) => (calls.push([a, b]), { data: all.slice(a, b + 1), error: null }));
  assert.equal(r.data.length, 2300);
  assert.deepEqual(calls, [[0, 999], [1000, 1999], [2000, 2999]]);
  // a row added between two pages pushes one row onto the next page
  let shift = 0;
  const s = await allRows(async (a) => ({ data: [{ id: "new" }, ...all].slice(a + 1 - shift++, a + 1 - shift + 1 + PAGE_ROWS), error: null }));
  assert.equal(new Set(s.data.map((x) => x.id)).size, s.data.length);
  const few = [];
  await allRows(async (a) => (few.push(a), { data: all.slice(0, 5), error: null }));
  assert.equal(few.length, 1, "a short list costs one request, as before");
  const bad = await allRows(async (a) => (a ? { data: null, error: { message: "x" } } : { data: all.slice(0, 1000), error: null }));
  assert.deepEqual(bad, { data: [], error: { message: "x" } }, "never half a list");
});

test("a mistyped order address is not an id", () => {
  assert.equal(isUuid("0f0e8a52-1111-4222-8333-444455556666"), true);
  for (const v of ["new", "123", "0f0e8a52-1111-4222-8333-44445555666", "", "0f0e8a52-1111-4222-8333-444455556666'"]) assert.equal(isUuid(v), false);
});

test("file names use the day in India: 1 January 00:30 IST is not 31 December", () => {
  const at = new Date("2026-12-31T19:00:00Z");
  assert.equal(istDay(at), "2027-01-01");
  assert.equal(at.toISOString().slice(0, 10), "2026-12-31");
  for (const f of ["app/dashboard/orders/csv/route.ts", "app/dashboard/data/export/route.tsx"]) {
    assert.ok(!/toISOString\(\)\.slice\(0, 10\)/.test(readFileSync(new URL(`../${f}`, import.meta.url), "utf8")), f);
  }
});

test("a server action without an answer becomes a message; a redirect still redirects", async () => {
  const { answered, NO_ANSWER } = await import("../lib/client-action.ts");
  const { redirect } = await import("next/navigation.js");
  assert.deepEqual(await answered(async () => ({ ok: "Saved." })), { ok: "Saved." });
  assert.deepEqual(await answered(async () => { throw new TypeError("Failed to fetch"); }), { error: NO_ANSWER });
  await assert.rejects(answered(async () => redirect("/login")), (e) => String(e.digest).startsWith("NEXT_REDIRECT"));
});

test("sign-out empties what the tab remembered of the stock", async () => {
  const { endAccountSession } = await import("../lib/account-session.ts");
  const st = await import("../components/inventory/stores.ts");
  st.rememberSaved("p1", { received: 1n, issued: 0n, balance: 1n, seq: 9 });
  st.rememberMin("p1", "5");
  let asked = 0;
  const real = globalThis.fetch;
  globalThis.fetch = async () => (asked++, new Response("{}", { headers: { "content-type": "application/json" } }));
  try {
    await st.loadHistory("p1");
    await st.loadHistory("p1");
    await st.loadPartyIndex();
    assert.equal(asked, 2, "kept while signed in");
    endAccountSession();
    assert.equal(st.savedNewerThan(0, 0).size, 0);
    assert.equal(st.savedMinimums().size, 0);
    assert.equal(st.takePageStale(), false);
    await st.loadHistory("p1");
    await st.loadPartyIndex();
    assert.equal(asked, 4, "read again for the next account");
  } finally {
    globalThis.fetch = real;
  }
});

test("every server action called from a component handles a lost answer", () => {
  const dir = new URL("../components/dashboard/", import.meta.url);
  const uses = /import \{[^}]*\b(punchOrder|advanceStage|setStage|deleteOrder|deleteStageEvent|resetAccount|saveSettings)\b[^}]*\} from "@\/lib\/actions/;
  const files = readdirSync(dir).filter((f) => f.endsWith(".tsx")).map((f) => [f, readFileSync(new URL(f, dir), "utf8")]).filter(([, s]) => uses.test(s));
  assert.ok(files.length >= 6);
  for (const [f, s] of files) assert.ok(s.includes("answered("), f);
});
