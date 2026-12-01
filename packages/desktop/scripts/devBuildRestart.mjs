import { statSync } from "node:fs";

/**
 * 运行中的 Electron main/host/scheduler 会在运行时懒加载 out 下带内容哈希的 chunk。
 * tsup watch 每次源码变化都会重写产物：chunk 文件名随内容变化，旧文件被删除。
 * 此时仍在运行进程里的 `import()`（例如 SSH/远程连接用到的 @zcode/server/remote）
 * 会以 `Cannot find module ... imported from ...` (ERR_MODULE_NOT_FOUND) 失败，
 * 但进程本身不会退出：界面表现为连接远程 workspace 突然一直失败，直到手动重启应用。
 *
 * 修因：dev 运行器必须在任一构建目标完成后重启 Electron，让新进程只引用本次构建的
 * chunk；只等启动一次就够的假设在 watch 模式下不成立。
 */
export const ELECTRON_RESTART_MARKERS = Object.freeze([
  "out/.main-build-ready",
  "out/.host-build-ready",
  "out/.preload-build-ready",
  "out/.scheduler-build-ready",
]);

/** 标记文件的内容是时间戳，但 mtime+size 已足够判断"这次构建是否完成"。缺失记作 null。 */
export function readMarkerSignatures(paths, stat = statSync) {
  const signatures = new Map();
  for (const path of paths) {
    try {
      const stats = stat(path);
      signatures.set(path, `${stats.mtimeMs}:${stats.size}`);
    } catch {
      signatures.set(path, null);
    }
  }
  return signatures;
}

/** 返回两次快照之间新增/变化/消失的标记路径；顺序与传入路径一致。 */
export function changedMarkers(previous, next) {
  const changed = [];
  for (const [path, signature] of next) {
    if (previous.get(path) !== signature) changed.push(path);
  }
  return changed;
}

/**
 * 一次构建会依次写多个标记（main → host → preload → scheduler）。
 * 每次调用都重置计时器，确保最后一个标记落盘后再安静一段时间才真正重启，
 * 避免半程构建触发多次重启。
 */
export function createRestartScheduler({
  debounceMs = 800,
  onRestart,
  setTimeoutFn = setTimeout,
  clearTimeoutFn = clearTimeout,
}) {
  let timer;
  return {
    schedule() {
      if (timer !== undefined) clearTimeoutFn(timer);
      timer = setTimeoutFn(() => {
        timer = undefined;
        onRestart();
      }, debounceMs);
    },
    cancel() {
      if (timer === undefined) return;
      clearTimeoutFn(timer);
      timer = undefined;
    },
  };
}
