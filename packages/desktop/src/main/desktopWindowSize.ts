import type { BrowserWindow, Rectangle } from "electron";
import type { AppSettings } from "@zcode/shared";

export const DEFAULT_DESKTOP_WINDOW_WIDTH = 1200;
export const DEFAULT_DESKTOP_WINDOW_HEIGHT = 800;
export const MIN_DESKTOP_WINDOW_WIDTH = 480;
export const MIN_DESKTOP_WINDOW_HEIGHT = 640;
const WINDOW_SIZE_PERSIST_DEBOUNCE_MS = 250;

export type DesktopWindowSize = NonNullable<AppSettings["desktopWindowSize"]>;

function clampDimension(value: number, minimum: number, available: number): number {
  const maximum = Math.max(minimum, Math.floor(available));
  return Math.min(Math.max(Math.floor(value), minimum), maximum);
}

export function resolveDesktopWindowSize(
  persisted: DesktopWindowSize | undefined,
  workAreaSize: Pick<Rectangle, "width" | "height">,
): DesktopWindowSize {
  const width = persisted?.width ?? DEFAULT_DESKTOP_WINDOW_WIDTH;
  const height = persisted?.height ?? DEFAULT_DESKTOP_WINDOW_HEIGHT;

  return {
    width: clampDimension(width, MIN_DESKTOP_WINDOW_WIDTH, workAreaSize.width),
    height: clampDimension(height, MIN_DESKTOP_WINDOW_HEIGHT, workAreaSize.height),
    maximized: persisted?.maximized ?? false,
  };
}

type WindowSizePersistenceTarget = Pick<
  BrowserWindow,
  "getNormalBounds" | "isDestroyed" | "isMaximized" | "on"
>;

/** What the window needs to be placed on screen: the clamped size plus an origin that keeps
 * the whole window inside the primary work area. */
export type DesktopWindowBounds = Pick<Rectangle, "x" | "y" | "width" | "height">;

/**
 * 计算主窗口创建时的位置与尺寸。
 *
 * 尺寸一直被夹到工作区（`resolveDesktopWindowSize`），位置从来没有：`desktopWindowSize`
 * 只存 width/height/maximized，构造参数里不传 x/y，于是落点由窗口管理器决定。本机
 * Cinnamon/X11 实测把窗口放到了 `x=2778`（屏宽 2560）——窗口完整创建、Host 就绪、会话都在，
 * 只是整块在屏幕右边缘之外，而应用内没有任何入口能把它拉回来，用户看到的就是「程序没启动」。
 *
 * 所以位置不再交给窗口管理器猜：按夹好的尺寸把窗口**居中**放到主工作区。居中而不是贴
 * 左上角，是因为大窗口（实测 1169x1350）贴角会把底边和右侧余量全堆到一个方向；居中在
 * 任何工作区尺寸下都留下对称的余量，且每次启动落点一致、可预测。多显示器下暂按主工作区
 * 放置——位置不作为用户偏好持久化，它只是每次启动的安全落点，不是记忆。
 */
export function resolveDesktopWindowBounds(
  persisted: DesktopWindowSize | undefined,
  primaryWorkArea: Rectangle,
): DesktopWindowBounds {
  const size = resolveDesktopWindowSize(persisted, primaryWorkArea);
  return {
    // 工作区可能比最小窗口还小（极端缩小的工作区），此时 origin 不得为负。
    x: Math.max(primaryWorkArea.x, primaryWorkArea.x + Math.round((primaryWorkArea.width - size.width) / 2)),
    y: Math.max(primaryWorkArea.y, primaryWorkArea.y + Math.round((primaryWorkArea.height - size.height) / 2)),
    width: size.width,
    height: size.height,
  };
}

export function attachDesktopWindowSizePersistence(
  win: WindowSizePersistenceTarget,
  save: (state: DesktopWindowSize) => Promise<void>,
  onSaveError: (error: unknown) => void = () => undefined,
): void {
  let resizeTimer: ReturnType<typeof setTimeout> | null = null;

  const persistCurrentState = (): void => {
    if (win.isDestroyed()) return;

    // 最大化窗口的当前 bounds 等于显示器工作区，直接持久化会覆盖用户最后一次
    // 手动调整的普通窗口尺寸。始终读取 normal bounds，并把 maximized 作为独立状态保存。
    const bounds = win.getNormalBounds();
    const state: DesktopWindowSize = {
      width: Math.max(MIN_DESKTOP_WINDOW_WIDTH, Math.floor(bounds.width)),
      height: Math.max(MIN_DESKTOP_WINDOW_HEIGHT, Math.floor(bounds.height)),
      maximized: win.isMaximized(),
    };
    void save(state).catch(onSaveError);
  };

  const clearResizeTimer = () => {
    if (resizeTimer === null) return;
    clearTimeout(resizeTimer);
    resizeTimer = null;
  };
  const persistImmediately = (): void => {
    clearResizeTimer();
    persistCurrentState();
  };

  win.on("resize", () => {
    // resize 在 Linux 和部分 Windows 窗口管理器中会随拖拽高频触发；只保存稳定后的尺寸，
    // 避免把与渲染帧同量级的写入堆进 setting.json 原子写队列。
    clearResizeTimer();
    resizeTimer = setTimeout(() => {
      resizeTimer = null;
      void persistCurrentState();
    }, WINDOW_SIZE_PERSIST_DEBOUNCE_MS);
  });
  win.on("maximize", () => void persistImmediately());
  win.on("unmaximize", () => void persistImmediately());
  // 退出屏障结束后 Electron 会再次触发 close；这里若启动异步设置写入，
  // 随后的 app.exit 可能在 releaseLock 完成前终止 Main，遗留 setting.json.lock。
  // close 只取消尚未触发的 resize 防抖，不再启动新的设置写入。
  win.on("close", clearResizeTimer);
}
