"use client";

import { useSyncExternalStore } from "react";
import type { InvHistory } from "@/lib/inventory/types";
import { onAccountSessionEnd } from "@/lib/account-session";

/**
 * Two small client stores for the Inventory screens. Both live for the tab
 * (module scope), hold only what this signed-in browser itself read or
 * saved, and are cleared when the dashboard is left (sign-out).
 */

// ── history: one fetch per product, shared, invalidated after a save ─────

const history = new Map<string, { at: number; p: Promise<InvHistory> }>();
const HISTORY_TTL_MS = 60_000;

async function fetchHistory(id: string): Promise<InvHistory> {
  const res = await fetch(`/dashboard/inventory/history?id=${encodeURIComponent(id)}`, {
    cache: "no-store",
    credentials: "same-origin",
    headers: { accept: "application/json" },
  });
  // signed out meanwhile: the proxy answers with the login page (HTML)
  if (!res.ok || !(res.headers.get("content-type") ?? "").includes("json")) {
    throw new Error(res.status === 403 ? "Not permitted." : "The history didn't load. Please try again.");
  }
  return (await res.json()) as InvHistory;
}

/** The product's history: cached for a minute, one request in flight at most. */
export function loadHistory(id: string): Promise<InvHistory> {
  const hit = history.get(id);
  if (hit && Date.now() - hit.at < HISTORY_TTL_MS) return hit.p;
  const p = fetchHistory(id);
  history.set(id, { at: Date.now(), p });
  p.catch(() => history.delete(id)); // a failed read is retried next time
  return p;
}

/** Start loading as the finger touches the row: the panel then opens onto data. */
export function prefetchHistory(id: string) {
  void loadHistory(id).catch(() => {});
}

export function invalidateHistory(id: string) {
  history.delete(id);
}

// ── saved figures: shown until the server's data includes the entry ──────

/**
 * Figures the database just confirmed for a product. `seq` = the ledger id
 * of the entry that produced them, `cseq` = the stock count id (0031): the
 * two have their own sequences, and either or both can be set.
 */
export type Saved = { received: bigint; issued: bigint; balance: bigint; seq?: number; adjustment?: bigint; pending?: boolean; cseq?: number };
const saved = new Map<string, Saved>();
const listeners = new Set<() => void>();
let version = 0;

function emit() {
  version++;
  listeners.forEach((l) => l());
}

/**
 * Record figures the database just confirmed for a product, tagged with the
 * ledger id of the entry (and/or the stock count id) that produced them.
 * They're shown instead of the page data's figures until the page data
 * includes that entry (data.ledger_seq ≥ seq, data.count_seq ≥ cseq), so a
 * cached page opened again later never shows the stock from before the save.
 */
export function rememberSaved(productId: string, s: Saved) {
  const cur = saved.get(productId);
  // an older answer arriving late never wins
  if (cur && s.seq !== undefined && cur.seq !== undefined && cur.seq >= s.seq && (s.cseq === undefined || (cur.cseq ?? 0) >= s.cseq)) return;
  if (cur && s.seq === undefined && s.cseq !== undefined && cur.cseq !== undefined && cur.cseq >= s.cseq) return;
  saved.set(productId, { ...s, seq: s.seq ?? cur?.seq, cseq: s.cseq ?? cur?.cseq });
  emit();
}

const newer = (s: Saved, ledgerSeq: number, countSeq: number) => (s.seq ?? 0) > ledgerSeq || (s.cseq ?? 0) > countSeq;

/** The saved figures newer than the page data, by product. */
export function savedNewerThan(ledgerSeq: number, countSeq = Number.MAX_SAFE_INTEGER): Map<string, Saved> {
  const out = new Map<string, Saved>();
  for (const [id, s] of saved) {
    if (newer(s, ledgerSeq, countSeq)) out.set(id, s);
  }
  return out;
}

/** Forget figures the page data already includes (keeps the map small). */
export function pruneSaved(ledgerSeq: number, countSeq = Number.MAX_SAFE_INTEGER) {
  let changed = false;
  for (const [id, s] of saved) {
    if (!newer(s, ledgerSeq, countSeq)) {
      saved.delete(id);
      changed = true;
    }
  }
  if (changed) emit();
}

export function useSavedVersion(): number {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => version,
    () => 0,
  );
}

// ── minimums saved in Inventory settings (one row at a time) ─────────────

const savedMins = new Map<string, string | null>();
let pageStale = false;

/** A minimum the database just confirmed (decimal text, null = none). */
export function rememberMin(productId: string, min: string | null) {
  savedMins.set(productId, min);
  pageStale = true;
  emit();
}

/** Minimums saved this session that the page data may not show yet. */
export function savedMinimums(): Map<string, string | null> {
  return savedMins;
}

/** Forget those the page data already shows. */
export function pruneMins(current: Map<string, string | null>) {
  let changed = false;
  for (const [id, m] of savedMins) {
    const c = current.get(id);
    if (c !== undefined && (c ?? null) === (m ?? null)) {
      savedMins.delete(id);
      changed = true;
    }
  }
  if (changed) emit();
}

/** True once per change: the Inventory page should read its data again (in the background). */
export function takePageStale(): boolean {
  const s = pageStale;
  pageStale = false;
  return s;
}

// ── Party search's data: loaded once per tab, after the page is on screen ─

type PartyIndex = { fields: string[]; rows: unknown[][] };
let partyIndex: { at: number; p: Promise<PartyIndex> } | null = null;

export function loadPartyIndex(): Promise<PartyIndex> {
  if (partyIndex && Date.now() - partyIndex.at < 120_000) return partyIndex.p;
  const p = fetch("/dashboard/inventory/parties", { cache: "no-store", credentials: "same-origin", headers: { accept: "application/json" } }).then(
    async (res) => {
      if (!res.ok || !(res.headers.get("content-type") ?? "").includes("json")) throw new Error("The party list didn't load.");
      return (await res.json()) as PartyIndex;
    },
  );
  partyIndex = { at: Date.now(), p };
  p.catch(() => {
    partyIndex = null;
  });
  return p;
}

/** A receipt with a party was saved: read the party list again next time. */
export function invalidatePartyIndex() {
  partyIndex = null;
}

onAccountSessionEnd(() => {
  history.clear();
  saved.clear();
  savedMins.clear();
  pageStale = false;
  partyIndex = null;
  emit();
});
