import type { Schemas } from "@ovxa/api-client";
import { expect, test } from "vitest";
import type { Session } from "../src/control-plane.ts";
import { Recorder } from "../src/recorder.ts";

function recorder(fail = false) {
  const batches: Schemas["NewEvent"][][] = [];
  const session = {
    events: (body: { events: Schemas["NewEvent"][] }) => {
      if (fail) return Promise.reject(new Error("offline"));
      batches.push(body.events);
      return Promise.resolve();
    },
  } as unknown as Session;
  return { recorder: new Recorder(session), batches };
}

test("secrets are removed everywhere, also when nested", async () => {
  const { recorder: r, batches } = recorder();
  r.redact("hunter2");
  r.record("action", "enter_password", { value: "hunter2", nested: [{ url: "/x?p=hunter2" }] });
  await r.flush();
  expect(batches[0]![0]!.detail).toEqual({ value: "[redacted]", nested: [{ url: "/x?p=[redacted]" }] });
});

test("sequence numbers are gapless and only actions count as steps", async () => {
  const { recorder: r, batches } = recorder();
  r.record("lifecycle", "started");
  r.record("action", "a");
  await r.flush();
  r.record("decision", "b");
  r.record("action", "c");
  await r.flush();
  expect(batches.flat().map((e) => e.seq)).toEqual([0, 1, 2, 3]);
  expect(r.steps).toBe(2);
});

test("a noisy page cannot use up the event budget", async () => {
  const { recorder: r, batches } = recorder();
  for (let i = 0; i < 1_000; i++) r.record("console", "log", { text: "x".repeat(2_000) });
  r.record("action", "a");
  await r.flush();
  const events = batches.flat();
  expect(events).toHaveLength(201);
  expect(events.at(-1)!.kind).toBe("action");
  expect(JSON.stringify(events[0]!.detail).length).toBeLessThan(600);
});

test("a lost batch is remembered as a failure", async () => {
  const { recorder: r } = recorder(true);
  r.record("action", "a");
  await r.flush();
  expect(r.failure).toBeInstanceOf(Error);
});
