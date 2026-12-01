import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  ELECTRON_RESTART_MARKERS,
  changedMarkers,
  createRestartScheduler,
  readMarkerSignatures,
} from "../scripts/devBuildRestart.mjs";

const tempRoots: string[] = [];
const devScriptPath = resolve(import.meta.dirname, "../scripts/dev.mjs");

async function createTempRoot() {
  const root = await mkdtemp(join(tmpdir(), "zcode-dev-restart-"));
  tempRoots.push(root);
  return root;
}

afterEach(async () => {
  await Promise.all(tempRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("dev build restart markers", () => {
  it("覆盖 main/host/preload/scheduler 四个 tsup 目标", () => {
    expect(ELECTRON_RESTART_MARKERS).toEqual([
      "out/.main-build-ready",
      "out/.host-build-ready",
      "out/.preload-build-ready",
      "out/.scheduler-build-ready",
    ]);
  });

  it("缺失的标记记为 null，存在的标记用 mtime+size 区分", async () => {
    const root = await createTempRoot();
    const first = join(root, "out/.main-build-ready");
    const second = join(root, "out/.host-build-ready");
    await mkdir(join(root, "out"), { recursive: true });
    await writeFile(first, "2026-12-01T00:00:00.000Z\n", "utf8");

    const signatures = readMarkerSignatures([first, second]);
    expect(signatures.get(first)).toMatch(/^\d+(\.\d+)?:\d+$/u);
    expect(signatures.get(second)).toBeNull();
  });

  it("同一批产物不变时不触发重启", async () => {
    const root = await createTempRoot();
    const marker = join(root, "marker");
    await writeFile(marker, "1", "utf8");

    const before = readMarkerSignatures([marker]);
    const after = readMarkerSignatures([marker]);
    expect(changedMarkers(before, after)).toEqual([]);
  });

  it("产物被重写、出现或消失时都能识别", async () => {
    const root = await createTempRoot();
    const rewritten = join(root, "rewritten");
    const appearing = join(root, "appearing");
    await writeFile(rewritten, "1", "utf8");

    const before = readMarkerSignatures([rewritten, appearing]);
    await writeFile(rewritten, "2", "utf8");
    await utimes(rewritten, new Date(), new Date(2030, 0, 1));
    await writeFile(appearing, "1", "utf8");

    const changed = changedMarkers(before, readMarkerSignatures([rewritten, appearing]));
    expect(changed).toEqual([rewritten, appearing]);

    const vanished = changedMarkers(
      readMarkerSignatures([rewritten, appearing]),
      readMarkerSignatures([rewritten]),
    );
    expect(vanished).toEqual([]);
    const removedFromDisk = readMarkerSignatures([rewritten, appearing]);
    await rm(appearing);
    expect(changedMarkers(removedFromDisk, readMarkerSignatures([rewritten, appearing]))).toEqual([
      appearing,
    ]);
  });

  it("一次构建连续写多个标记只重启一次（防抖）", () => {
    const timers = new Map<number, () => void>();
    let nextId = 1;
    let restarts = 0;
    const scheduler = createRestartScheduler({
      debounceMs: 10,
      onRestart: () => {
        restarts += 1;
      },
      setTimeoutFn: ((fn: () => void) => {
        const id = nextId++;
        timers.set(id, fn);
        return id;
      }) as unknown as typeof setTimeout,
      clearTimeoutFn: ((id: number) => {
        timers.delete(id);
      }) as unknown as typeof clearTimeout,
    });

    scheduler.schedule();
    scheduler.schedule();
    scheduler.schedule();
    expect(timers.size).toBe(1);

    const [fireId, fire] = [...timers.entries()][0] ?? [];
    timers.delete(fireId as number);
    fire?.();
    expect(restarts).toBe(1);

    scheduler.schedule();
    scheduler.cancel();
    expect(timers.size).toBe(0);
    expect(restarts).toBe(1);
  });

  it("dev 运行器必须使用这套重启逻辑", () => {
    const source = readFileSync(devScriptPath, "utf8");
    expect(source).toContain("ELECTRON_RESTART_MARKERS");
    expect(source).toContain("changedMarkers(");
    expect(source).toContain("restartElectron()");
  });
});
