// node --test: the import page's worker job (progress, comparing again, errors),
// its client (cancel, timeout, late answers), archived serials, and the rows'
// way to the server. Fake data only.
import "./helpers/alias.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { inflateRawSync, gzipSync } from "node:zlib";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
const { importJob } = await import("../lib/inventory/import-job.ts");
const { LIMITS, SheetError, pdfTextItems } = await import("../lib/inventory/sheet-read.ts");
const { DocumentReader, isCancelled, packRows, progressView } = await import("../components/inventory/import/browser-io.ts");
const { cleanImport, fitsInParts, importParts, isLongImport, IMPORT_PART } = await import("../lib/inventory/import-rows.ts");
const { unpackRows } = await import("../lib/inventory/unpack.ts");
const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");

const HERE = dirname(fileURLToPath(import.meta.url));
const asFile = (data) => {
  const b = new Uint8Array(data);
  return { size: b.length, arrayBuffer: async () => b.slice().buffer };
};
const fx = (n) => asFile(readFileSync(join(HERE, "fixtures/import", n)));
const io = { inflate: async (d, max) => new Uint8Array(inflateRawSync(d, { maxOutputLength: Math.max(1, max) })), pdfItems: (b, c) => pdfTextItems(pdfjs, b, c, true) };
const csv = (n, balance = (i) => i % 50) => new TextEncoder().encode(["Serial No,Material Description,Balance", ...Array.from({ length: n }, (_, i) => `ZZ-${i},Fake item ${i},${balance(i)}`)].join("\n"));
const P = (id, serial, over = {}) => ({ id, serial_no: serial, description: `Dummy ${serial}`, specification: "", ratePaise: null, balance: BigInt(4000), pending: false, is_active: true, ...over });
const run = async (file, products = []) => {
  const out = [];
  // both workers' jobs, joined the way the page joins them (a copy crosses, like postMessage)
  const from = { onmessage: null };
  const job = importJob(io, (m) => out.push(m));
  await job({ type: "compare", products, from });
  await importJob(io, (m) => out.push(m))({ type: "open", file, to: { postMessage: (m) => from.onmessage({ data: structuredClone(m) }) } });
  return { out, job, last: out.at(-1), steps: [...new Set(out.filter((m) => m.type === "progress").map((m) => m.step))] };
};

test("worker job: every kind of file, with its steps, and nothing about the file in the answer", async () => {
  for (const [name, steps] of [
    ["fake-list.csv", ["open", "rows", "compare"]], ["fake-list.xlsx", ["open", "unpack", "rows", "compare"]],
    ["fake-list.docx", ["open", "unpack", "rows", "compare"]], ["fake-list.pdf", ["open", "pages", "rows", "compare"]],
  ]) {
    const r = await run(fx(name));
    assert.equal(r.last.type, "read", name);
    assert.deepEqual(r.steps, steps, name);
    assert.ok(r.last.result.plan.rows > 0, name);
    assert.ok(!JSON.stringify(r.last, (_, v) => (typeof v === "bigint" ? String(v) : v)).includes("fake-list"), "no file name");
  }
});

test("worker job: columns chosen again without the file; refusals keep their reason", async () => {
  const r = await run(asFile(csv(3)), [P("p0", "ZZ-0")]);
  const d = r.last.info.detected;
  assert.equal(r.last.result.plan.matched.length, 1);
  await r.job({ type: "map", id: 7, mapping: { ...d.mapping, balance: null } });
  assert.deepEqual([r.out.at(-1).type, r.out.at(-1).id, r.out.at(-1).result.plan.problems.length], ["mapped", 7, 3]);
  for (const [name, code] of [["fake-scanned.pdf", "scanned"], ["fake-photo.jpg", "image"], ["fake-macro.xlsm", "macro"], ["fake-old.xls", "old_office"]]) {
    assert.deepEqual([(await run(fx(name))).last.type, (await run(fx(name))).last.code], ["error", code]);
  }
  assert.equal((await run(asFile([]))).last.code, "empty");
  assert.equal((await run({ size: LIMITS.maxBytes + 1, arrayBuffer: () => assert.fail("never opened") })).last.code, "too_big");
});

test("20,000 rows are read and compared; 25 MB is the limit", async () => {
  assert.deepEqual([LIMITS.maxBytes, LIMITS.maxRows], [25 * 1024 * 1024, 20_000]);
  const r = await run(asFile(csv(20_000)), [P("p5", "ZZ-5"), P("p6", "zz-6", { is_active: false })]);
  const { plan } = r.last.result;
  assert.deepEqual([plan.rows, plan.matched.length, plan.archived.length, plan.added.length, plan.problems.length], [20_000, 1, 1, 19_998, 0]);
  assert.equal((await run(asFile(csv(20_100)))).last.code, "too_many_rows");
});

