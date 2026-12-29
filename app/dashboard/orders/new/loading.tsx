import { StillLoading } from "@/components/shared/StillLoading";

/** Punch Order while the production team is read: the form's own shape, shown at once. */
export default function PunchOrderLoading() {
  return (
    <>
      <StillLoading />
      <div aria-busy="true" aria-label="Loading" className="animate-pulse">
        <div className="mb-6 space-y-2">
          <div className="h-6 w-36 rounded-md bg-elevated" />
          <div className="h-3.5 w-72 max-w-full rounded bg-panel-2" />
        </div>
        <div className="max-w-3xl space-y-5 rounded-xl border border-border bg-panel/60 p-5">
          {[36, 64, 36].map((h, i) => (
            <div key={i} className="space-y-2">
              <div className="h-3 w-24 rounded bg-panel-2" />
              <div className="rounded-lg bg-elevated" style={{ height: h }} />
            </div>
          ))}
          <div className="h-56 rounded-xl border border-border bg-bg-subtle/40" />
        </div>
      </div>
    </>
  );
}
