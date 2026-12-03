import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_AGENT_IDLE_TIMEOUT_MS,
  resolveAgentIdleTimeoutMs,
} from "../src/zcode-agent/zcodeAgentServiceState.js";

describe("agent process idle reclaim", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("uses a 15 minute default for chat agents", () => {
    expect(resolveAgentIdleTimeoutMs()).toBe(DEFAULT_AGENT_IDLE_TIMEOUT_MS);
  });

  it("honors an explicit timeout", () => {
    expect(resolveAgentIdleTimeoutMs(60_000)).toBe(60_000);
  });

  it("disables reclaim on explicit zero", () => {
    expect(resolveAgentIdleTimeoutMs(0)).toBeUndefined();
  });

  it("reads the environment override", () => {
    vi.stubEnv("ZCODE_AGENT_IDLE_TIMEOUT_MS", "120000");
    expect(resolveAgentIdleTimeoutMs()).toBe(120_000);
  });
});
