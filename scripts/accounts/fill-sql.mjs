#!/usr/bin/env node
// Fills the {{NAME}} placeholders of a private account SQL file (supabase/seed.sql,
// hosted-pins.sql, hosted-dispatchers.sql, hosted-bootstrap.sql: all gitignored)
// with the values of .env.local, and writes the SQL to standard output so it
// can be piped into psql. Usernames and PINs live in .env.local only.
//
//   node scripts/accounts/fill-sql.mjs supabase/seed.sql | psql "<local database>"
//
// It never writes a file, never prints to a terminal (the output holds PINs)
// and stops, naming the missing names only, when a value isn't in .env.local.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { loadEnv } from "../inventory/lib.mjs";

/** `text` with every {{NAME}} replaced by get(NAME); throws with the missing NAMES, never a value. */
export function fillSql(text, get) {
  const missing = new Set();
  const out = text.replace(/\{\{([A-Z][A-Z0-9_]*)\}\}/g, (_, name) => {
    const v = get(name);
    if (!v) missing.add(name);
    // the values sit inside SQL quotes: a quote or backslash must not end them
    else if (/['\\\r\n]/.test(v)) throw new Error(`${name} holds a character that can't go into SQL`);
    return v;
  });
  if (missing.size) throw new Error(`Missing in .env.local: ${[...missing].join(", ")}`);
  return out;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const file = process.argv[2];
  if (!file) {
    console.error("usage: fill-sql.mjs <file.sql> | psql …");
    process.exit(1);
  }
  if (process.stdout.isTTY) {
    console.error("The filled SQL holds PINs: pipe it into psql, it is never shown on screen.");
    process.exit(1);
  }
  try {
    process.stdout.write(fillSql(readFileSync(file, "utf8"), loadEnv().get));
  } catch (e) {
    console.error(e.message);
    process.exit(1);
  }
}
