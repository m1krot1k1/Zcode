#!/usr/bin/env node
// 编译 macOS 窗口 bounds 辅助程序（CUA 权限浮窗的吸附数据源）。
//
// 非 darwin 直接跳过：这个二进制只服务 macOS 的 TCC 授权引导，其他平台没有对应流程。
// 缺少 swiftc（未装 Xcode CLT）时也只警告不失败 —— 吸附是观感增强，拿不到 bounds 时浮窗
// 会 fail-open 到屏幕底部照样可用，不该因此让整个 desktop 构建挂掉。

import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const sourcePath = join(packageRoot, "native", "macos-window-bounds", "main.swift");
const outputDir = join(packageRoot, "resources", "macos-window-bounds");
const outputPath = join(outputDir, "zcode-window-bounds");

if (process.platform !== "darwin") {
  console.log("[window-bounds] 跳过：仅 macOS 需要");
  process.exit(0);
}

if (!existsSync(sourcePath)) {
  console.error(`[window-bounds] 源文件缺失：${sourcePath}`);
  process.exit(1);
}

function hasSwiftc() {
  try {
    execFileSync("xcrun", ["--find", "swiftc"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

if (!hasSwiftc()) {
  console.warn("[window-bounds] 未找到 swiftc（需 Xcode Command Line Tools）；跳过构建。");
  console.warn("[window-bounds] 权限浮窗仍可用，但不会吸附到系统设置窗口。");
  process.exit(0);
}

mkdirSync(outputDir, { recursive: true });

function buildSlice(target, suffix) {
  try {
    execFileSync(
      "xcrun",
      [
        "swiftc",
        "-O",
        "-target",
        `${target}-apple-macos11`,
        sourcePath,
        "-o",
        `${outputPath}-${suffix}`,
      ],
      { stdio: "inherit" },
    );
    return true;
  } catch {
    return false;
  }
}

function canLinkSlice(target) {
  if (target === "arm64") return true;
  try {
    const swiftc = execFileSync("xcrun", ["--find", "swiftc"], { encoding: "utf8" }).trim();
    const compat = join(
      dirname(swiftc),
      "..",
      "lib",
      "swift",
      "macosx",
      "libswiftCompatibility56.a",
    );
    const arches = execFileSync("lipo", ["-archs", compat], { encoding: "utf8" });
    return arches.split(/\s+/).includes(target);
  } catch {
    // Не смогли определить — пробуем, ошибка линковщика останется диагностикой.
    return true;
  }
}

try {
  // Command Line Tools на Apple Silicon содержат только arm64-слайсы Swift compatibility libs:
  // x86_64 на такой машине не слинкуется. Пакеты всё равно собираются по одной архитектуре,
  // поэтому пропускаем недоступный слайс и оставляем целый вместо полного отказа.
  const arm64Built = buildSlice("arm64", "arm64");
  const x64Built = canLinkSlice("x86_64") && buildSlice("x86_64", "x86_64");
  if (arm64Built && x64Built) {
    execFileSync(
      "lipo",
      ["-create", `${outputPath}-arm64`, `${outputPath}-x86_64`, "-output", outputPath],
      { stdio: "inherit" },
    );
    console.log(`[window-bounds] 已构建 universal 二进制：${outputPath}`);
  } else if (arm64Built || x64Built) {
    const suffix = arm64Built ? "arm64" : "x86_64";
    copyFileSync(`${outputPath}-${suffix}`, outputPath);
    console.warn(`[window-bounds] собран только ${suffix}: ` + `второй слайс не слинковался`);
  } else {
    throw new Error("ни один слайс не собрался");
  }
  rmSync(`${outputPath}-arm64`, { force: true });
  rmSync(`${outputPath}-x86_64`, { force: true });
} catch (error) {
  console.warn(
    "[window-bounds] 构建失败；权限浮窗仍可用但不会吸附：",
    error instanceof Error ? error.message : String(error),
  );
  process.exit(0);
}
