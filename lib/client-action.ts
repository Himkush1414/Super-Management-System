import { unstable_rethrow } from "next/navigation";

/**
 * Said when a server action got no answer (connection lost, server
 * unreachable, a new version just went live). The work may or may not have
 * been saved, so it never says "failed".
 */
export const NO_ANSWER =
  "No answer from the server. Check your connection, then reload the page to see whether it was saved before trying again.";

/**
 * Await a server action from the browser. Without this a lost connection
 * throws, the error screen replaces the page, and whatever was typed is gone.
 * Redirects (and Next's other internal signals) pass through.
 */
export async function answered<T extends object>(call: () => Promise<T>): Promise<T | { error: string }> {
  try {
    return await call();
  } catch (e) {
    unstable_rethrow(e);
    return { error: NO_ANSWER };
  }
}
