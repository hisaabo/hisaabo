import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AUTOMATION_PAUSE_AFTER_DAYS,
  DAY_MS,
  isInPauseWindow,
  pauseWindowOf,
  shouldPauseTenantAutomation,
} from "./tenant-inactivity-policy.js";

const now = new Date("2026-12-11T00:00:00.000Z");
const idleFor = (ms: number) => new Date(now.getTime() - ms);

describe("tenant inactivity policy", () => {
  beforeEach(() => { vi.stubEnv("MULTI_TENANT", "true"); });
  afterEach(() => { vi.unstubAllEnvs(); });

  it("does not pause automation before seven full days", () => {
    expect(shouldPauseTenantAutomation(idleFor(AUTOMATION_PAUSE_AFTER_DAYS * DAY_MS - 1), now)).toBe(false);
  });

  it("pauses automation at seven days", () => {
    expect(shouldPauseTenantAutomation(idleFor(AUTOMATION_PAUSE_AFTER_DAYS * DAY_MS), now)).toBe(true);
  });

  it("never pauses a self-hosted install", () => {
    vi.stubEnv("MULTI_TENANT", "");
    expect(shouldPauseTenantAutomation(idleFor(365 * DAY_MS), now)).toBe(false);
  });

  it("has no pause window until someone has returned from a pause", () => {
    expect(pauseWindowOf({ automationPausedFrom: null, automationResumedAt: null })).toBeNull();
  });

  it("includes the start of the pause and excludes the return", () => {
    const w = { from: idleFor(DAY_MS), until: now };
    expect(isInPauseWindow(w.from, w)).toBe(true);
    expect(isInPauseWindow(idleFor(1), w)).toBe(true);
    expect(isInPauseWindow(now, w)).toBe(false);
    expect(isInPauseWindow(idleFor(DAY_MS + 1), w)).toBe(false);
  });
});
