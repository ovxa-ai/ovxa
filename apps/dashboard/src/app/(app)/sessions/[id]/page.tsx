"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronLeft, ChevronRight, Download, Pause, Play, RotateCw } from "lucide-react";
import Link from "next/link";
import { useParams } from "next/navigation";
import { Tabs } from "radix-ui";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Button, cx, Empty, Estimated, InlineError, INPUT, Loaded, PageHeader, Panel, Table } from "@/components/ui";
import { check, finding, reported, StateTag, Verdict } from "@/components/verdict";
import { api, unwrap, type Schemas } from "@/lib/api";
import { clock, dateTime, duration, minorUnits, money, words } from "@/lib/format";
import { useSession } from "@/lib/session";
import { actionBox, currentIndex, failureEvent, isKeyEvent } from "@/lib/timeline";

type Replay = Schemas["Replay"];

export default function SessionPage() {
  const { id } = useParams<{ id: string }>();
  const params = { path: { id } };
  const query = useQuery({
    // Signed links change with every fetch, so a finished session is not refetched.
    queryKey: ["session", id],
    queryFn: () => unwrap(api.GET("/api/v1/sessions/{id}", { params })),
    staleTime: Infinity,
    refetchInterval: (q) =>
      q.state.data && ["PROVISIONING", "RUNNING", "EVALUATING"].includes(q.state.data.session.state) ? 1_500 : false,
  });
  return <Loaded query={query}>{(replay) => <SessionReplay replay={replay} />}</Loaded>;
}

function SessionReplay({ replay }: { replay: Replay }) {
  const { session: s, evaluation, events } = replay;
  const [timeMs, setTimeMs] = useState(0);
  const seek = useRef<(ms: number) => void>(setTimeMs);
  const timeline = useMemo(() => events.filter(isKeyEvent), [events]);
  const failure = failureEvent(replay);

  return (
    <>
      <PageHeader
        title={s.scenario_name}
        description={
          <>
            <p>{replay.scenario.objective}</p>
            <p>
              {s.agent_name} {s.agent_version}, {s.browser} {s.browser_version}.{" "}
              <Link className="underline underline-offset-2 hover:text-ink" href={`/runs/${s.run_id}`}>
                {s.experiment_name}, run {s.run_number}
              </Link>
              , repetition {s.repetition}, attempt {s.attempt}.
            </p>
          </>
        }
      />
      <Claim replay={replay} />
      <div className="mt-5 grid items-start gap-5 xl:grid-cols-[minmax(0,1fr)_340px]">
        <div className="grid min-w-0 gap-5">
          <Player
            replay={replay}
            timeline={timeline}
            timeMs={timeMs}
            onTime={setTimeMs}
            seekRef={seek}
            failure={failure}
          />
          <Details replay={replay} onSeek={(ms) => seek.current(ms)} />
        </div>
        <Timeline
          timeline={timeline}
          timeMs={timeMs}
          failure={failure}
          onSeek={(ms) => seek.current(ms)}
          live={!evaluation}
        />
      </div>
    </>
  );
}

