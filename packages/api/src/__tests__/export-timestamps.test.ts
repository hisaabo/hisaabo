import { describe, it, expect } from "vitest";
import { normalizeTimestamp } from "../http/exportStream.js";

describe("normalizeTimestamp — the same instant in any database time zone", () => {
  it.each([
    "2020-01-01 00:00:00+00",
    "2020-01-01 05:30:00+05:30",
    "2020-01-01 08:00:00+08",
    "2019-12-31 16:00:00-08",
    "2019-12-31 20:30:00-03:30",
  ])("%s", (value) => {
    expect(normalizeTimestamp(value)).toBe("2020-01-01T00:00:00.000Z");
  });

  it("keeps milliseconds", () => {
    expect(normalizeTimestamp("2026-04-15 12:58:10.71393-07")).toBe("2026-04-15T19:58:10.713Z");
  });

  it("leaves text that only starts like a timestamp alone", () => {
    expect(normalizeTimestamp("2026-04-15 12:58:10 call back")).toBe("2026-04-15 12:58:10 call back");
  });
});
