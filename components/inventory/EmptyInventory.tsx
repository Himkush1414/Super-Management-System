import Link from "next/link";
import { Archive, ChevronRight, FileUp, Plus } from "lucide-react";
import { cn } from "@/lib/utils";

const BIG =
  "nr-interactive nr-press group flex min-h-[5.5rem] w-full items-center gap-4 rounded-xl border px-4 py-4 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/60";

/** No active product: the two ways to start for the store, a plain note for everyone else. */
export function EmptyInventory({ canManage, archived, month, onAdd }: { canManage: boolean; archived: number; month: string; onAdd: () => void }) {
  return (
    <div className="mx-auto mt-6 max-w-2xl rounded-2xl border border-border bg-panel/60 px-5 py-8 sm:px-8 sm:py-10" data-inv-empty>
      <h2 className="text-center text-[1.125rem] font-semibold tracking-[-0.01em]">{canManage ? "Start your stock list" : "No products in the stock list"}</h2>
      <p className="mx-auto mt-1.5 max-w-md text-center text-[13.5px] leading-relaxed text-text-secondary">
        {canManage
          ? "Bring in a whole list from a file, or add products one at a time."
          : `The store hasn't added any products for ${month}. They show up here as soon as it does.`}
      </p>
      {canManage && (
        <div className="mt-6 grid gap-3 sm:grid-cols-2">
          <Link href="/dashboard/inventory-import" className={cn(BIG, "border-transparent bg-[var(--accent-solid)] text-white")} data-inv-empty-import>
            <span className="inline-flex size-11 shrink-0 items-center justify-center rounded-full bg-white/15">
              <FileUp size={20} aria-hidden />
            </span>
            <span className="min-w-0">
              <span className="block text-[15px] font-semibold">Import from document</span>
              <span className="block text-[12.5px] text-white/80">Excel, Word, PDF or CSV</span>
            </span>
          </Link>
          <button type="button" onClick={onAdd} aria-haspopup="dialog" className={cn(BIG, "border-border-strong bg-elevated hover:border-accent/50")} data-inv-empty-add>
            <span className="inline-flex size-11 shrink-0 items-center justify-center rounded-full bg-accent/15 text-accent">
              <Plus size={20} aria-hidden />
            </span>
            <span className="min-w-0">
              <span className="block text-[15px] font-semibold text-text">Add product</span>
              <span className="block text-[12.5px] text-text-secondary">One at a time, by hand</span>
            </span>
          </button>
        </div>
      )}
      {archived > 0 && (
        <Link
          href="/dashboard/inventory-archive"
          className="nr-interactive mt-4 flex min-h-11 items-center justify-center gap-2 text-[13px] text-text-secondary hover:text-text"
          data-inv-empty-archive
        >
          <Archive size={15} aria-hidden />
          <span className="tnum">
            {archived.toLocaleString("en-IN")} earlier product{archived === 1 ? " is" : "s are"} in the Archive{canManage ? ", ready to restore" : ""}
          </span>
          <ChevronRight size={14} aria-hidden />
        </Link>
      )}
    </div>
  );
}
