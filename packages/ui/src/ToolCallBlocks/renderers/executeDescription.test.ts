import { describe, expect, it } from "vitest";
import { getExecuteDescription } from "./execute.js";

describe("getExecuteDescription", () => {
  it("reads and trims the Bash description", () => {
    expect(getExecuteDescription({ command: "ls", description: "  Смотрю файлы  " })).toBe(
      "Смотрю файлы",
    );
  });

  it("ignores missing, empty and non-string descriptions", () => {
    expect(getExecuteDescription({ command: "ls" })).toBeUndefined();
    expect(getExecuteDescription({ description: "   " })).toBeUndefined();
    expect(getExecuteDescription({ description: 42 })).toBeUndefined();
    expect(getExecuteDescription(null)).toBeUndefined();
    expect(getExecuteDescription("ls")).toBeUndefined();
    expect(getExecuteDescription(["ls"])).toBeUndefined();
  });
});
