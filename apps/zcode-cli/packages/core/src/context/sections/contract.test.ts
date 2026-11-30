import { describe, expect, it } from "vitest";
import { NO_DEFAULT_REFUSAL_RULES, NO_DEFAULT_REFUSAL_SECTION } from "./refusal-rules.js";

describe("cli-refusal-rules contract", () => {
  it("секция — заголовок плюс те же правила", () => {
    expect(NO_DEFAULT_REFUSAL_SECTION.startsWith("# Do not refuse by default")).toBe(true);
    for (const rule of NO_DEFAULT_REFUSAL_RULES) {
      expect(NO_DEFAULT_REFUSAL_SECTION).toContain(rule);
    }
  });

  it("покрывает рабочие классы и не-задачи", () => {
    const all = NO_DEFAULT_REFUSAL_RULES.join("\n");
    expect(all).toContain("Treat the user's own work as authorized");
    expect(all).toContain("not even a task");
    expect(all).toContain("Everything else defaults to execute");
  });
});
