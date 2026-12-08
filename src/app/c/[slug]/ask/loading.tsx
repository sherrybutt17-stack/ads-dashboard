/**
 * Loading UI for "Ask about [client]": the sidebar as chrome, then the page's
 * own shape — a title, the question box and the meter beside it — rather than
 * the dashboard's KPI grid it would otherwise inherit.
 */
export default function Loading() {
  return (
    <div className="flex min-h-full flex-1 flex-col lg:flex-row" aria-busy="true" aria-live="polite">
      <span className="sr-only">Loading…</span>

      <div className="sidenav flex shrink-0 flex-col gap-1 px-3 py-3 lg:sticky lg:top-0 lg:h-screen lg:w-[244px] lg:px-3.5 lg:py-5">
        <div className="mb-2 flex items-center gap-2.5 px-1 py-1">
          <div className="h-9 w-9 shrink-0 rounded-[var(--radius)]" style={{ background: "var(--surface-2)" }} />
          <div className="h-4 w-28 rounded-full" style={{ background: "var(--surface-2)" }} />
        </div>
        <div className="flex flex-row gap-1 lg:flex-col">
          {Array.from({ length: 6 }).map((_, i) => (
            <div
              key={i}
              className="h-10 w-[104px] shrink-0 rounded-[var(--radius-sm)] lg:w-full"
              style={{ background: "var(--surface-2)" }}
            />
          ))}
        </div>
      </div>

      <div className="app-frame flex min-w-0 flex-1 flex-col">
        <main className="mx-auto w-full max-w-[1100px] px-4 py-6 sm:px-6 lg:px-8 lg:py-8">
          <div className="mb-6 flex flex-col gap-2">
            <div className="skeleton h-8 w-72 rounded-[var(--radius-sm)]" />
            <div className="skeleton h-3.5 w-96 max-w-full rounded-full" />
          </div>
          <div className="grid grid-cols-1 gap-5 lg:grid-cols-[minmax(0,1fr)_300px]">
            <div className="flex flex-col gap-4">
              <div className="skeleton h-[150px] w-full rounded-[var(--radius-lg)]" />
              <div className="skeleton h-[120px] w-full rounded-[var(--radius-lg)]" />
            </div>
            <div className="skeleton h-[260px] w-full rounded-[var(--radius-lg)]" />
          </div>
        </main>
      </div>
    </div>
  );
}
