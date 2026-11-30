/**
 * cua-runtime 模块清单（architecture-governance managed 模块）。
 * 层：adapters。runtime 保持纯 JS，契约与测试位于同级 contract/。
 * 修改 requires 时同步更新 architecture-policy.yaml（检查器会校验两者一致）。
 */
export const cuaRuntimeModule = {
  id: "cua-runtime",
  requires: [],
  provides: ["cua-runtime"],
  publicEntrypoints: ["index.js", "runtime/index.js", "contract/contract.ts"],
} as const;
