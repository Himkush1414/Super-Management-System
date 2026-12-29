import { gunzipSync } from "node:zlib";

/** A gzipped import (browser-io.ts packRows) back to its rows; null when it isn't one. Never unpacks past 16 MB. */
export function unpackRows(packed: unknown): unknown {
  try {
    if (!(packed instanceof Uint8Array) || packed.length > 2_000_000) return null;
    return JSON.parse(gunzipSync(packed, { maxOutputLength: 16 * 1024 * 1024 }).toString("utf8"));
  } catch {
    return null;
  }
}
