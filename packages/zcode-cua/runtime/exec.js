/** Process helpers shared by platform backends. Never throws for a non-zero exit. */
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const DEFAULT_TIMEOUT_MS = 20_000;
const DEFAULT_MAX_BUFFER = 32 * 1024 * 1024;

export async function withScratchRaster(capture) {
  const directory = await mkdtemp(join(tmpdir(), "zcode-cua-raster-"));
  try {
    return await capture(join(directory, "frame.png"));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

export function run(command, args = [], options = {}) {
  const {
    input,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    env,
    cwd,
    signal,
    maxBuffer = DEFAULT_MAX_BUFFER,
    windowsHide = true,
  } = options;
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(command, args, {
        env: env ? { ...process.env, ...env } : process.env,
        cwd,
        windowsHide,
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (error) {
      resolve({
        code: null,
        stdout: "",
        stderr: "",
        error: error instanceof Error ? error.message : String(error),
        timedOut: false,
        aborted: false,
      });
      return;
    }
    const stdout = [];
    const stderr = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let settled = false;
    let timedOut = false;
    let aborted = false;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve(result);
    };
    const kill = () => {
      try {
        child.kill("SIGKILL");
      } catch {
        // The process already exited.
      }
    };
    const onAbort = () => {
      aborted = true;
      kill();
    };
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, timeoutMs);
    timer.unref?.();
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) onAbort();

    child.stdout.on("data", (chunk) => {
      if (stdoutBytes >= maxBuffer) return;
      stdoutBytes += chunk.length;
      stdout.push(chunk);
    });
    child.stderr.on("data", (chunk) => {
      if (stderrBytes >= maxBuffer) return;
      stderrBytes += chunk.length;
      stderr.push(chunk);
    });
    child.on("error", (error) => {
      finish({
        code: null,
        stdout: Buffer.concat(stdout).toString("utf8"),
        stderr: Buffer.concat(stderr).toString("utf8"),
        error: error.message,
        timedOut,
        aborted,
      });
    });
    child.on("close", (code) => {
      finish({
        code,
        stdout: Buffer.concat(stdout).toString("utf8"),
        stderr: Buffer.concat(stderr).toString("utf8"),
        timedOut,
        aborted,
      });
    });
    // 命令启动失败或取消时子进程会提前关掉 stdin；由 error/close 提供执行结果。
    child.stdin.on("error", () => undefined);
    if (input !== undefined && input !== null) child.stdin.end(input);
    else child.stdin.end();
  });
}

export function runPowerShell(script, options = {}) {
  const encoded = Buffer.from(script, "utf16le").toString("base64");
  return run(
    "powershell.exe",
    [
      "-NoProfile",
      "-NonInteractive",
      "-STA",
      "-ExecutionPolicy",
      "Bypass",
      "-EncodedCommand",
      encoded,
    ],
    options,
  );
}

export function runOsascript(script, options = {}) {
  return run("osascript", ["-l", "JavaScript", "-e", script], {
    timeoutMs: 20_000,
    ...options,
  });
}

export async function commandExists(command) {
  const probe =
    process.platform === "win32"
      ? await run("where.exe", [command], { timeoutMs: 5_000 })
      : await run("sh", ["-c", `command -v ${JSON.stringify(command)}`], { timeoutMs: 5_000 });
  return probe.code === 0 && probe.stdout.trim().length > 0;
}

export async function copyToClipboard(text) {
  if (process.platform === "darwin") {
    const result = await run("pbcopy", [], { input: text, timeoutMs: 5_000 });
    if (result.code !== 0) throw new Error(result.stderr || "pbcopy failed");
    return;
  }
  if (process.platform === "win32") {
    const result = await runPowerShell("$input | Set-Clipboard", {
      input: text,
      timeoutMs: 10_000,
    });
    if (result.code !== 0) throw new Error(result.stderr || "Set-Clipboard failed");
    return;
  }
  for (const [command, args] of [
    ["wl-copy", []],
    ["xclip", ["-selection", "clipboard"]],
    ["xsel", ["--clipboard", "--input"]],
  ]) {
    if (!(await commandExists(command))) continue;
    const result = await run(command, args, { input: text, timeoutMs: 5_000 });
    if (result.code === 0) return;
  }
  throw new Error("no clipboard tool found (install wl-clipboard, xclip or xsel)");
}
