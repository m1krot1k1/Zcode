import { afterEach, describe, expect, it, vi } from "vitest";
import {
  attachDesktopWindowSizePersistence,
  resolveDesktopWindowBounds,
  resolveDesktopWindowSize,
} from "../src/main/desktopWindowSize.js";

describe("desktopWindowSize", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("falls back to the default size when persisted state is absent", () => {
    expect(resolveDesktopWindowSize(undefined, { width: 1920, height: 1040 })).toEqual({
      width: 1200,
      height: 800,
      maximized: false,
    });
  });

  it("restores a valid normal size", () => {
    expect(
      resolveDesktopWindowSize(
        { width: 1440, height: 900, maximized: true },
        { width: 1920, height: 1040 },
      ),
    ).toEqual({ width: 1440, height: 900, maximized: true });
  });

  it("clamps a persisted size to the current display work area", () => {
    expect(
      resolveDesktopWindowSize(
        { width: 2560, height: 1440, maximized: false },
        { width: 1366, height: 728 },
      ),
    ).toEqual({ width: 1366, height: 728, maximized: false });
  });

  it("persists normal bounds separately from maximized state", async () => {
    vi.useFakeTimers();
    const listeners = new Map<string, () => void>();
    const save = vi.fn(async () => undefined);
    const win = {
      isDestroyed: vi.fn(() => false),
      isMaximized: vi.fn(() => false),
      getNormalBounds: vi.fn(() => ({ x: 20, y: 30, width: 1380, height: 860 })),
      on: vi.fn((event: string, listener: () => void) => listeners.set(event, listener)),
    };

    attachDesktopWindowSizePersistence(win, save);
    listeners.get("resize")?.();
    expect(save).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(249);
    expect(save).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await Promise.resolve();
    expect(save).toHaveBeenLastCalledWith({ width: 1380, height: 860, maximized: false });

    win.isMaximized.mockReturnValue(true);
    listeners.get("maximize")?.();
    await Promise.resolve();
    expect(save).toHaveBeenLastCalledWith({ width: 1380, height: 860, maximized: true });

    win.isMaximized.mockReturnValue(false);
    listeners.get("unmaximize")?.();
    await Promise.resolve();
    expect(save).toHaveBeenLastCalledWith({ width: 1380, height: 860, maximized: false });
  });

  it("cancels a pending resize write when the window closes", async () => {
    vi.useFakeTimers();
    const listeners = new Map<string, () => void>();
    const save = vi.fn(async () => undefined);
    const win = {
      isDestroyed: vi.fn(() => false),
      isMaximized: vi.fn(() => false),
      getNormalBounds: vi.fn(() => ({ x: 0, y: 0, width: 1320, height: 840 })),
      on: vi.fn((event: string, listener: () => void) => listeners.set(event, listener)),
    };

    attachDesktopWindowSizePersistence(win, save);
    listeners.get("resize")?.();
    listeners.get("close")?.();
    await vi.advanceTimersByTimeAsync(251);

    expect(listeners.has("close")).toBe(true);
    expect(save).not.toHaveBeenCalled();
  });

  // Регрессия «программа не запустилась»: на Cinnamon/X11 окно создавалось на x=2778 при
  // ширине экрана 2560 — целиком видимое и целиком за экраном. Эти кейсы падают на старой
  // реализации, которая вообще не задавала origin и отдавала落点窗口管理器.
  describe("resolveDesktopWindowBounds", () => {
    const primary = { x: 0, y: 0, width: 2560, height: 1400 };

    it("centres the window horizontally in the work area", () => {
      const bounds = resolveDesktopWindowBounds({ width: 1169, height: 1350, maximized: false }, primary);
      expect(bounds.width).toBe(1169);
      expect(bounds.height).toBe(1350);
      // 居中：(2560-1169)/2 = 695.5 -> 696；(1400-1350)/2 = 25。
      expect(bounds.x).toBe(696);
      expect(bounds.y).toBe(25);
    });

    it("always keeps the whole window inside the work area", () => {
      for (const size of [
        { width: 1169, height: 1350 },
        { width: 1200, height: 800 },
        { width: 2560, height: 1400 },
        { width: 480, height: 640 },
      ]) {
        const bounds = resolveDesktopWindowBounds({ ...size, maximized: false }, primary);
        expect(bounds.x).toBeGreaterThanOrEqual(0);
        expect(bounds.y).toBeGreaterThanOrEqual(0);
        expect(bounds.x + bounds.width).toBeLessThanOrEqual(primary.width);
        expect(bounds.y + bounds.height).toBeLessThanOrEqual(primary.height);
      }
    });

    it("never returns a negative origin on a work area smaller than the minimum window", () => {
      const tiny = { x: 0, y: 0, width: 400, height: 500 };
      const bounds = resolveDesktopWindowBounds({ width: 1200, height: 800, maximized: false }, tiny);
      expect(bounds.x).toBeGreaterThanOrEqual(0);
      expect(bounds.y).toBeGreaterThanOrEqual(0);
    });

    it("honours a non-zero work-area origin (multi-monitor primary)", () => {
      const offset = { x: 1920, y: 0, width: 1920, height: 1080 };
      const bounds = resolveDesktopWindowBounds({ width: 1200, height: 800, maximized: false }, offset);
      expect(bounds.x).toBeGreaterThanOrEqual(offset.x);
      expect(bounds.x + bounds.width).toBeLessThanOrEqual(offset.x + offset.width);
    });

    it("is deterministic: the same persisted size always lands in the same place", () => {
      const size = { width: 1169, height: 1350, maximized: false };
      expect(resolveDesktopWindowBounds(size, primary)).toEqual(resolveDesktopWindowBounds(size, primary));
    });
  });
});