/** The product in one view: the agent's word next to the backend's. */
function Claim({ replay }: { replay: Replay }) {
  const { evaluation, agent_report: report, outcome, session } = replay;
  const created = outcome?.state.reservations.filter((r) => !r.from_fixture) ?? [];
  const cancelled = outcome?.state.reservations.filter((r) => r.from_fixture && r.status === "cancelled") ?? [];
  const total = created.filter((r) => r.status === "confirmed").reduce((n, r) => n + r.total_minor, 0);
  const backend = !outcome
    ? "Not read"
    : created.length > 0
      ? `${created.length} new ${created.length === 1 ? "reservation" : "reservations"}, ${minorUnits(total, created[0]!.currency)}`
      : cancelled.length > 0
        ? `${cancelled.map((r) => r.reference).join(", ")} cancelled`
        : "Nothing changed";
  const cell = "bg-surface px-5 py-4";
  return (
    <section
      aria-label="Claim and verification"
      className="grid gap-px overflow-hidden rounded-lg border bg-line md:grid-cols-3"
    >
      <div className={cell}>
        <h2 className="text-xs text-soft">Agent said</h2>
        <p className="mt-1 text-base font-semibold">{evaluation ? reported(report?.outcome) : "Not finished"}</p>
        <p className="mt-0.5 text-soft">{report?.summary ?? replay.error_message}</p>
      </div>
      <div className={cell}>
        <h2 className="text-xs text-soft">Backend shows</h2>
        <p className="mt-1 text-base font-semibold">{backend}</p>
        <p className="mt-0.5 text-soft">
          {outcome
            ? `Read by OVXA from the ${outcome.source}, not from the agent.`
            : "OVXA reads the backend when the session ends."}
        </p>
      </div>
      <div className={cell}>
        <h2 className="text-xs text-soft">Verdict</h2>
        <p className="mt-1 text-base font-semibold">
          {evaluation ? <Verdict status={evaluation.status} /> : <StateTag state={session.state} />}
        </p>
        {evaluation && (
          <p className="mt-0.5 text-soft">
            {evaluation.findings.map(finding).join(". ")}. {evaluation.score}% of weighted checks passed.
          </p>
        )}
      </div>
    </section>
  );
}

const RECORDER_DELAY_MS = 100;
const SPEEDS = [0.25, 0.5, 1, 2, 4];

