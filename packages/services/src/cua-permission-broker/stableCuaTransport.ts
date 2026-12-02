import { mintBrokerSocketPath } from "@zcode/zcode-cua/broker";

let stablePipeName: string | null = null;

export function getStableCuaPipeName(): string {
  stablePipeName ??= mintBrokerSocketPath({ env: process.env });
  return stablePipeName;
}
