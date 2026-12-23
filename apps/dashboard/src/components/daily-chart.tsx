"use client";

import { useState } from "react";
import type { Schemas } from "@/lib/api";

type Day = Schemas["DailyVerdicts"];
const SERIES = [
  { key: "passed", label: "Pass", color: "var(--mark-pass)" },
  { key: "partial", label: "Partial", color: "var(--mark-partial)" },
  { key: "failed", label: "Fail", color: "var(--mark-fail)" },
  { key: "not_evaluated", label: "Not evaluated", color: "var(--mark-none)" },
] as const;

const total = (d: Day): number => SERIES.reduce((n, s) => n + d[s.key], 0);
const dayLabel = (iso: string): string =>
  new Date(`${iso}T00:00:00Z`).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });

/** Smallest of 1, 2 or 5 times a power of ten that covers the value in two steps. */
function niceStep(max: number): number {
  const raw = Math.max(1, max / 2);
  const power = 10 ** Math.floor(Math.log10(raw));
  return [1, 2, 5, 10].map((m) => m * power).find((s) => s >= raw) ?? raw;
}

/** Sessions per day, stacked by verdict. */
export function DailyChart({ days }: { days: Day[] }) {
  const [active, setActive] = useState<number | null>(null);
  const [asTable, setAsTable] = useState(false);
  const step = niceStep(Math.max(...days.map(total)));
  const top = step * 2;
  const used = SERIES.filter((s) => days.some((d) => d[s.key] > 0));
  const shown = active === null ? undefined : days[active];
  const every = Math.ceil(days.length / 10);

  return (
    <div>
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <ul className="flex flex-wrap gap-4 text-xs text-soft">
          {used.map((s) => (
            <li key={s.key} className="flex items-center gap-1.5">
              <span className="size-2.5 rounded-[3px]" style={{ background: s.color }} aria-hidden />
              {s.label}
            </li>
          ))}
        </ul>
        <button
          type="button"
          className="text-xs text-soft underline-offset-4 hover:underline"
          onClick={() => setAsTable(!asTable)}
        >
          {asTable ? "Show chart" : "Show table"}
        </button>
      </div>
      {asTable ? (
        <div className="max-h-56 overflow-y-auto">
          <table className="w-full text-left text-xs [&_td]:py-1 [&_th]:py-1">
            <thead className="text-soft">
              <tr>
                <th>Day (UTC)</th>
                {SERIES.map((s) => (
                  <th key={s.key}>{s.label}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {days.map((d) => (
                <tr key={d.day}>
                  <td>{dayLabel(d.day)}</td>
                  {SERIES.map((s) => (
                    <td key={s.key}>{d[s.key]}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <div className="relative pl-9">
          <div className="relative h-44">
            {[0, 1, 2].map((i) => (
              <div key={i} className="absolute inset-x-0 border-t" style={{ bottom: `${i * 50}%` }}>
                <span className="absolute -top-2 right-full mr-2 text-xs leading-4 text-soft tabular-nums">
                  {(i * step).toLocaleString("en-US")}
                </span>
              </div>
            ))}
            <div className="absolute inset-0 flex" onPointerLeave={() => setActive(null)}>
              {days.map((d, i) => (
                <button
                  key={d.day}
                  type="button"
                  className="group flex h-full flex-1 cursor-default flex-col-reverse items-center gap-0.5 outline-offset-[-2px]"
                  onPointerEnter={() => setActive(i)}
                  onFocus={() => setActive(i)}
                  onBlur={() => setActive(null)}
                  aria-label={`${dayLabel(d.day)}: ${SERIES.map((s) => `${d[s.key]} ${s.label.toLowerCase()}`).join(", ")}`}
                >
                  {used
                    .filter((s) => d[s.key] > 0)
                    .map((s, index, all) => (
                      <span
                        key={s.key}
                        className="w-3/5 max-w-6 group-hover:brightness-110"
                        style={{
                          height: `${(d[s.key] / top) * 100}%`,
                          background: s.color,
                          borderRadius: index === all.length - 1 ? "4px 4px 0 0" : 0,
                        }}
                      />
                    ))}
                </button>
              ))}
            </div>
            {shown && active !== null && (
              <div
                className="pointer-events-none absolute -top-2 z-10 w-36 rounded-md border bg-raised px-2.5 py-2 text-xs shadow-lg"
                style={
                  active < days.length / 2
                    ? { left: `${((active + 1) / days.length) * 100}%` }
                    : { right: `${(1 - active / days.length) * 100}%` }
                }
              >
                <p className="mb-1 font-medium">{dayLabel(shown.day)}</p>
                {used.map((s) => (
                  <p key={s.key} className="flex justify-between text-soft">
                    {s.label} <span className="text-ink tabular-nums">{shown[s.key]}</span>
                  </p>
                ))}
              </div>
            )}
          </div>
          <div className="mt-2 flex text-xs text-soft">
            {days.map((d, i) => (
              <span key={d.day} className="flex-1 text-center whitespace-nowrap">
                {i % every === 0 ? dayLabel(d.day) : ""}
              </span>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
