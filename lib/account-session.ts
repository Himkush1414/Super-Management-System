/**
 * What the browser tab remembers for the signed-in account (module-level
 * caches) is forgotten when the dashboard is left: the next account to sign
 * in on the same tab starts empty. No imports: node --test loads it.
 */
const enders = new Set<() => void>();

/** `clear` runs when the account's session on this tab ends. */
export function onAccountSessionEnd(clear: () => void) {
  enders.add(clear);
}

export function endAccountSession() {
  for (const clear of enders) clear();
}
