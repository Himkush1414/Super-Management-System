"use client";

import { memo, useDeferredValue, useMemo, useState, useSyncExternalStore } from "react";
import Link from "next/link";
import { Search, CalendarDays } from "lucide-react";
import type { OrderRow } from "@/lib/data/orders";
import { Table, THead, TR, TH, TD } from "@/components/ui/Table";
import { Input, Select } from "@/components/ui/Field";
import { StageBadge, OrderStatusBadge } from "@/components/shared/Badge";
import { StageTracker } from "@/components/dashboard/StageTracker";
import { STAGES, orderTitle, totalQuantity } from "@/lib/orders";
import { GST_RATE, formatINR, orderMoney } from "@/lib/money";
import { formatDate, formatDay } from "@/lib/utils";

const STAGE_FILTER_ALL = "all";

const names = (o: OrderRow) => o.assignees.map((a) => a.label).join(", ");

/**
 * The order's grand total incl. 18% GST, from its products (lib/money.ts) —
 * the same figure as the order page and PDFs. "—" when the viewer gets no
 * prices for it (order_feed nulls them).
 */
const grandTotal = (o: OrderRow) => formatINR(orderMoney(o).grandTotal);

/** Second line under the title: client, then the rating (one product) or the product count. */
const subline = (o: OrderRow) =>
  [o.client_name, o.items.length > 1 ? `${o.items.length} products` : o.items[0]?.transformer_rating]
    .filter(Boolean)
    .join(" · ");

/** Orders painted with the page; the rest follow at once in the background. */
const FIRST = 24;
/** Heights that hold the place of the rows still to come (so the page doesn't jump). */
const CARD_PX = 158;
const ROW_PX = 58;

/** What the search looks at, one lower-case text per order (a match never spans two fields). */
const searchText = (o: OrderRow) =>
  [...o.items.flatMap((i) => [i.product_name, i.transformer_rating]), o.client_name, o.puncher?.label, names(o), o.status]
    .filter(Boolean)
    .join("\n")
    .toLowerCase();

/** true from 768 px, false below, null while unknown (server): then CSS decides. */
function useWide(): boolean | null {
  return useSyncExternalStore(
    (l) => {
      const m = window.matchMedia("(min-width: 768px)");
      m.addEventListener("change", l);
      return () => m.removeEventListener("change", l);
    },
    () => window.matchMedia("(min-width: 768px)").matches as boolean | null,
    () => null,
  );
}

export function OrdersTable({
  orders,
  showPuncher,
  showAssignees = true,
  showPrice,
}: {
  orders: OrderRow[];
  showPuncher: boolean;
  showAssignees?: boolean;
  showPrice: boolean;
}) {
  const [query, setQuery] = useState("");
  const [stageFilter, setStageFilter] = useState(STAGE_FILTER_ALL);
  const wide = useWide();

  const texts = useMemo(() => new Map(orders.map((o) => [o.id, searchText(o)])), [orders]);
  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q && stageFilter === STAGE_FILTER_ALL) return orders;
    return orders.filter(
      (o) => (stageFilter === STAGE_FILTER_ALL || String(o.stage) === stageFilter) && (!q || texts.get(o.id)!.includes(q)),
    );
  }, [orders, texts, query, stageFilter]);
  // The list follows in the background: a keystroke or opening the page never waits for 200 rows.
  const first = useMemo(() => filtered.slice(0, FIRST), [filtered]);
  const shown = useDeferredValue(filtered, first);
  const waiting = shown === first ? filtered.length - first.length : 0;

  return (
    <div className="space-y-3">
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
        <div className="relative sm:max-w-xs sm:flex-1">
          <Search
            size={14}
            className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-text-tertiary"
          />
          <Input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search product, client, rating…"
            className="pl-8"
            aria-label="Search orders"
          />
        </div>
        <Select
          value={stageFilter}
          onChange={(e) => setStageFilter(e.target.value)}
          className="sm:w-auto sm:max-w-[240px]"
          aria-label="Filter by stage"
        >
          <option value={STAGE_FILTER_ALL}>All stages</option>
          {STAGES.map((s) => (
            <option key={s.n} value={String(s.n)}>
              Stage {s.n} — {s.name}
            </option>
          ))}
        </Select>
        <span className="text-[12px] text-text-tertiary sm:ml-auto tnum">
          {filtered.length} of {orders.length}
        </span>
      </div>

      {filtered.length === 0 && shown.length === 0 ? (
        <p className="rounded-xl border border-dashed border-border-strong px-6 py-10 text-center text-[13px] text-text-secondary">
          No orders match the current search/filter.
        </p>
      ) : (
        <>
          {/* phones: stacked cards */}
          {wide !== true && (
            <ul className="space-y-2 md:hidden">
              {shown.map((o) => (
                <OrderCard key={o.id} o={o} showPrice={showPrice} showAssignees={showAssignees} />
              ))}
              {waiting > 0 && <li aria-hidden style={{ height: waiting * CARD_PX }} />}
            </ul>
          )}

          {/* tablet / desktop: table */}
          {wide !== false && (
          <div className="hidden md:block">
            <Table>
              <THead>
                <TR>
                  <TH>Product</TH>
                  {showPuncher && <TH className="whitespace-nowrap">Punched by</TH>}
                  {showAssignees && <TH>Production</TH>}
                  <TH numeric>Qty</TH>
                  <TH>Stage</TH>
                  {showPrice && <TH numeric>Grand total (incl. {GST_RATE}% GST)</TH>}
                  <TH numeric>Delivery</TH>
                </TR>
              </THead>
              <tbody>
                {shown.map((o) => (
                  <OrderLine key={o.id} o={o} showPuncher={showPuncher} showAssignees={showAssignees} showPrice={showPrice} />
                ))}
                {waiting > 0 && (
                  <tr aria-hidden>
                    <td style={{ height: waiting * ROW_PX }} />
                  </tr>
                )}
              </tbody>
            </Table>
          </div>
          )}
        </>
      )}
    </div>
  );
}

