import { describe, expect, test } from "bun:test";
import { shortDuration, TIMING, timingOf } from "../herdr-app/mods/usage-queue/timing.js";

const defaults = Object.fromEntries(Object.entries(TIMING).map(([key, t]) => [key, t.def]));

describe("timingOf", () => {
  test("the defaults, with figures saved in Settings over them", () => {
    expect(timingOf({})).toEqual(defaults);
    expect(timingOf({ timing: { pollMs: 120_000, lateForMs: 7 * 86_400_000 } }))
      .toEqual({ ...defaults, pollMs: 120_000, lateForMs: 7 * 86_400_000 });
  });

  test("keeps a hand-edited figure within its choices' range, and ignores the rest", () => {
    expect(timingOf({ timing: { pollMs: 90_000 } }).pollMs).toBe(90_000);
    expect(timingOf({ timing: { pollMs: 1_000, prPollMs: "60000", nope: 5 } })).toEqual(defaults);
  });

  test("every default is one of its choices", () => {
    for (const t of Object.values(TIMING)) expect(t.choices).toContain(t.def);
  });
});

describe("shortDuration", () => {
  test("labels each choice in its largest whole unit", () => {
    expect([30_000, 60_000, 12 * 3_600_000, 86_400_000, 7 * 86_400_000, 14 * 86_400_000].map(shortDuration))
      .toEqual(["30s", "1m", "12h", "1d", "1w", "2w"]);
  });
});
