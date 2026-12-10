"use client";

import { STAGE_LABELS, type CanonicalStage } from "@/lib/stages";
import {
  formatPercent,
  formatNumber,
  type FunnelStep,
} from "@/lib/metrics/compute";

/**
 * The pipeline funnel with drop-off annotated between stages.
 *
 * This is the view the source spreadsheet could not produce at all: it reported
 * stage totals in separate columns but never showed where people were being
 * lost. 391 leads → 13 appointments → 3 won was in the data; that the 3.3%
 * booking rate was the bottleneck was not visible anywhere.
 *
 * Bars use an ORDINAL blue ramp (one hue, stepped) rather than categorical
 * hues, because the stages are an ordered sequence, not unrelated identities.
 * Steps start at 250 on light to clear the 2:1 contrast floor.
 *
 * Every bar carries a direct label, which also satisfies the relief rule for
 * the lower-contrast steps.
 */

const RAMP = [
  "var(--seq-600)",
  "var(--seq-550)",
  "var(--seq-500)",
  "var(--seq-450)",
  "var(--seq-400)",
];

export function Funnel({
  steps,
  exits,
  title = "Pipeline funnel",
  className,
  noCrm = false,
}: {
  steps: FunnelStep[];
  exits?: { no_show: number; lost: number };
  /** The card's heading — a board widget may carry its own title. */
  title?: string;
  /** Extra classes on the card — a board cell passes `h-full` to fill its slot. */
  className?: string;
  /**
   * No CRM is connected, so there is no pipeline to count — a different answer
   * from an empty one, and its zeros would claim otherwise.
   */
  noCrm?: boolean;
}) {
  /*
   * 🔴 Scaled to the LARGEST stage, not the first one.
   *
   * A funnel normally narrows, so the first stage is the widest and dividing
   * by it gives every bar a width between 0 and 100%. This book breaks that
   * assumption: leads arrive already booked, so New Lead was 2 while
   * Appointment Booked was 21 — a width of 1050%, and three bars ran straight
   * out through the side of the card.
   *
   * Using the maximum keeps every bar inside its container whatever shape the
   * data turns out to be, and the bars stay comparable to each other because
   * they are still all measured against one number.
   */
  const scale = steps.reduce((m, s) => Math.max(m, s.count), 0);

  return (
    <div className={`card p-5${className ? ` ${className}` : ""}`}>
      <div className="mb-1 flex items-baseline justify-between gap-3">
        <h2
          className="text-sm font-semibold"
          style={{ color: "var(--section-ink, var(--text-primary))" }}
        >
          {title}
        </h2>
        <span className="text-xs" style={{ color: "var(--text-muted)" }}>
          Entered each stage in this period
        </span>
      </div>

      {scale === 0 ? (
        <EmptyFunnel noCrm={noCrm} />
      ) : (
        <div className="mt-4 flex flex-col">
          {steps.map((step, i) => {
            const pctOfTop = scale > 0 ? step.count / scale : 0;
            const untracked = step.tracked === false;
            const next = steps[i + 1];
            return (
              <div key={step.stage}>
                <div
                  className="grid items-center gap-3 py-1.5"
                  style={{
                    gridTemplateColumns: "minmax(96px, 150px) 1fr auto",
                  }}
                >
                  <div
                    className="truncate text-xs sm:text-[13px]"
                    style={{ color: "var(--text-secondary)" }}
                  >
                    {STAGE_LABELS[step.stage as CanonicalStage]}
                  </div>

                  <div className="min-w-0">
                    <div
                      className="h-8 rounded-r-[4px] transition-[width] duration-500"
                      style={{
                        width: `${Math.max(pctOfTop * 100, step.count > 0 ? 2 : 0)}%`,
                        // Top-lit sheen over the ordinal step — dimension, not a
                        // new hue. The ramp identity is preserved; the gradient
                        // only lightens the upper edge.
                        background: `linear-gradient(180deg, color-mix(in srgb, ${
                          RAMP[Math.min(i, RAMP.length - 1)]
                        } 82%, #ffffff) 0%, ${RAMP[Math.min(i, RAMP.length - 1)]} 100%)`,
                        boxShadow: "inset 0 1px 0 rgba(255,255,255,0.16)",
                      }}
                    />
                  </div>

                  {/* Value in its own column — never spills past the card. */}
                  {untracked ? (
                    <span
                      className="shrink-0 pl-1 text-right text-xs whitespace-nowrap"
                      style={{ color: "var(--text-muted)" }}
                      title="No GoHighLevel stage is mapped to this one, so nobody in it is counted. Map it under Map pipeline stages."
                    >
                      not tracked
                    </span>
                  ) : (
                    <span
                      className="tnum shrink-0 pl-1 text-right text-[13px] font-semibold whitespace-nowrap"
                      style={{ color: "var(--text-primary)" }}
                    >
                      {formatNumber(step.count)}
                    </span>
                  )}
                </div>

                {/* Drop-off between this stage and the next — unknown where either isn't tracked. */}
                {next && !untracked && next.tracked !== false && (
                  <div
                    className="grid gap-3"
                    style={{ gridTemplateColumns: "minmax(96px, 150px) 1fr" }}
                  >
                    <div />
                    <div
                      className="flex items-center gap-2 border-l pl-3 text-[11px]"
                      style={{
                        borderColor: "var(--border)",
                        color: "var(--text-muted)",
                        minHeight: 22,
                      }}
                    >
                      {/*
                        A rate above 100% is not a continuation — it means the
                        later stage was entered by leads that never passed
                        through the earlier one, which is what an ads-to-calendar
                        funnel does. Printing "300.0% continue" states something
                        that cannot be true; naming the extra arrivals says what
                        actually happened.
                      */}
                      {/*
                        Also when the earlier stage is ZERO: the rate is then
                        undefined and printed "– continue", which says nothing
                        about the leads that did arrive. With no new leads in
                        the window but appointments booked — a slow pipeline
                        paying off — every one of them "entered here directly".
                      */}
                      {/*
                        Fewer here than in a later stage: some went straight
                        past it — a calendar booking never enters Contacted —
                        so the fall from the stage before is not people lost.
                      */}
                      {steps[i + 1].skippedPast ? (
                        <span>some went straight to a later stage</span>
                      ) : (steps[i + 1].conversionFromPrevious ?? 0) > 1 ||
                      (steps[i].count === 0 && steps[i + 1].count > 0) ? (
                        <span className="tnum">
                          +{formatNumber(steps[i + 1].count - steps[i].count)}{" "}
                          entered here directly
                        </span>
                      ) : (
                        <span className="tnum">
                          {formatPercent(
                            steps[i + 1].conversionFromPrevious,
                            1,
                          )}{" "}
                          continue
                        </span>
                      )}
                      {steps[i + 1].droppedFromPrevious !== null &&
                        steps[i + 1].droppedFromPrevious! > 0 && (
                          <span className="tnum">
                            · {formatNumber(steps[i + 1].droppedFromPrevious)}{" "}
                            lost
                          </span>
                        )}
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {exits && !noCrm && (
        <div
          className="mt-4 flex gap-6 border-t pt-3 text-xs"
          style={{ borderColor: "var(--border)" }}
        >
          <ExitStat label="No show" value={exits.no_show} />
          <ExitStat label="Lost" value={exits.lost} />
        </div>
      )}
    </div>
  );
}

function ExitStat({ label, value }: { label: string; value: number }) {
  return (
    <div className="flex items-center gap-2">
      <span style={{ color: "var(--text-muted)" }}>{label}</span>
      <span
        className="tnum font-semibold"
        style={{ color: "var(--text-secondary)" }}
      >
        {formatNumber(value)}
      </span>
    </div>
  );
}

/**
 * Honest empty state.
 *
 * "No leads entered the pipeline" is a real, meaningful answer — distinct from
 * "we cannot reach your CRM", which the health checklist reports separately.
 * Conflating the two is how the old sheet misled for months — and with no CRM
 * at all, "not a connection problem" would be exactly that conflation.
 */
function EmptyFunnel({ noCrm }: { noCrm: boolean }) {
  return (
    <div
      className="mt-4 rounded-[var(--radius)] border border-dashed p-6 text-center"
      style={{ borderColor: "var(--border-strong)" }}
    >
      <p
        className="text-sm font-medium"
        style={{ color: "var(--text-secondary)" }}
      >
        {noCrm ? "No CRM connected" : "No leads entered the pipeline in this period"}
      </p>
      <p
        className="mx-auto mt-1 max-w-md text-xs"
        style={{ color: "var(--text-muted)" }}
      >
        {noCrm
          ? "The funnel follows leads through GoHighLevel, which isn't connected to this dashboard yet."
          : "This reflects real recorded activity, not a connection problem. Check the setup page if you expected leads here."}
      </p>
    </div>
  );
}