type RowProps = { o: OrderRow; showPrice: boolean; showAssignees: boolean };

// memo: typing in the search re-renders only the rows that come or go
const OrderCard = memo(function OrderCard({ o, showPrice, showAssignees }: RowProps) {
  return (
    <li className="[contain-intrinsic-size:auto_9.5rem] [content-visibility:auto]">
      <Link
        href={`/dashboard/orders/${o.id}`}
        className="nr-interactive block rounded-xl border border-border bg-panel/60 p-4 active:bg-overlay/[0.03]"
      >
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <p className="truncate font-medium">{orderTitle(o)}</p>
            <p className="mt-0.5 truncate text-[12px] text-text-secondary">{subline(o)}</p>
          </div>
          {showPrice && (
            <span className="shrink-0 text-[13px] font-medium tnum">
              {grandTotal(o)}
            </span>
          )}
        </div>
        <div className="mt-3">
          <StageTracker stage={o.stage} compact />
        </div>
        <div className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-1.5 text-[12px] text-text-tertiary">
          <StageBadge stage={o.stage} />
          {o.status !== "active" && <OrderStatusBadge status={o.status} />}
          <span className="tnum">Qty {totalQuantity(o)}</span>
          {o.expected_delivery && (
            <span className="inline-flex items-center gap-1">
              <CalendarDays size={12} /> {formatDay(o.expected_delivery)}
            </span>
          )}
          {showAssignees && names(o) && <span>→ {names(o)}</span>}
        </div>
      </Link>
    </li>
  );
});

const OrderLine = memo(function OrderLine({ o, showPuncher, showAssignees, showPrice }: RowProps & { showPuncher: boolean }) {
  return (
    <TR className="group relative cursor-pointer">
      <TD className="min-w-[180px] xl:min-w-[220px]">
        <Link
          href={`/dashboard/orders/${o.id}`}
          className="font-medium text-text group-hover:text-accent after:absolute after:inset-0"
        >
          {orderTitle(o)}
        </Link>
        <span className="block text-[12px] text-text-tertiary">
          {subline(o)}
          {o.status !== "active" && (
            <span className="ml-1 text-status-warning">· waiting on phone</span>
          )}
        </span>
      </TD>
      {showPuncher && (
        <TD className="min-w-[130px] text-text-secondary">
          {o.puncher?.label ?? "—"}
        </TD>
      )}
      {showAssignees && (
        <TD className="min-w-[130px] max-w-[200px] text-text-secondary">
          {names(o) || "—"}
        </TD>
      )}
      <TD numeric>{totalQuantity(o)}</TD>
      <TD>
        <StageBadge stage={o.stage} />
      </TD>
      {showPrice && <TD numeric className="whitespace-nowrap font-medium">{grandTotal(o)}</TD>}
      <TD numeric className="whitespace-nowrap text-text-secondary">
        {formatDay(o.expected_delivery)}
        <span className="block text-[11px] text-text-tertiary">
          sent {formatDate(o.created_at)}
        </span>
      </TD>
    </TR>
  );
});
