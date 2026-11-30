import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import test from "node:test";
import YAML from "yaml";

const workflowsDirectory = new URL("../../.github/workflows/", import.meta.url);

/** checks.yml 是唯一允许自动触发的门禁；其余工作流仍只在手动触发时运行。 */
const AUTO_TRIGGERED_WORKFLOW = "checks.yml";

test("checks gates PRs and dev/main pushes; other hosted workflows stay manual-only", async () => {
  const entries = await readdir(workflowsDirectory).catch((error) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  const workflowFiles = entries.filter((entry) => /\.ya?ml$/iu.test(entry)).sort();
  // 策略：只有 checks.yml 可以在 hosted runners 上自动运行（PR 与 dev/main push）。
  // 其余工作流保持 manual-only：Actions billing 不可用时，tag/push 不应产生失败的 hosted run。
  for (const file of workflowFiles) {
    const parsed = YAML.parse(await readFile(new URL(file, workflowsDirectory), "utf8"));
    const expected =
      file === AUTO_TRIGGERED_WORKFLOW
        ? ["pull_request", "push", "workflow_dispatch"]
        : ["workflow_dispatch"];
    assert.deepEqual(
      Object.keys(parsed.on ?? {}).sort(),
      expected,
      `${file}: неожиданный набор триггеров`,
    );
  }

  const checks = YAML.parse(
    await readFile(
      new URL(`../../.github/workflows/${AUTO_TRIGGERED_WORKFLOW}`, import.meta.url),
      "utf8",
    ),
  );
  assert.deepEqual(checks.on.pull_request.branches, ["dev", "main"]);
  assert.deepEqual(checks.on.push.branches, ["dev", "main"]);
  // 手动触发必须仍能跑 affected：只按 event_name 判定的 push/PR 二分会让 dispatch 全 skip。
  assert.equal(checks.jobs["unit-affected"].if, "github.event_name != 'push'");
  assert.equal(checks.jobs["unit-full"].if, "github.event_name == 'push'");
  assert.equal(checks.jobs.static.if, undefined);
  assert.equal(checks.on.workflow_dispatch.inputs.base_ref.default, "origin/dev");

  const staticCommands = checks.jobs.static.steps
    .map((step) => step.run)
    .filter(Boolean)
    .map((run) => run.trim());
  for (const command of [
    "pnpm typecheck",
    "pnpm lint",
    "pnpm architecture:check",
    "pnpm test:architecture",
    "pnpm knip",
    "node scripts/check-doc-links.mjs",
  ]) {
    assert.ok(staticCommands.includes(command), `static 缺少 ${command}`);
  }
  // fmt:check 暂时不进 CI：仓库还有大量未格式化文件，先保持门禁可复现。
  assert.ok(!staticCommands.some((command) => command.startsWith("pnpm fmt:check")));

  assert.ok(workflowFiles.includes("cross-platform-preview-release.yml"));
  const workflow = YAML.parse(
    await readFile(
      new URL("../../.github/workflows/cross-platform-preview-release.yml", import.meta.url),
      "utf8",
    ),
  );
  // Local macOS Preview releases create tags. A tag-triggered workflow would spawn failing
  // hosted runs while billing is unavailable, so cross-platform builds are manual-only.
  assert.equal(workflow.on.push, undefined);
  assert.deepEqual(workflow.on.workflow_dispatch.inputs.release_tag, {
    description: "Existing version tag to build and attach platform assets to",
    required: true,
    type: "string",
  });
  assert.deepEqual(Object.keys(workflow.on).sort(), ["workflow_dispatch"]);
  assert.equal(workflow.jobs.publish.permissions.contents, "write");
});
