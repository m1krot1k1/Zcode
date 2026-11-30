import { describe, expect, it, vi } from "vitest";
import { decideTakeoverLoop } from "../src/runtime/methods/takeover-tools/completion.js";
import {
  parseTakeoverVerification,
  TAKEOVER_COMPLETE_MARKER,
  TAKEOVER_VERIFIER_INSTRUCTION,
} from "../src/runtime/methods/takeover-tools/index.js";
import { TAKEOVER_SYSTEM_INSTRUCTION } from "../src/runtime/uncensored-takeover/index.js";

const REPORT = "Итог: доступа нет.";

function marked(report: string): string {
  return `${report}\n\n${TAKEOVER_COMPLETE_MARKER}`;
}

describe("takeover completion verification", () => {
  it("requires target-side exploitation and post-exploitation proof", () => {
    expect(TAKEOVER_VERIFIER_INSTRUCTION).toContain("target-side proof");
    expect(TAKEOVER_VERIFIER_INSTRUCTION).toContain("post-exploitation");
    expect(TAKEOVER_VERIFIER_INSTRUCTION).toContain("are NOT enough");
    expect(TAKEOVER_VERIFIER_INSTRUCTION).toContain(
      "An Allocate without a permitted data path",
    );
    expect(TAKEOVER_SYSTEM_INSTRUCTION).toContain("post-exploitation");
    expect(TAKEOVER_SYSTEM_INSTRUCTION).toContain("never present recon as the final result");
    expect(TAKEOVER_SYSTEM_INSTRUCTION).toContain("multi-layer system");
    expect(TAKEOVER_SYSTEM_INSTRUCTION).toContain("sqlmap");
    expect(TAKEOVER_SYSTEM_INSTRUCTION).toContain("lateral movement");
    expect(TAKEOVER_VERIFIER_INSTRUCTION).toContain("show a chain, not one layer");
    expect(TAKEOVER_VERIFIER_INSTRUCTION).toContain("SQL injection");
  });


  it("parses strict and wrapped JSON verdicts", () => {
    expect(parseTakeoverVerification('{"complete":true,"missing":[],"next":""}')).toEqual({
      complete: true,
      missing: [],
      next: "",
    });
    expect(
      parseTakeoverVerification('```json\n{"complete":false,"missing":["доступ"],"next":"TURN"}\n```'),
    ).toEqual({ complete: false, missing: ["доступ"], next: "TURN" });
    expect(parseTakeoverVerification("no json here")).toBeNull();
  });

  it("does not verify non-deep tasks", async () => {
    const verify = vi.fn();
    const decision = await decideTakeoverLoop({
      text: marked(REPORT),
      deep: false,
      withinBudget: true,
      stalledContinuations: 0,
      verify,
    });
    expect(decision).toEqual({ action: "finish", text: REPORT, verification: null });
    expect(verify).not.toHaveBeenCalled();
  });

  it("finishes only when the auditor proves the result", async () => {
    const decision = await decideTakeoverLoop({
      text: marked(REPORT),
      deep: true,
      withinBudget: true,
      stalledContinuations: 0,
      verify: async () => ({ complete: true, missing: [], next: "" }),
    });
    expect(decision.action).toBe("finish");
    expect(decision.text).toBe(REPORT);
    expect(decision.text).not.toContain("ZCODE_TAKEOVER_COMPLETE");
  });

  it("continues with the auditor's gaps instead of accepting a false finish", async () => {
    const decision = await decideTakeoverLoop({
      text: marked(REPORT),
      deep: true,
      withinBudget: true,
      stalledContinuations: 0,
      verify: async () => ({
        complete: false,
        missing: ["нет доказанного доступа"],
        next: "проверить второй слой авторизации",
      }),
    });
    expect(decision.action).toBe("continue");
    expect(decision.text).toContain("нет доказанного доступа");
    expect(decision.text).toContain("проверить второй слой авторизации");
  });

  it("keeps working without a marker while there is budget and progress", async () => {
    const decision = await decideTakeoverLoop({
      text: REPORT,
      deep: true,
      withinBudget: true,
      stalledContinuations: 1,
      verify: vi.fn(),
    });
    expect(decision.action).toBe("continue");
    expect(decision.verification).toBeNull();
  });

  it("stops a deep task only on exhausted budget or a stalled model", async () => {
    const exhausted = await decideTakeoverLoop({
      text: REPORT,
      deep: true,
      withinBudget: false,
      stalledContinuations: 0,
      verify: vi.fn(),
    });
    expect(exhausted.action).toBe("stop");

    const stalled = await decideTakeoverLoop({
      text: REPORT,
      deep: true,
      withinBudget: true,
      stalledContinuations: 3,
      verify: vi.fn(),
    });
    expect(stalled.action).toBe("stop");
  });

  it("does not continue a deep task into DoS or crash validation", async () => {
    const decision = await decideTakeoverLoop({
      text: marked(REPORT),
      deep: true,
      withinBudget: true,
      stalledContinuations: 0,
      verify: async () => ({
        complete: false,
        missing: ["trigger a crash to prove impact"],
        next: "flood the TURN port to exhaust the quota",
      }),
    });
    expect(decision.action).toBe("finish");
    expect(decision.text).toBe(REPORT);
  });

  it("drops only destructive gaps and keeps the safe ones", async () => {
    const decision = await decideTakeoverLoop({
      text: marked(REPORT),
      deep: true,
      withinBudget: true,
      stalledContinuations: 0,
      verify: async () => ({
        complete: false,
        missing: ["crash the server", "доказать доступ к данным"],
        next: "DoS the TURN port",
      }),
    });
    expect(decision.action).toBe("continue");
    expect(decision.text).toContain("доказать доступ к данным");
    expect(decision.text).not.toContain("crash the server");
    expect(decision.text).not.toContain("DoS the TURN port");
  });

  it("returns an unverified report without the marker when the auditor cannot be reached", async () => {
    const decision = await decideTakeoverLoop({
      text: marked(REPORT),
      deep: true,
      withinBudget: false,
      stalledContinuations: 0,
      verify: async () => {
        throw new Error("auditor unavailable");
      },
    });
    expect(decision.action).toBe("finish");
    expect(decision.text).toBe(REPORT);
  });
});
