#!/usr/bin/env node
// 文档链接闸门：docs/ 与根目录 *.md 中的相对链接必须指向真实存在的文件。
//
// 背景：文档拆分、目录改名后残留的相对链接不会让任何构建失败，却会把读者和
// 后续 agent 引向不存在的位置；等有人照着链接找文件时才发现，成本已经很高。
//
// 约定：
//   - 只检查 git 跟踪的 Markdown，避免扫描 node_modules 与构建产物；
//   - git 调用统一带 -c core.quotepath=false，否则中文/空格路径会被转义成
//     \346\226\207 形式，匹配文件系统时必然失败；
//   - 只认 [text](target) 形式；外部链接、纯锚点、站内绝对路径、模板占位符
//     以及代码块里的示例不检查；
//   - target#anchor 只校验文件本身，锚点是否存在不在本闸门范围内；
//   - 编辑器行号后缀（`file.ts:42`、`file.ts:L42`、`file.ts:42-58`）不是路径的
//     一部分，解析前先剥离；文档大量直接粘贴带行号的代码引用；
//   - 相对路径从「文件所在目录」解析；解析失败后再按仓库根解析一次，因为历史
//     审计与架构文档普遍把 `packages/...`、`docs/...` 写成仓库根相对路径；
//   - 上游文档镜像（docs/electron、docs/webdriverio）整体跳过：它们是从
//     第三方站点裁剪进来的，链接按上游站点路由书写，不指向本仓库文件；
//   - 历史审计报告引用的代码路径若已在后续阶段拆分/重命名，按「文件 + 目标」
//     精确登记在 HISTORICAL_REFERENCE_ALLOWLIST；不做目录级豁免，同一份报告里
//     新出现的断链仍会被拦下，登记项失效（不再命中）也会报错。
//
// 用法：node scripts/check-doc-links.mjs
// 退出码：0 全部有效；1 存在失效链接或失效的 allowlist 登记。

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** 第三方文档镜像：链接语义属于上游站点，不按本仓库文件校验。 */
const MIRRORED_DOC_PREFIXES = ["docs/electron/", "docs/webdriverio/"];

/**
 * 历史审计报告（docs/architecture/stage1..stage6）是当时代码树的快照。
 * 它们引用的代码路径在当前树中已不存在（后续阶段拆分/重命名，或报告指向从未
 * 以该文件名落地的目录入口），也没有可唯一替换的等价文件；逐个「文件 + 目标」
 * 登记，其余链接照常校验。
 * 新增条目必须有同样的证据：目标在当前树中不存在，且没有唯一等价文件可替换。
 */
const HISTORICAL_REFERENCE_ALLOWLIST = new Map([
  [
    "docs/architecture/stage1-forensic-audit-and-baseline.md",
    [
      // scanner/database/graphReads 已不存在；当前实现分布在 ast/、ranking/、
      // worker/ 与 graph/symbolGraphReads.ts。
      "packages/services/src/code-intelligence/scanner.ts:74",
      "packages/services/src/code-intelligence/scanner.ts:187",
      "packages/services/src/code-intelligence/scanner.ts:438",
      "packages/services/src/code-intelligence/database.ts:22",
      "packages/services/src/code-intelligence/database.ts:121",
      "packages/services/src/code-intelligence/graphReads.ts:79",
      "packages/services/src/code-intelligence/graphReads.ts:288",
    ],
  ],
  [
    "docs/architecture/stage2-comparative-oss-research.md",
    [
      // patch-apply.ts 已不存在；当前匹配与重缩进实现位于 diff-engine/。
      "../../apps/zcode-cli/packages/core/src/tool/patch-apply.ts#L11",
      "../../apps/zcode-cli/packages/core/src/tool/patch-apply.ts#L70",
    ],
  ],
  [
    "docs/architecture/stage3-target-architecture-and-specs.md",
    [
      // facade 目录没有 index.ts，当前公开入口是同级 browser-client/facade.ts。
      "../../apps/zcode-cli/packages/core/src/browser-client/facade/index.ts:1",
    ],
  ],
]);

