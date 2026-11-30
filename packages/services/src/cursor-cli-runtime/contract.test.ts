import { describe, expect, it } from "vitest";

import type { CursorCliCommandResult } from "./node.js";
import { createCursorCliRuntime } from "./node.js";
import { cursorCliRuntimeModule } from "./module.js";

const ok = (stdout: string): CursorCliCommandResult => ({
  exitCode: 0,
  stdout,
  stderr: "",
  timedOut: false,
});

describe("cursor-cli-runtime contract", () => {
  it("declares its module manifest", () => {
    expect(cursorCliRuntimeModule.id).toBe("cursor-cli-runtime");
    expect(cursorCliRuntimeModule.requires).toEqual(["services", "shared", "rpc"]);
  });

  it("reports a discovered CLI and a read-only catalog marked not-checked", async () => {
    const calls: string[][] = [];
    const runtime = createCursorCliRuntime({
      resolveCli: async () => ({
        found: true,
        path: "/opt/cursor/bin/cursor-agent",
        source: "path",
      }),
      runCommand: async (args) => {
        calls.push([...args]);
        return args.includes("--version")
          ? ok("cursor-agent 2026.11.1\n")
          : ok("composer-1 Composer 1\ngpt-5 GPT-5\n");
      },
    });

    await expect(runtime.getCliStatus()).resolves.toEqual({
      status: "available",
      version: "2026.11.1",
      executablePath: "/opt/cursor/bin/cursor-agent",
    });

    const catalog = await runtime.listModels();
    expect(catalog.status).toBe("available");
    if (catalog.status === "available") {
      expect(catalog.authentication).toBe("not-checked");
      expect(catalog.models.map((model) => model.modelId)).toEqual(["composer-1", "gpt-5"]);
      expect(catalog.models.every((model) => model.source === "cli")).toBe(true);
    }
    expect(calls).toEqual([
      ["/opt/cursor/bin/cursor-agent", "--version"],
      ["/opt/cursor/bin/cursor-agent", "models"],
    ]);
  });

  it("reports a missing CLI with the official install command", async () => {
    const runtime = createCursorCliRuntime({
      resolveCli: async () => ({ found: false, reason: "env-unset,not-found" }),
    });

    const status = await runtime.getCliStatus();
    expect(status).toMatchObject({ status: "missing", diagnostic: "env-unset,not-found" });
    if (status.status !== "available") {
      expect(status.installCommand).toContain("cursor.com/install");
    }
  });

  it("does not treat the installer exit code alone as success", async () => {
    const runtime = createCursorCliRuntime({
      // The installer "succeeds", but the binary still cannot be discovered.
      resolveCli: async () => ({ found: false, reason: "not-found" }),
      runCommand: async () => ok(""),
    });

    const result = await runtime.installCli();
    expect(result.status).toBe("failed");
    if (process.platform === "win32") {
      expect(result).toMatchObject({ diagnostic: "install-platform-unsupported" });
    } else {
      expect(result).toMatchObject({ diagnostic: "install-verification-failed" });
    }
  });
});
