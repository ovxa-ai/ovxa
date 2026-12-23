import type { Schemas } from "./api";

type Event = Schemas["SessionEvent"];

/** Actions, decisions and the ending: what a person follows in a replay. */
export const isKeyEvent = (e: Event): boolean => ["action", "decision", "report", "error", "blocked"].includes(e.kind);

/** Index of the last event that has started at `timeMs`, or -1. */
export function currentIndex(events: Event[], timeMs: number): number {
  let index = -1;
  for (const [i, e] of events.entries()) if (e.t_ms <= timeMs) index = i;
  return index;
}

/** Event a failed check points to, or the moment the session ended badly. */
export function failureEvent(replay: Pick<Schemas["Replay"], "events" | "evaluation">): Event | undefined {
  const failed = replay.evaluation?.assertions.find((a) => !a.passed && a.related_event_seq != null);
  return (
    replay.events.find((e) => e.seq === failed?.related_event_seq) ?? replay.events.find((e) => e.kind === "error")
  );
}

export interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

export function actionBox(event: Event | undefined): Box | undefined {
  const box = event?.kind === "action" ? (event.detail as { box?: Box }).box : undefined;
  return box && [box.x, box.y, box.width, box.height].every(Number.isFinite) ? box : undefined;
}
