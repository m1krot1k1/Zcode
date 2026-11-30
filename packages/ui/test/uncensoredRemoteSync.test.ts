import { describe, expect, it, vi } from "vitest";
import type { ZCodeUncensoredGetConfigResult } from "@zcode/shared";
import {
  runUncensoredSyncWithRetry,
  syncUncensoredSettingsToTarget,
  type UncensoredRemoteSyncOutcome,
} from "@/root/uncensoredRemoteSync.js";

const UNKNOWN = "\u0000";

function localConfig(): ZCodeUncensoredGetConfigResult {
  return {
    providers: [
      {
        id: "p1",
        name: "nano-gpt",
        apiUrl: "https://api.nano-gpt.com/api/v1/chat",
        apiKey: `sk${UNKNOWN}secret`,
        models: [{ id: "deepseek/x:thinking", enabled: true }],
      },
    ],
  };
}

function ports(overrides: {
  local?: ZCodeUncensoredGetConfigResult;
  target?: { providers: { name: string; models: { id: string }[] }[] };
}) {
  const writeTarget = vi.fn(async () => undefined);
  const refreshTarget = vi.fn(async () => undefined);
  return {
    writeTarget,
    refreshTarget,
    ports: {
      readLocal: async () => overrides.local ?? localConfig(),
      readTarget: async () => overrides.target ?? { providers: [] },
      writeTarget,
      refreshTarget,
    },
  };
}

describe("syncUncensoredSettingsToTarget", () => {
  it("переносит провайдеров с ключом и моделями в целевой Environment", async () => {
    const { ports: p, writeTarget, refreshTarget } = ports({});
    await expect(syncUncensoredSettingsToTarget(p)).resolves.toBe("synced");
    expect(writeTarget).toHaveBeenCalledWith({
      providers: [
        {
          id: "p1",
          name: "nano-gpt",
          apiUrl: "https://api.nano-gpt.com/api/v1/chat",
          apiKey: `sk${UNKNOWN}secret`,
          models: [{ id: "deepseek/x:thinking", enabled: true }],
        },
      ],
    });
    expect(refreshTarget).toHaveBeenCalledTimes(1);
  });

  it("не перезаписывает Environment, если набор провайдеров и моделей совпадает", async () => {
    const {
      ports: p,
      writeTarget,
      refreshTarget,
    } = ports({
      target: { providers: [{ name: "nano-gpt", models: [{ id: "deepseek/x:thinking" }] }] },
    });
    await expect(syncUncensoredSettingsToTarget(p)).resolves.toBe("unchanged");
    expect(writeTarget).not.toHaveBeenCalled();
    expect(refreshTarget).not.toHaveBeenCalled();
  });

  it("перезаписывает Environment, если у провайдера другой набор моделей", async () => {
    const { ports: p, writeTarget } = ports({
      target: { providers: [{ name: "nano-gpt", models: [{ id: "other" }] }] },
    });
    await expect(syncUncensoredSettingsToTarget(p)).resolves.toBe("synced");
    expect(writeTarget).toHaveBeenCalledTimes(1);
  });

  it("перезаписывает Environment, если там остался лишний провайдер", async () => {
    const { ports: p, writeTarget } = ports({
      target: {
        providers: [
          { name: "nano-gpt", models: [{ id: "deepseek/x:thinking" }] },
          { name: "stale", models: [] },
        ],
      },
    });
    await expect(syncUncensoredSettingsToTarget(p)).resolves.toBe("synced");
    expect(writeTarget).toHaveBeenCalledTimes(1);
  });

  it("ничего не пишет, если локальной конфигурации нет", async () => {
    const { ports: p, writeTarget } = ports({ local: { providers: [] } });
    await expect(syncUncensoredSettingsToTarget(p)).resolves.toBe("empty");
    expect(writeTarget).not.toHaveBeenCalled();
  });

  it("пробрасывает ошибку записи, не вызывая refresh", async () => {
    const { ports: p, refreshTarget } = ports({});
    p.writeTarget = vi.fn(async () => {
      throw new Error("remote unavailable");
    });
    await expect(syncUncensoredSettingsToTarget(p)).rejects.toThrow("remote unavailable");
    expect(refreshTarget).not.toHaveBeenCalled();
  });
});

describe("runUncensoredSyncWithRetry", () => {
  const disconnected = () =>
    Object.assign(new Error("ZCODE_REMOTE_WORKSPACE_DISCONNECTED"), {
      code: "ZCODE_REMOTE_WORKSPACE_DISCONNECTED",
    });

  it("повторяет синк после обрыва связи и затем завершается успешно", async () => {
    const sync = vi.fn(async (): Promise<UncensoredRemoteSyncOutcome> => "synced");
    sync.mockRejectedValueOnce(disconnected()).mockRejectedValueOnce(disconnected());
    const sleep = vi.fn(async () => undefined);
    const onRetry = vi.fn();

    const result = await runUncensoredSyncWithRetry({
      sync,
      isCancelled: () => false,
      isRetryable: (error) =>
        (error as { code?: string }).code === "ZCODE_REMOTE_WORKSPACE_DISCONNECTED",
      sleep,
      onRetry,
      delaysMs: [10, 20],
    });

    expect(result).toEqual({ status: "done", outcome: "synced" });
    expect(sync).toHaveBeenCalledTimes(3);
    expect(sleep).toHaveBeenNthCalledWith(1, 10);
    expect(sleep).toHaveBeenNthCalledWith(2, 20);
    expect(onRetry).toHaveBeenCalledTimes(2);
  });

  it("не повторяет неисправимую ошибку", async () => {
    const error = new Error("unsupported");
    const sync = vi.fn(async (): Promise<UncensoredRemoteSyncOutcome> => {
      throw error;
    });
    const sleep = vi.fn(async () => undefined);

    const result = await runUncensoredSyncWithRetry({
      sync,
      isCancelled: () => false,
      isRetryable: () => false,
      sleep,
      delaysMs: [10],
    });

    expect(result).toEqual({ status: "failed", error });
    expect(sync).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it("останавливается, если workspace закрыли до следующей попытки", async () => {
    const sync = vi.fn(async (): Promise<UncensoredRemoteSyncOutcome> => "synced");

    const result = await runUncensoredSyncWithRetry({
      sync,
      isCancelled: () => true,
      isRetryable: () => true,
      sleep: async () => undefined,
      delaysMs: [10],
    });

    expect(result).toEqual({ status: "cancelled" });
    expect(sync).not.toHaveBeenCalled();
  });

  it("исчерпывает бюджет повторов и отдаёт последнюю ошибку", async () => {
    const error = disconnected();
    const sync = vi.fn(async (): Promise<UncensoredRemoteSyncOutcome> => {
      throw error;
    });
    const sleep = vi.fn(async () => undefined);

    const result = await runUncensoredSyncWithRetry({
      sync,
      isCancelled: () => false,
      isRetryable: () => true,
      sleep,
      delaysMs: [1, 2],
    });

    expect(result).toEqual({ status: "failed", error });
    expect(sync).toHaveBeenCalledTimes(3);
    expect(sleep).toHaveBeenNthCalledWith(1, 1);
    expect(sleep).toHaveBeenNthCalledWith(2, 2);
  });
});