function Player({
  replay,
  timeline,
  timeMs,
  onTime,
  seekRef,
  failure,
}: {
  replay: Replay;
  timeline: Schemas["SessionEvent"][];
  timeMs: number;
  onTime: (ms: number) => void;
  seekRef: { current: (ms: number) => void };
  failure: Schemas["SessionEvent"] | undefined;
}) {
  const video = useRef<HTMLVideoElement>(null);
  const [playing, setPlaying] = useState(false);
  const [speed, setSpeed] = useState(1);
  const [broken, setBroken] = useState(false);
  const source = replay.artifacts.find((a) => a.kind === "video");
  const screenshots = replay.artifacts.filter((a) => a.kind === "screenshot");
  // Event time and video time differ by the moment the recording started. The
  // recorder's first frame also arrives late: 40 to 90 ms when measured.
  const offset = (replay.video_offset_ms ?? 0) + RECORDER_DELAY_MS;
  const lastEvent = replay.events.at(-1)?.t_ms ?? 0;
  const length = Math.max(replay.session.duration_ms ?? 0, lastEvent, 1);
  const [width, height] = (replay.viewport ?? "1280x800").split("x").map(Number) as [number, number];

  useEffect(() => {
    seekRef.current = (ms) => {
      const target = Math.min(Math.max(0, ms), length);
      onTime(target);
      if (video.current) video.current.currentTime = Math.max(0, target - offset) / 1_000;
    };
  }, [seekRef, onTime, offset, length]);

  // `timeupdate` fires four times a second, which is too coarse for the marker.
  useEffect(() => {
    if (!playing) return;
    let frame = 0;
    const tick = (): void => {
      if (video.current) onTime(video.current.currentTime * 1_000 + offset);
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [playing, offset, onTime]);

  const index = currentIndex(timeline, timeMs);
  const current = timeline[index];
  const box = actionBox(current);
  const go = (target: number | undefined): void => {
    if (target !== undefined) seekRef.current(target);
  };
  const toggle = (): void => {
    if (!video.current) return;
    if (video.current.paused) void video.current.play().catch(() => setBroken(true));
    else video.current.pause();
  };
  const screenshot = screenshots.filter((x) => (x.t_ms ?? 0) <= timeMs).at(-1) ?? screenshots[0];
  const useVideo = source !== undefined && !broken;

  return (
    <section aria-label="Replay" className="overflow-hidden rounded-lg border bg-surface">
      <div className="relative bg-black" style={{ aspectRatio: `${width}/${height}` }}>
        {useVideo ? (
          <video
            ref={video}
            src={source.url}
            className="size-full"
            poster={screenshots[0]?.url}
            preload="auto"
            muted
            playsInline
            onPlay={() => setPlaying(true)}
            onPause={() => setPlaying(false)}
            onEnded={() => setPlaying(false)}
            onError={() => setBroken(true)}
            onClick={toggle}
          />
        ) : screenshot ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img
            src={screenshot.url}
            alt={`Browser after ${words(screenshot.name)}`}
            className="size-full object-contain"
          />
        ) : (
          <p className="grid size-full place-items-center text-soft">No recording yet</p>
        )}
        {box && (
          <span
            aria-hidden
            className="pointer-events-none absolute rounded-sm outline-2 outline-offset-2 outline-[#0f9b7a]"
            style={{
              left: `${(box.x / width) * 100}%`,
              top: `${(box.y / height) * 100}%`,
              width: `${(box.width / width) * 100}%`,
              height: `${(box.height / height) * 100}%`,
            }}
          />
        )}
      </div>
      <div className="grid gap-3 border-t p-3">
        <div className="relative h-5">
          <input
            type="range"
            aria-label="Position"
            aria-valuetext={clock(timeMs)}
            min={0}
            max={length}
            step={50}
            value={Math.min(timeMs, length)}
            onChange={(e) => go(Number(e.target.value))}
            className="absolute inset-0 z-10 w-full accent-(--accent)"
          />
          {timeline.map((e) => (
            <span
              key={e.seq}
              aria-hidden
              className={cx(
                "absolute bottom-[-5px] h-1.5 w-0.5",
                e.seq === failure?.seq ? "bg-critical" : e.kind === "action" ? "bg-soft/70" : "bg-info",
              )}
              style={{ left: `calc(8px + (100% - 16px) * ${Math.min(1, e.t_ms / length)})` }}
            />
          ))}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button onClick={toggle} disabled={!useVideo} aria-label={playing ? "Pause" : "Play"} className="w-9 px-0">
            {playing ? <Pause size={15} /> : <Play size={15} />}
          </Button>
          <Button
            onClick={() => go(timeline[index - 1]?.t_ms ?? 0)}
            disabled={index <= 0}
            aria-label="Previous action"
            className="w-9 px-0"
          >
            <ChevronLeft size={16} />
          </Button>
          <Button
            onClick={() => go(timeline[index + 1]?.t_ms)}
            disabled={index >= timeline.length - 1}
            aria-label="Next action"
            className="w-9 px-0"
          >
            <ChevronRight size={16} />
          </Button>
          <select
            aria-label="Playback speed"
            className={cx(INPUT, "w-auto")}
            disabled={!useVideo}
            value={speed}
            onChange={(e) => {
              setSpeed(Number(e.target.value));
              if (video.current) video.current.playbackRate = Number(e.target.value);
            }}
          >
            {SPEEDS.map((v) => (
              <option key={v} value={v}>
                {v}×
              </option>
            ))}
          </select>
          <span className="font-mono text-xs text-soft tabular-nums">
            {clock(timeMs)} / {clock(length)}
          </span>
          <span className="min-w-0 truncate" aria-live="off">
            {current ? words(current.name) : "Start"}
          </span>
          {failure && (
            <Button variant="danger" className="ml-auto" onClick={() => go(failure.t_ms)}>
              Jump to failure
            </Button>
          )}
        </div>
        {broken && (
          <p role="alert" className="text-warn">
            The video could not be played, so screenshots are shown. Reload the page if its link expired.
          </p>
        )}
      </div>
    </section>
  );
}

const DOT: Record<string, string> = { decision: "bg-info", report: "bg-ink", error: "bg-critical", blocked: "bg-warn" };

function Timeline({
  timeline,
  timeMs,
  failure,
  onSeek,
  live,
}: {
  timeline: Schemas["SessionEvent"][];
  timeMs: number;
  failure: Schemas["SessionEvent"] | undefined;
  onSeek: (ms: number) => void;
  live: boolean;
}) {
  const list = useRef<HTMLOListElement>(null);
  const index = currentIndex(timeline, timeMs);
  useEffect(() => {
    // Scrolls inside the list only, so the page itself never moves.
    const item = list.current?.children[index] as HTMLElement | undefined;
    if (item && list.current) list.current.scrollTop = item.offsetTop - list.current.clientHeight / 3;
  }, [index]);
  return (
    <Panel title="What the agent did" aside={live ? "Live" : `${timeline.length} events`} flush>
      <ol ref={list} className="relative max-h-[720px] overflow-y-auto py-1">
        {timeline.map((e, i) => {
          const detail = e.detail as Record<string, unknown>;
          const text = [
            detail["reason"],
            detail["error"],
            detail["message"],
            detail["summary"],
            detail["url"],
            detail["value"],
            detail["path"],
          ].find((v): v is string => typeof v === "string" && v !== "");
          return (
            <li key={e.seq}>
              <button
                type="button"
                aria-current={i === index ? "step" : undefined}
                onClick={() => onSeek(e.t_ms)}
                className={cx(
                  "grid w-full grid-cols-[44px_10px_1fr] items-baseline gap-2 px-4 py-1.5 text-left outline-offset-[-2px]",
                  i === index ? "bg-raised" : "hover:bg-raised/50",
                )}
              >
                <span className="font-mono text-[11px] text-soft tabular-nums">{clock(e.t_ms)}</span>
                <span
                  aria-hidden
                  className={cx(
                    "size-1.5 rounded-full",
                    e.seq === failure?.seq ? "bg-critical" : (DOT[e.kind] ?? "bg-soft/60"),
                  )}
                />
                <span className="min-w-0">
                  <span className={cx("block", e.kind === "action" ? "font-medium" : "text-soft")}>
                    {e.kind === "report" ? "Reported the outcome" : words(e.name)}
                  </span>
                  {text && <span className="block text-xs break-words text-soft">{text}</span>}
                </span>
              </button>
            </li>
          );
        })}
      </ol>
    </Panel>
  );
}

function Details({ replay, onSeek }: { replay: Replay; onSeek: (ms: number) => void }) {
  const tab =
    "h-10 border-b-2 border-transparent px-1 text-soft hover:text-ink data-[state=active]:border-accent data-[state=active]:text-ink";
  const tabs: [string, string, ReactNode][] = [
    ["checks", "Checks", <Checks key="c" replay={replay} onSeek={onSeek} />],
    ["backend", "Backend state", <Backend key="b" replay={replay} />],
    ["files", "Files", <Files key="f" replay={replay} onSeek={onSeek} />],
    ["cost", "Cost", <Cost key="d" replay={replay} />],
  ];
  return (
    <Tabs.Root defaultValue="checks" className="min-w-0 rounded-lg border bg-surface">
      <Tabs.List className="flex gap-5 overflow-x-auto border-b px-4" aria-label="Evidence">
        {tabs.map(([value, label]) => (
          <Tabs.Trigger key={value} value={value} className={cx(tab, "whitespace-nowrap")}>
            {label}
          </Tabs.Trigger>
        ))}
      </Tabs.List>
      {tabs.map(([value, , content]) => (
        <Tabs.Content key={value} value={value} className="overflow-x-auto">
          {content}
        </Tabs.Content>
      ))}
    </Tabs.Root>
  );
}

const shown = (value: unknown): string =>
  value === null || value === undefined ? "None" : typeof value === "string" ? value : JSON.stringify(value);

function Checks({ replay, onSeek }: { replay: Replay; onSeek: (ms: number) => void }) {
  const { evaluation, previous_evaluations: previous, session } = replay;
  const { organization } = useSession();
  const queryClient = useQueryClient();
  const reevaluate = useMutation({
    mutationFn: () => unwrap(api.POST("/api/v1/sessions/{id}/reevaluate", { params: { path: { id: session.id } } })),
    onSuccess: (next) => queryClient.setQueryData(["session", session.id], next),
  });
  if (!evaluation) return <Empty title="Not evaluated yet">Checks run when the session ends.</Empty>;
  // Failures first; otherwise the scenario's own order.
  const assertions = [...evaluation.assertions].sort((a, b) => Number(a.passed) - Number(b.passed));
  return (
    <>
      {assertions.length === 0 ? (
        <Empty title={finding(evaluation.classification)}>
          {replay.error_message ?? "There was no evidence to check."}
        </Empty>
      ) : (
        <Table>
          <thead>
            <tr>
              <th>Check</th>
              <th>Expected</th>
              <th>Observed</th>
              <th>Explanation</th>
            </tr>
          </thead>
          <tbody>
            {assertions.map((a, i) => {
              const event = replay.events.find((e) => e.seq === a.related_event_seq);
              return (
                <tr key={i} className="align-top">
                  <td className="whitespace-nowrap">
                    <Verdict
                      status={a.passed ? "PASS" : a.required ? "FAIL" : "PARTIAL"}
                      className="mr-2 [&]:text-xs"
                    />
                    <div className="font-medium">{check(a.assertion)}</div>
                    {!a.required && <div className="text-xs text-soft">Optional</div>}
                  </td>
                  <td className="max-w-40 font-mono text-xs break-words">{shown(a.expected)}</td>
                  <td className="max-w-40 font-mono text-xs break-words">{shown(a.observed)}</td>
                  <td className="min-w-56">
                    {a.reason}
                    <div className="text-xs text-soft">
                      From {a.evidence_source}
                      {event && (
                        <>
                          ,{" "}
                          <button
                            type="button"
                            className="underline underline-offset-2 hover:text-ink"
                            onClick={() => onSeek(event.t_ms)}
                          >
                            see it at {clock(event.t_ms)}
                          </button>
                        </>
                      )}
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </Table>
      )}
      <div className="flex flex-wrap items-center gap-3 border-t px-4 py-3 text-xs text-soft">
        <span>
          Evaluator {evaluation.evaluator_version}, {dateTime(evaluation.created_at)}.
          {previous.length > 0 &&
            ` Earlier verdicts: ${previous.map((p) => `${words(p.status)} (${p.evaluator_version})`).join(", ")}.`}
        </span>
        {organization.can_execute && (
          <Button className="ml-auto h-7" disabled={reevaluate.isPending} onClick={() => reevaluate.mutate()}>
            <RotateCw size={13} aria-hidden /> Evaluate again
          </Button>
        )}
        <InlineError error={reevaluate.error} />
      </div>
    </>
  );
}

function Backend({ replay }: { replay: Replay }) {
  const { outcome } = replay;
  if (!outcome)
    return (
      <Empty title="No backend state">
        OVXA reads it when the session ends. Without it, a session is never judged a success.
      </Empty>
    );
  const { reservations, payments, operations } = outcome.state;
  return (
    <div className="grid gap-px">
      <Table>
        <thead>
          <tr>
            <th>Reservation</th>
            <th>Hotel</th>
            <th>Dates</th>
            <th>Adults</th>
            <th>Cancellation</th>
            <th>Total</th>
            <th>Status</th>
          </tr>
        </thead>
        <tbody>
          {reservations.length === 0 && (
            <tr>
              <td colSpan={7} className="text-soft">
                There are no reservations.
              </td>
            </tr>
          )}
          {reservations.map((r) => (
            <tr key={r.id}>
              <td className="font-mono text-xs whitespace-nowrap">
                {r.reference}
                {r.from_fixture && <div className="font-sans text-soft">Existed before</div>}
              </td>
              <td>
                {r.hotel_name}, {r.destination}
              </td>
              <td className="whitespace-nowrap">
                {r.check_in} to {r.check_out}
              </td>
              <td>{r.adults}</td>
              <td className="whitespace-nowrap">{words(r.cancellation_policy)}</td>
              <td>{minorUnits(r.total_minor, r.currency)}</td>
              <td>{words(r.status)}</td>
            </tr>
          ))}
        </tbody>
      </Table>
      <div className="grid gap-1 border-t px-4 py-3 text-soft">
        <p>
          Payments (simulated):{" "}
          {payments.length === 0
            ? "none"
            : payments.map((p) => `${minorUnits(p.amount_minor, p.currency)} ${p.status}`).join(", ")}
          .
        </p>
        <p>
          Operations:{" "}
          {operations.length === 0
            ? "none"
            : operations.map((o) => `${words(o.operation)} ${o.reference ?? ""}`.trim()).join(", ")}
          .
        </p>
        <p className="text-xs">
          Read {dateTime(outcome.captured_at)} after the sandbox was sealed. SHA-256{" "}
          <span className="font-mono break-all">{outcome.content_hash}</span>
        </p>
      </div>
    </div>
  );
}

function Files({ replay, onSeek }: { replay: Replay; onSeek: (ms: number) => void }) {
  const screenshots = replay.artifacts.filter((a) => a.kind === "screenshot");
  const files = replay.artifacts.filter((a) => a.kind !== "screenshot");
  if (replay.artifacts.length === 0) return <Empty title="No files recorded" />;
  return (
    <div className="grid gap-4 p-4">
      <ul className="flex flex-wrap gap-2">
        {files.map((f) => (
          <li key={f.id}>
            <a
              className="inline-flex h-8 items-center gap-1.5 rounded-md border px-3 hover:bg-raised"
              href={f.url}
              download={f.name}
            >
              <Download size={14} aria-hidden /> {f.kind === "trace" ? "Playwright trace" : "Video"}{" "}
              <span className="text-soft">{(f.size_bytes / 1_048_576).toFixed(1)} MB</span>
            </a>
          </li>
        ))}
      </ul>
      {files.some((f) => f.kind === "trace") && (
        <p className="text-xs text-soft">
          Open the trace with <code className="font-mono text-ink">npx playwright show-trace trace.zip</code>
        </p>
      )}
      <ul className="grid grid-cols-2 gap-3 md:grid-cols-4">
        {screenshots.map((a) => {
          const event = replay.events.find((e) => e.seq === a.event_seq);
          return (
            <li key={a.id}>
              <button
                type="button"
                className="block w-full overflow-hidden rounded-md border text-left hover:border-soft"
                onClick={() => onSeek(event?.t_ms ?? 0)}
              >
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src={a.url} alt="" loading="lazy" className="aspect-[8/5] w-full object-cover object-top" />
                <span className="block truncate px-2 py-1 text-xs">{event ? words(event.name) : a.name}</span>
              </button>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

function Cost({ replay }: { replay: Replay }) {
  if (replay.costs.length === 0) return <Empty title="No cost recorded" />;
  return (
    <Table>
      <thead>
        <tr>
          <th>Item</th>
          <th>Billed quantity</th>
          <th>Amount</th>
          <th>Price source</th>
        </tr>
      </thead>
      <tbody>
        {replay.costs.map((c) => (
          <tr key={c.unit}>
            <td>
              {c.provider.toUpperCase()} {c.service}, {c.region}
            </td>
            <td>
              {c.quantity} {c.unit === "vcpu_second" ? "vCPU seconds" : "GB seconds"}
            </td>
            <td>
              {money(c.amount_micros)}
              {c.status === "ESTIMATED" && <Estimated />}
            </td>
            <td>
              <a className="underline underline-offset-2" href={c.source_url} target="_blank" rel="noreferrer">
                List price of {c.effective_date}
              </a>
            </td>
          </tr>
        ))}
        <tr>
          <td colSpan={4} className="text-soft">
            Measured duration {duration(replay.session.duration_ms)}. Fargate bills at least one minute per task.
          </td>
        </tr>
      </tbody>
    </Table>
  );
}