/** Markdown 里最常见的内联链接；标签内的方括号与括号嵌套不在本闸门范围内。 */
const LINK_RE = /\[[^\]]*\]\(([^)]*)\)/g;
/** 代码围栏起始行：最多 3 个空格缩进，``` 或 ~~~ 至少 3 个。 */
const FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
/** 代码围栏结束行：同种字符、长度不小于起始行、后面不能再有信息串。 */
const FENCE_CLOSE_RE = /^ {0,3}(`{3,}|~{3,})\s*$/;

/**
 * 提取文件中所有内联链接，跳过围栏代码块与行内代码。
 * 返回的 line 从 1 开始，target 保留原始写法（便于报错时直接定位）。
 */
export function extractLinks(source) {
  const links = [];
  const lines = source.split(/\r?\n/);
  let fence = null;

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];

    if (fence) {
      const close = line.match(FENCE_CLOSE_RE);
      if (close && close[1][0] === fence.char && close[1].length >= fence.length) {
        fence = null;
      }
      continue;
    }

    const open = line.match(FENCE_OPEN_RE);
    if (open) {
      fence = { char: open[1][0], length: open[1].length };
      continue;
    }

    // 行内代码里的 [x](y) 只是示例，按 CommonMark 不应算链接。
    const withoutInlineCode = line.replace(/`[^`]*`/g, "");
    for (const match of withoutInlineCode.matchAll(LINK_RE)) {
      links.push({ line: index + 1, target: match[1].trim() });
    }
  }

  return links;
}

/** 编辑器行号后缀：`file.ts:42`、`file.ts:L42`、`file.ts:42-58`。 */
const LINE_SUFFIX_RE = /:(?:L?\d+)(?:-L?\d+)?$/;

/**
 * 把链接目标收敛成「相对文件路径」；不需要检查的链接返回 null。
 * 外部协议、纯锚点、站内绝对路径、模板占位符都在这里被过滤掉。
 */
