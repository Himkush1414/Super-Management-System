/**
 * Every row of a list. The API answers 1,000 rows at most and says nothing
 * about the rest, so a full page means "ask for the next one". `page` must
 * have a stable order. No imports: node --test loads it.
 */
export const PAGE_ROWS = 1000;

export async function allRows<T extends { id: string }>(
  page: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: unknown }>,
): Promise<{ data: T[]; error: unknown }> {
  const out = new Map<string, T>(); // a row added meanwhile shifts the pages: never listed twice
  for (let from = 0; ; from += PAGE_ROWS) {
    const { data, error } = await page(from, from + PAGE_ROWS - 1);
    if (error) return { data: [], error };
    for (const r of data ?? []) out.set(r.id, r);
    if ((data?.length ?? 0) < PAGE_ROWS) return { data: [...out.values()], error: null };
  }
}
