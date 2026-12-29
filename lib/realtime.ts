"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { createClient } from "@/lib/supabase/client";
import { Freshness } from "@/lib/freshness";

type Binding = {
  event?: "INSERT" | "UPDATE" | "DELETE" | "*";
  table: string;
  filter?: string;
  cb: (payload: unknown) => void;
};
type Status = "SUBSCRIBED" | "TIMED_OUT" | "CLOSED" | "CHANNEL_ERROR";
type Chan = { on: (...args: unknown[]) => Chan; subscribe: (cb?: (status: Status) => void) => unknown };

/**
 * Join a realtime channel AS THE SIGNED-IN USER.
 *
 * On a fresh page load the browser client reads its session from cookies
 * asynchronously; subscribing straight away joins the channel with the anon
 * key, so RLS (correctly) delivers nothing — the notification bell and the
 * production list then silently never updated after a hard reload, and the
 * anon join on `orders` made the Realtime server log "permission denied for
 * table orders". So: load the session, hand its token to Realtime, then join.
 *
 * `onResync` runs when the channel has joined again after it was lost (the
 * connection dropped, the laptop slept, the server restarted). Realtime
 * doesn't replay what changed meanwhile, so the caller re-reads instead.
 * Returns a cleanup function.
 */
let joins = 0;
function subscribeAsUser(channelName: string, bindings: Binding[], onResync?: () => void): () => void {
  const supabase = createClient();
  let channel: Chan | null = null;
  let cancelled = false;

  void supabase.auth.getSession().then(({ data: { session } }) => {
    if (cancelled || !session) return;
    // no argument: the client looks the token up itself, now and at every
    // rejoin, so it is never the one from an hour ago
    void supabase.realtime.setAuth();
    // supabase-js overloads for "postgres_changes" are awkward to satisfy
    // generically; the runtime contract is stable.
    // A new name every time: a page left and opened again at once would get the
    // channel that is still closing, and adding listeners to that one throws.
    let ch = supabase.channel(`${channelName}~${++joins}`) as unknown as Chan;
    for (const b of bindings) {
      ch = ch.on(
        "postgres_changes",
        { event: b.event ?? "*", schema: "public", table: b.table, filter: b.filter },
        b.cb,
      );
    }
    let joined = false;
    let lost = false;
    ch.subscribe((status) => {
      if (cancelled) return;
      if (status === "SUBSCRIBED") {
        if (joined && lost) onResync?.();
        joined = true;
        lost = false;
      } else {
        lost = true; // TIMED_OUT, CLOSED, CHANNEL_ERROR: the client rejoins by itself
      }
    });
    channel = ch;
  });

  return () => {
    cancelled = true;
    if (channel) supabase.removeChannel(channel as never);
  };
}

/**
 * Subscribe to Postgres changes on a table (optionally filtered) and run a
 * callback. Used for the live unread-notification count.
 */
export function useRealtime(
  channelName: string,
  opts: {
    table: string;
    filter?: string;
    event?: "INSERT" | "UPDATE" | "DELETE" | "*";
  },
  onChange: (payload: unknown) => void,
) {
  const cbRef = useRef(onChange);
  useEffect(() => {
    cbRef.current = onChange;
  });

  const { table, filter, event } = opts;

  useEffect(
    () =>
      subscribeAsUser(
        channelName,
        [{ event, table, filter, cb: (payload) => cbRef.current(payload) }],
        // what was sent while the connection was down is never replayed
        () => current?.changed(),
      ),
    [channelName, table, filter, event],
  );
}

export type LiveTable = { table: string; filter?: string };

// ── one refresher per tab (lib/freshness.ts) ─────────────────────────────

let current: Freshness | null = null;

/**
 * In the dashboard shell, once: reads the page again when the tab is shown
 * after a while, the Android app comes back ("nr-app-resume") or the
 * connection returns, and carries out the live changes below. The page is
 * re-read in place: scroll, open rows and typed text stay.
 */
export function useFreshness() {
  const router = useRouter();
  useEffect(() => {
    const f = new Freshness({ refresh: () => router.refresh(), hidden: () => document.hidden });
    current = f;
    let hiddenAt = document.hidden ? Date.now() : 0;
    const onVisible = () => {
      if (document.hidden) {
        hiddenAt = Date.now();
        return;
      }
      const away = hiddenAt ? Date.now() - hiddenAt : 0;
      hiddenAt = 0;
      f.shown(away);
    };
    const back = () => f.returned();
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("nr-app-resume", back);
    window.addEventListener("online", back);
    return () => {
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("nr-app-resume", back);
      window.removeEventListener("online", back);
      f.drop();
      if (current === f) current = null;
    };
  }, [router]);
}

/**
 * Refresh the current route's server data when any of `tables` changes, and
 * after the live connection was lost and came back. One channel for all
 * tables; bursts and hidden tabs are handled by lib/freshness.ts.
 */
export function useLiveRefresh(channelName: string, tables: LiveTable[]) {
  const key = JSON.stringify(tables);
  useEffect(() => {
    const changed = () => current?.changed();
    const unsubscribe = subscribeAsUser(
      channelName,
      (JSON.parse(key) as LiveTable[]).map((t) => ({ table: t.table, filter: t.filter, cb: changed })),
      changed,
    );
    return () => {
      current?.drop();
      unsubscribe();
    };
  }, [channelName, key]);
}

/**
 * For a page whose tables aren't live (Inventory): read again every `ms`
 * while it is on screen. A hidden tab asks for nothing.
 */
export function useKeepFresh(ms: number) {
  useEffect(() => {
    const id = setInterval(() => {
      if (!document.hidden && navigator.onLine) current?.changed();
    }, ms);
    return () => clearInterval(id);
  }, [ms]);
}

/**
 * Live unread-notification count. `initial` is the server's count and
 * `stamp` is new with every server render: a fresh count always wins, and
 * realtime INSERTs add to it in between.
 */
export function useUnreadCount(userId: string, initial: number, stamp: string) {
  const [count, setCount] = useState(initial);
  const [seen, setSeen] = useState(stamp);
  if (seen !== stamp) {
    setSeen(stamp);
    setCount(initial);
  }

  const bump = useCallback(() => setCount((c) => c + 1), []);
  useRealtime(
    `notif-${userId}`,
    { table: "notifications", filter: `user_id=eq.${userId}`, event: "INSERT" },
    bump,
  );

  return [count, setCount] as const;
}
