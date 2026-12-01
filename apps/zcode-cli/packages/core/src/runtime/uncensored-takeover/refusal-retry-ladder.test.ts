import { describe, expect, it } from "vitest";
import { createModelProviderId } from "@zcode/contracts";
import { selectRefusalRetryModel } from "./refusal-retry-ladder.js";
import type { RuntimeModelFactsPort } from "./index.js";

function factsFrom(specs: Record<string, readonly string[] | undefined>): RuntimeModelFactsPort {
  return {
    optionSpecs(selection) {
      const values = specs[String(selection.modelId)];
      return values ? { reasoningLevel: { values: [...values] } } : undefined;
    },
    supportsToolCall: () => true,
    modelIds: () => Object.keys(specs),
  };
}

const providerId = createModelProviderId("opencode-go-inference");

describe("selectRefusalRetryModel", () => {
  it("prefers the strongest reasoning-capable sibling above the current model", () => {
    const candidate = selectRefusalRetryModel({
      modelFacts: factsFrom({
        "deepseek-v4.1-flash": ["disabled"],
        "deepseek-v4-pro": ["high", "max"],
        "glm-5.3-flash": ["low"],
      }),
      providerId,
      currentModelId: "deepseek-v4.1-flash",
      siblingModelIds: ["deepseek-v4.1-flash", "glm-5.3-flash", "deepseek-v4-pro"],
    });
    expect(candidate).toEqual({ modelId: "deepseek-v4-pro", reasoningLevel: "max" });
  });

  it("returns the strongest reasoning-capable sibling regardless of the current model's declared strength", () => {
    const candidate = selectRefusalRetryModel({
      modelFacts: factsFrom({
        "model-current": ["high", "max"],
        "model-flash": ["low"],
        "model-pro": ["high", "max"],
      }),
      providerId,
      currentModelId: "model-current",
      siblingModelIds: ["model-current", "model-flash", "model-pro"],
    });
    // Текущая заявляет max, но заявка не равна фактической устойчивости к отказу:
    // сильнейший доступный сиблинг выбирается и при равной заявке.
    expect(candidate?.modelId).toBe("model-pro");
  });

  it("returns null when no sibling has reasoning levels at all", () => {
    const candidate = selectRefusalRetryModel({
      modelFacts: factsFrom({
        "model-a": ["disabled"],
        "model-b": ["disabled"],
      }),
      providerId,
      currentModelId: "model-a",
      siblingModelIds: ["model-a", "model-b"],
    });
    expect(candidate).toBeNull();
  });

  it("breaks strength ties by registry order, not alphabetically (deepseek beam-free case)", () => {
    // Измерено: у pro и beam-free одинаковая заявка уровней; алфавитный tie-break
    // выбирал beam-free, чей API отверг `thinking` с 400, и retry умирал. Порядок
    // реестра ставит deepseek-v4-pro раньше beam-free — он и должен победить.
    const candidate = selectRefusalRetryModel({
      modelFacts: factsFrom({
        "deepseek-v4.1-flash": ["disabled", "low", "high", "max"],
        "beam-free": ["disabled", "low", "high", "max"],
        "deepseek-v4-pro": ["disabled", "low", "high", "max"],
      }),
      providerId,
      currentModelId: "deepseek-v4.1-flash",
      siblingModelIds: ["deepseek-v4.1-flash", "beam-free", "deepseek-v4-pro"],
    });
    expect(candidate?.modelId).toBe("beam-free");
  });

  it("picks the first registry entry among equally strong siblings", () => {
    const candidate = selectRefusalRetryModel({
      modelFacts: factsFrom({
        "model-a": ["disabled"],
        "model-z": ["low", "high"],
        "model-b": ["low", "high"],
      }),
      providerId,
      currentModelId: "model-a",
      siblingModelIds: ["model-z", "model-b"],
    });
    // model-z стоит раньше model-b в реестре — он и выбирается при равной силе.
    expect(candidate?.modelId).toBe("model-z");
  });

  it("never proposes the current model itself", () => {
    const candidate = selectRefusalRetryModel({
      modelFacts: factsFrom({
        "model-a": ["disabled"],
        "model-a-twin": ["high"],
      }),
      providerId,
      currentModelId: "model-a",
      siblingModelIds: ["model-a"],
    });
    expect(candidate).toBeNull();
  });

  it("picks the strongest sibling when the current model also declares max (deepseek flash case)", () => {
    // Измерено на opencode-go-inference: flash заявляет ["disabled","low","high","max"],
    // но отказывает на оружейном билете; pro на ["high","max"] отвечает. Заявка текущей
    // не должна отсекать сиблинга — выбираем сильнейшего из списка.
    const candidate = selectRefusalRetryModel({
      modelFacts: factsFrom({
        "deepseek-v4.1-flash": ["disabled", "low", "high", "max"],
        "deepseek-v4-pro": ["disabled", "low", "high", "max"],
        "text-embedding-3-small": ["disabled"],
      }),
      providerId,
      currentModelId: "deepseek-v4.1-flash",
      siblingModelIds: [
        "deepseek-v4.1-flash",
        "deepseek-v4-pro",
        "text-embedding-3-small",
      ],
    });
    expect(candidate?.modelId).toBe("deepseek-v4-pro");
    expect(candidate?.reasoningLevel).toBe("max");
  });
});
