import { describe, expect, test } from "vitest";
import { clock, count, duration, money, parseDollars, percent, words } from "@/lib/format";
import { actionBox, currentIndex, failureEvent } from "@/lib/timeline";

describe("format", () => {
  test("money keeps small amounts visible", () => {
    expect(money(0)).toBe("$0.00");
    expect(money(823)).toBe("$0.0008");
    expect(money(29_600)).toBe("$0.030");
    expect(money(1_234_560_000)).toBe("$1,234.56");
  });

  test.each([
    ["25", 25_000_000],
    ["$0.5", 500_000],
    ["1.000001", 1_000_001],
    ["", undefined],
    ["-1", undefined],
    ["1e3", undefined],
    ["1,000", undefined],
  ])("parseDollars(%j)", (text, expected) => expect(parseDollars(text)).toBe(expected));

  test("percent never rounds an imperfect rate to 0% or 100%", () => {
    expect(percent(1)).toBe("100%");
    expect(percent(0.9996)).toBe("99.9%");
    expect(percent(0.0004)).toBe("0.1%");
    expect(percent(null)).toBe("No data");
  });

  test("duration, clock, count and words", () => {
    expect(duration(950)).toBe("950 ms");
    expect(duration(59_999)).toBe("1 min 0 s");
    expect(duration(3_725_000)).toBe("1 h 2 min");
    expect(clock(65_430)).toBe("1:05.4");
    expect(count(1, "run")).toBe("1 run");
    expect(words("PARTIALLY_COMPLETED")).toBe("Partially completed");
  });
});

describe("timeline", () => {
  const event = (seq: number, t_ms: number, kind = "action", detail = {}) => ({
    seq,
    t_ms,
    kind,
    name: "x",
    detail,
    at: "",
  });
  const events = [event(0, 100), event(1, 200), event(2, 300, "error")];

  test("finds the event that is current at a time", () => {
    expect(currentIndex(events, 50)).toBe(-1);
    expect(currentIndex(events, 200)).toBe(1);
    expect(currentIndex(events, 9_999)).toBe(2);
  });

  test("a failure is the event behind the first failed check, or the error", () => {
    const assertion = {
      assertion: "x",
      passed: false,
      required: true,
      weight: 1,
      reason: "",
      evidence_source: "",
      related_event_seq: 1,
    };
    const evaluation = { assertions: [assertion] } as unknown as Parameters<typeof failureEvent>[0]["evaluation"];
    expect(failureEvent({ events, evaluation })?.seq).toBe(1);
    expect(failureEvent({ events, evaluation: null })?.seq).toBe(2);
  });

  test("only a complete box is drawn", () => {
    expect(actionBox(event(0, 0, "action", { box: { x: 1, y: 2, width: 3, height: 4 } }))).toEqual({
      x: 1,
      y: 2,
      width: 3,
      height: 4,
    });
    expect(actionBox(event(0, 0, "action", { box: { x: 1 } }))).toBeUndefined();
    expect(actionBox(event(0, 0, "decision", { box: { x: 1, y: 2, width: 3, height: 4 } }))).toBeUndefined();
  });
});