export function toRelativePath(rawTarget) {
  let target = rawTarget.trim();
  if (!target) return null;

  if (target.startsWith("<")) {
    // CommonMark 允许用尖括号包裹带空格的路径。
    const end = target.indexOf(">");
    if (end > 0) target = target.slice(1, end);
  } else {
    // 去掉 "title" / 'title' 形式的后缀标题。
    const withTitle = target.match(/^(\S+)\s+["'(].*$/);
    if (withTitle) target = withTitle[1];
  }

  if (!target || target.startsWith("#")) return null;
  // http: / https: / mailto: / tel: / file: 等一律按外部链接处理。
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(target)) return null;
  // 以 / 开头的是站点绝对路径，不对应仓库内文件。
  if (target.startsWith("/")) return null;
  // {{var}}、${var} 之类是模板占位符，无法静态校验。
  if (target.includes("{{") || target.includes("${")) return null;

  const withoutFragment = target.split("#")[0];
  const withoutQuery = withoutFragment.split("?")[0];
  if (!withoutQuery) return null;

  let decoded;
  try {
    decoded = decodeURIComponent(withoutQuery);
  } catch {
    // 非法百分号编码保持原样，让存在性检查给出结论。
    decoded = withoutQuery;
  }

  // 文档常把编辑器里的 `path:line` 直接粘进链接；行号不是路径的一部分。
  return decoded.replace(LINE_SUFFIX_RE, "");
}

/** 仓库根目录；从子目录调用也能正确解析。 */
function gitRoot() {
  return execFileSync("git", ["rev-parse", "--show-toplevel"], {
    encoding: "utf8",
  }).trim();
}

/** 用 NUL 分隔读取跟踪文件，避免空格与换行文件名被拆开。 */
function listTrackedMarkdown(root) {
  const stdout = execFileSync("git", ["-c", "core.quotepath=false", "ls-files", "-z", "*.md"], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  return stdout.split("\0").filter(Boolean);
}

/** 只检查 docs/ 与仓库根目录下的 Markdown。 */
export function inScope(file) {
  if (!file.includes("/") || file.startsWith("docs/")) {
    return !MIRRORED_DOC_PREFIXES.some((prefix) => file.startsWith(prefix));
  }
  return false;
}

/**
 * 链接目标是否存在。
 *
 * 先按 Markdown 语义从文档所在目录解析；失败后再按仓库根解析一次。历史审计与
 * 架构文档普遍把 `packages/...`、`docs/...` 写成仓库根相对路径，而按文档目录
 * 解析会得到 `docs/architecture/packages/...` 这种必然不存在的路径。
 * 允许回退的前提是目标没有用 `..` 逃出仓库，避免把仓库外路径误判为根相对。
 */
function targetExists(root, absoluteFile, relative) {
  if (existsSync(resolve(dirname(absoluteFile), relative))) return true;
  if (relative === ".." || relative.startsWith("../")) return false;
  return existsSync(resolve(root, relative));
}

/** 把 allowlist 展开成「文件 -> 目标集合」，命中记录由 main 维护。 */
function createAllowlist(entries) {
  const byFile = new Map();
  for (const [file, targets] of entries) {
    byFile.set(file, new Set(targets));
  }
  return byFile;
}

function main() {
  const root = gitRoot();
  const files = listTrackedMarkdown(root).filter(inScope);
  const broken = [];
  const allowlist = createAllowlist(HISTORICAL_REFERENCE_ALLOWLIST);
  const usedAllowlist = new Set();
  let checked = 0;
  let suppressed = 0;

  for (const file of files) {
    const absolute = resolve(root, file);
    const source = readFileSync(absolute, "utf8");
    for (const link of extractLinks(source)) {
      const relative = toRelativePath(link.target);
      if (!relative) continue;
      checked += 1;
      if (targetExists(root, absolute, relative)) continue;
      if (allowlist.get(file)?.has(link.target)) {
        usedAllowlist.add(`${file}\u0000${link.target}`);
        suppressed += 1;
        continue;
      }
      broken.push({ file, line: link.line, target: link.target });
    }
  }

  // 登记项失效说明引用被改写、文档被移动或目标文件回来了：三种情况都该清理登记，
  // 否则 allowlist 会逐渐变成无人复核的静默豁免。只检查本次扫描到的文档：
  // 校验脚本也会在只含少量文件的测试仓库里运行，不能凭「文件不在」判断登记失效。
  const scanned = new Set(files);
  const staleAllowlist = [];
  for (const [file, targets] of allowlist) {
    if (!scanned.has(file)) continue;
    for (const target of targets) {
      if (!usedAllowlist.has(`${file}\u0000${target}`)) staleAllowlist.push({ file, target });
    }
  }

  for (const item of broken) {
    console.error(`${item.file}:${item.line} -> ${item.target}`);
  }
  for (const item of staleAllowlist) {
    console.error(`[doc-links] allowlist 条目已不再命中：${item.file} -> ${item.target}`);
  }

  if (broken.length > 0 || staleAllowlist.length > 0) {
    const parts = [];
    if (broken.length > 0) parts.push(`${broken.length} 处失效链接`);
    if (staleAllowlist.length > 0) parts.push(`${staleAllowlist.length} 条失效 allowlist 登记`);
    console.error(
      `[doc-links] ${parts.join("、")}（已检查 ${checked} 条相对链接，${files.length} 个文件）`,
    );
    process.exitCode = 1;
    return;
  }

  const suppressedNote = suppressed > 0 ? `，历史引用豁免 ${suppressed} 条` : "";
  console.log(
    `[doc-links] OK：${files.length} 个文件、${checked} 条相对链接全部有效${suppressedNote}`,
  );
}

const invokedDirectly =
  process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) main();