test("a spreadsheet claiming a row number in the billions is refused at once", async () => {
  const { xlsxRows } = await import("../lib/inventory/sheet-read.ts");
  assert.throws(() => xlsxRows('<worksheet><sheetData><row r="999999999"><c r="A1"><v>1</v></c></row></sheetData></worksheet>', []), (e) => e.code === "too_many_rows");
});

test("a serial in the Archive: listed apart with the file's balance, never new, never a problem", async () => {
  const { last } = await run(asFile(new TextEncoder().encode("Serial No,Material Description,Balance\nzz 9,Again,12.5\nZZ-NEW,New one,3")), [P("a", "ZZ9", { is_active: false })]);
  const { plan } = last.result;
  assert.deepEqual(plan.archived.map((m) => [m.product.id, m.file]), [["a", BigInt(12500)]]);
  assert.deepEqual([plan.added.length, plan.problems.length, plan.notInFile.length], [1, 0, 0]);
});

/** A stand-in for the browser's Worker. */
function fakeWorkers(answer) {
  const made = [];
  return {
    made,
    make: () => {
      const w = { terminated: false, onmessage: null, onerror: null, terminate: () => (w.terminated = true), postMessage: (m) => (w.asked ??= m.type) && answer?.(m, (d) => w.onmessage?.({ data: d }), w) };
      made.push(w);
      return w;
    },
  };
}
const file = (size = 10) => ({ size });
const cancelled = (p) => assert.rejects(p, (e) => isCancelled(e));

test("cancel: the worker is ended at once, the read stops as cancelled, late answers are ignored", async () => {
  let late;
  const f = fakeWorkers((_, reply) => (late = reply));
  const seen = [];
  const reader = new DocumentReader(f.make);
  const p = reader.read(file(), [], (x) => seen.push(x));
  late({ type: "progress", step: "rows", part: 0.5 });
  reader.close();
  await cancelled(p);
  assert.ok(f.made.length === 2 && f.made.every((w) => w.terminated), "both workers ended");
  late({ type: "progress", step: "rows", part: 0.9 });
  late({ type: "read", info: {}, result: {} });
  assert.equal(seen.length, 1, "nothing after Cancel");
  // and another file can be read straight away, in a new worker
  const q = reader.read(file(), [], () => {});
  late({ type: "read", info: { kind: "csv" }, result: { plan: null } });
  assert.equal((await q).info.kind, "csv");
  // the opener (it held the file) is ended the moment the preview exists; the comparer stays for other columns
  assert.deepEqual(f.made.slice(2).map((w) => [w.asked, w.terminated]), [["compare", false], ["open", true]]);
  reader.close();
  reader.close(); // twice is fine
});

test("a stuck or crashed worker is ended with a clear reason; too large or empty never starts one", async () => {
  const f = fakeWorkers();
  await assert.rejects(new DocumentReader(f.make, 20).read(file(), [], () => {}), (e) => e.code === "timeout");
  assert.equal(f.made[0].terminated, true);
  const g = fakeWorkers((_, __, w) => queueMicrotask(() => w.onerror({ preventDefault() {} })));
  await assert.rejects(new DocumentReader(g.make).read(file(), [], () => {}), (e) => e instanceof SheetError && /stopped/.test(e.message));
  const h = fakeWorkers();
  await assert.rejects(new DocumentReader(h.make).read(file(LIMITS.maxBytes + 1), [], () => {}), (e) => e.code === "too_big");
  await assert.rejects(new DocumentReader(h.make).read(file(0), [], () => {}), (e) => e.code === "empty");
  assert.equal(h.made.length, 0);
});

test("choosing columns twice quickly: only the last choice's answer is used", async () => {
  const asked = [];
  const f = fakeWorkers((m, reply) => asked.push([m, reply]));
  const reader = new DocumentReader(f.make);
  const read = reader.read(file(), [], () => {});
  asked.find(([m]) => m.type === "compare")[1]({ type: "read", info: {}, result: {} });
  await read;
  asked.length = 1;
  const first = reader.map({ serial: 0 });
  const second = reader.map({ serial: 1 });
  await cancelled(first);
  asked[1][1]({ type: "mapped", id: asked[1][0].id, result: { plan: "old" } });
  asked[2][1]({ type: "mapped", id: asked[2][0].id, result: { plan: "new" } });
  assert.equal((await second).plan, "new");
});

test("progress only moves forward, 0 to 100", () => {
  let p = 0;
  for (const x of [["open", 0], ["unpack", 1], ["rows", 0], ["rows", 0.5], ["rows", 0.2], ["compare", 0], ["compare", 1]]) {
    const v = progressView({ step: x[0], part: x[1] }, p);
    assert.ok(v.percent >= p && v.percent <= 100 && v.text);
    p = v.percent;
  }
  assert.equal(p, 100);
});

