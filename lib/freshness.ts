/**
 * lib/freshness.ts — when a dashboard page reads its data again.
 *
 * One of these per tab. Everything that can make the screen old goes through
 * it (a live change, the tab shown again, the Android app resumed, the
 * connection back), so one event, or several at once, costs ONE refresh.
 *
 * No imports, no browser globals: node --test drives it with a fake clock.
 */
export interface FreshnessDeps {
  /** re-reads the route's data (router.refresh) */
  refresh: () => void;
  hidden: () => boolean;
  now?: () => number;
  random?: () => number;
  later?: (fn: () => void, ms: number) => unknown;
  cancel?: (id: unknown) => void;
}

/** a burst of changes (one stage advance = two events) becomes one refresh */
const SETTLE_MS = 400;
/** every viewer hears the same change: spread their refreshes out */
const SPREAD_MS = 600;
/** hidden longer than this: read again when shown */
export const AWAY_MS = 60_000;
/** "shown", "resumed" and "online" arrive together: the first one is enough */
const SAME_RETURN_MS = 3000;

export class Freshness {
  private timer: unknown = null;
  private dirty = false;
  private last = -Infinity;
  private d: Required<FreshnessDeps>;

  constructor(deps: FreshnessDeps) {
    this.d = {
      now: () => Date.now(),
      random: Math.random,
      later: (fn, ms) => setTimeout(fn, ms),
      cancel: (id) => clearTimeout(id as ReturnType<typeof setTimeout>),
      ...deps,
    };
  }

  private run = () => {
    this.drop();
    if (this.d.hidden()) {
      this.dirty = true; // shown() catches up
      return;
    }
    this.dirty = false;
    this.last = this.d.now();
    this.d.refresh();
  };

  /**
   * Something changed on the server, or changes may have been missed. Later
   * ones join the refresh that is already waiting (they never postpone it,
   * so a steady stream of changes can't starve the screen).
   */
  changed() {
    if (this.timer !== null) return;
    this.timer = this.d.later(this.run, SETTLE_MS + Math.floor(this.d.random() * SPREAD_MS));
  }

  /** The user is back: the app resumed, or the connection returned. */
  returned() {
    if (this.d.now() - this.last < SAME_RETURN_MS) return;
    this.run();
  }

  /** The tab is on screen again after `awayMs`. */
  shown(awayMs: number) {
    if (this.dirty) this.run();
    else if (awayMs > AWAY_MS) this.returned();
  }

  /** Forget a waiting refresh (its page was left; the next one is new). */
  drop() {
    if (this.timer !== null) this.d.cancel(this.timer);
    this.timer = null;
  }
}