test("the file is never stored, logged or sent: no such call in the reading code", () => {
  const dir = join(HERE, "..");
  const files = ["lib/inventory/sheet-read.ts", "lib/inventory/sheet-map.ts", "lib/inventory/import-job.ts",
    ...readdirSync(join(dir, "components/inventory/import")).map((f) => `components/inventory/import/${f}`)];
  for (const f of files) {
    const code = readFileSync(join(dir, f), "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
    assert.doesNotMatch(code, /localStorage|sessionStorage|indexedDB|\bcaches\b|console\.|fetch\(|XMLHttpRequest|sendBeacon|createObjectURL|showSaveFilePicker|\.storage\b/, f);
    assert.doesNotMatch(code, /file\.name|webkitRelativePath/, f);
  }
});

// ── the rows' way to the server ─────────────────────────────────────────

const id = (i) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`;
const rows = (o = {}) => ({ batchKey: "batch-key-1", rows: 1, counts: [], added: [], fills: [], archive: [], restore: [], ...o });

test("a long import is gzipped and comes back the same; rubbish and gzip bombs are refused", async () => {
  assert.equal(await packRows("{}"), null, "small ones go as they are");
  const x = rows({ added: Array.from({ length: 20_000 }, (_, i) => ({ serial: `ZZ-${i}`, description: `Fake item with a longer name ${i * 7919}`, specification: "10 mm x 2", rate: "12.5", balance: String(i) })) });
  const packed = await packRows(JSON.stringify(x));
  assert.ok(packed.length < 1_900_000, `${packed.length} bytes`);
  assert.deepEqual(unpackRows(packed), x);
  assert.equal(cleanImport(unpackRows(packed)).ok, true);
  assert.equal(unpackRows(gzipSync(Buffer.alloc(50 * 1024 * 1024, 32))), null);
  for (const bad of [null, "x", new Uint8Array([1, 2, 3]), new Uint8Array(2_000_001)]) assert.equal(unpackRows(bad), null);
});

test("rows are checked: shapes, numbers, ids, sizes", () => {
  const ok = cleanImport(rows({ counts: [{ id: id(1), key: "ZZ1", counted: "1,250.50" }], added: [{ serial: " ZZ  2 ", description: "d", specification: null, rate: "3.50", balance: "0" }], restore: [id(1)] }));
  assert.equal(ok.rows.counts[0].counted, "1250.5");
  assert.deepEqual(ok.rows.added[0], { serial: "ZZ 2", description: "d", specification: "", rate: "3.50", balance: "0" });
  for (const bad of [null, {}, rows({ batchKey: "x" }), rows({ batchKey: "a'; --bbbbbb" }), rows({ counts: [{ id: "1", key: "k", counted: "1" }] }), rows({ counts: [{ id: id(1), key: "k", counted: "-1" }] }),
    rows({ added: [{ serial: "", description: "d", balance: "1" }] }), rows({ archive: ["x"] }), rows({ restore: [null] }), rows({ counts: [null] }),
    rows({ added: new Array(20_001).fill({ serial: "a", description: "b", balance: "1" }) })]) {
    assert.equal(cleanImport(bad).ok, false);
  }
});

test("cut into parts: each row once, own key each, the same keys every time", () => {
  const x = rows({ counts: Array.from({ length: 6000 }, (_, i) => ({ id: id(i) })), added: Array.from({ length: 5500 }, (_, i) => ({ serial: `ZZ-${i}` })), fills: Array.from({ length: 20 }, (_, i) => ({ id: id(i) })), restore: [id(1)] });
  assert.equal(isLongImport(x), true);
  assert.equal(isLongImport(rows({ counts: x.counts.slice(0, IMPORT_PART) })), false);
  const parts = importParts(x);
  assert.equal(parts.length, 12);
  assert.equal(fitsInParts(x), false, "too long without 0034: refused, not cut off half way");
  assert.equal(fitsInParts(rows({ added: x.added.slice(0, 3000), counts: x.counts.slice(0, 5000) })), true);
  assert.ok(parts.every((p) => p.counts.length + p.added.length <= IMPORT_PART && p.restore.length === 0));
  assert.deepEqual(parts.flatMap((p) => p.counts), x.counts);
  assert.deepEqual(parts.flatMap((p) => p.added), x.added);
  assert.deepEqual(parts.flatMap((p) => p.fills), x.fills);
  assert.deepEqual(parts.map((p) => p.batchKey), Array.from({ length: 12 }, (_, i) => `batch-key-1:p${i + 1}`));
  assert.deepEqual(importParts(x), parts);
  assert.equal(importParts(rows({ restore: [id(1)] })).length, 1);
});
