import { createServiceLogger } from "../logger/serviceLogger.js";
import type { ZCodeUncensoredProviderConfig } from "@zcode/shared";
import { UNCENSORED_MIRROR_PREFIX } from "./mirror.js";
import type {
  UncensoredChatInput,
  UncensoredChatResult,
  UncensoredSettingsService,
  UncensoredSettingsStorePort,
  UncensoredSettingsWorkspace,
} from "./contract.js";

/**
 * Сервис — тонкая обёртка над единственным владельцем состояния — файловым
 * хранилищем code intelligence. Он не держит копию настроек, не читает credential
 * store для статуса и не отдаёт секрет: композиционный корень (`node/features.ts`)
 * связывает его с `createUncensoredSettingsStore`, а host-only store отдельно
 * передаётся обработчику `uncensored/getConfig`.
 */

export interface UncensoredSettingsServiceOptions {
  store: UncensoredSettingsStorePort;
  /** Injectable for tests; production uses the Host's global fetch. */
  fetch?: typeof fetch;
  /**
   * Host-side mirror into the normal provider registry. The renderer never sees the key;
   * failures are logged and do not fail the settings save. Returns providerName → providerId.
   */
  mirrorProviders?: (
    providers: readonly ZCodeUncensoredProviderConfig[],
  ) => Promise<ReadonlyMap<string, string>>;
  /**
   * Реестровый view для восстановления конфига перехвата: в remote Environment
   * provisioning приносит mirror-провайдеров с ключами, но не файл uncensored-настроек.
   * Mirror — производная от настроек, поэтому при пустом хранилище он остаётся верным
   * источником, пока сам не удалён.
   */
  listMirrorProviders?: () => Promise<readonly UncensoredMirrorProviderView[]>;
}

/** Минимум реестрового view, нужный для восстановления конфигурации перехвата. */
export interface UncensoredMirrorProviderView {
  providerId: string;
  providerName: string | null | undefined;
  baseUrl: string | null | undefined;
  models: readonly { modelId: string; enabled: boolean; selectable: boolean }[];
}

const CHAT_TIMEOUT_MS = 60_000;
const CHAT_MAX_TOKENS = 4096;
const CHAT_MAX_INPUT_CHARS = 32_000;

function summarizeSettingsError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  // Ошибки валидации называют поле, но не секрет. Остальные ошибки сворачиваем,
  // чтобы исключить случайное попадание credential material в лог.
  return message.startsWith("Uncensored") ||
    message.startsWith("At most") ||
    message.startsWith("Duplicate") ||
    message.startsWith("Each")
    ? message
    : "uncensored settings write failed";
}

export function createUncensoredSettingsService(
  options: UncensoredSettingsServiceOptions,
): UncensoredSettingsService {
  const logger = createServiceLogger("uncensored-settings");
  const { store } = options;
  const fetchImpl = options.fetch ?? fetch;
  const mirroredProviderIds = new Map<string, ReadonlyMap<string, string>>();

  const workspaceKey = (workspace: UncensoredSettingsWorkspace): string =>
    workspace.workspaceIdentity?.trim() || workspace.workspacePath;

  async function mirrorProviders(
    workspace: UncensoredSettingsWorkspace,
    force: boolean,
  ): Promise<ReadonlyMap<string, string>> {
    if (!options.mirrorProviders) return new Map();
    const key = workspaceKey(workspace);
    const cached = mirroredProviderIds.get(key);
    if (!force && cached) return cached;
    try {
      const config = await store.readTakeoverConfig(workspace);
      const mapping = await options.mirrorProviders(config.providers);
      mirroredProviderIds.set(key, mapping);
      return mapping;
    } catch (error) {
      // Mirror is derived state: a registry failure must not break the settings save.
      mirroredProviderIds.delete(key);
      logger.warn(undefined, "Uncensored provider mirror failed", {
        reason: error instanceof Error ? error.message : String(error),
      });
      return new Map();
    }
  }

  /**
   * Восстанавливает конфиг перехвата из реестровых mirror-провайдеров. Секрет здесь не
   * нужен: вызов идёт по `providerId` через реестр; `apiUrl`/`apiKey` остаются для
   * legacy raw-ветки целевого Host, где реестр может не резолвиться.
   */
  async function takeoverConfigFromMirrors(): Promise<
    Awaited<ReturnType<UncensoredSettingsStorePort["readTakeoverConfig"]>>["providers"]
  > {
    type Providers = Awaited<
      ReturnType<UncensoredSettingsStorePort["readTakeoverConfig"]>
    >["providers"];
    if (!options.listMirrorProviders) return [];
    let view: readonly UncensoredMirrorProviderView[];
    try {
      view = await options.listMirrorProviders();
    } catch (error) {
      logger.warn(undefined, "Uncensored mirror lookup for takeover failed", {
        reason: error instanceof Error ? error.message : String(error),
      });
      return [];
    }
    const providers: Providers = [];
    for (const provider of view) {
      const name = provider.providerName ?? "";
      if (!name.startsWith(UNCENSORED_MIRROR_PREFIX)) continue;
      const baseUrl = (provider.baseUrl ?? "").replace(/\/+$/u, "");
      if (!baseUrl) continue;
      const models = provider.models
        .filter((model) => model.enabled && model.selectable)
        .map((model) => ({ id: model.modelId, enabled: true }));
      if (models.length === 0) continue;
      const displayName = name.slice(UNCENSORED_MIRROR_PREFIX.length);
      providers.push({
        id: displayName,
        name: displayName,
        apiUrl: baseUrl.endsWith("/chat/completions") ? baseUrl : `${baseUrl}/chat/completions`,
        apiKey: null,
        providerId: provider.providerId,
        models,
      });
    }
    return providers;
  }

  return {
    async getConfig(workspace) {
      const status = await store.read(workspace);
      // Lazy first sync: settings saved before this feature still reach the composer picker.
      void mirrorProviders(workspace, false);
      return status;
    },

    async getTakeoverConfig(workspace) {
      const mapping = await mirrorProviders(workspace, false);
      const config = await store.readTakeoverConfig(workspace);
      // CLI использует mirror-провайдера: тот же normal provider/model, что и в чате.
      // Если у записи есть прямой ключ, raw-путь надёжнее: mirror-провайдер в реестре
      // может ссылаться на другой credential и отдавать 401. Mirror остаётся fallback.
      const providers = config.providers.map((provider) => ({
        ...provider,
        providerId: provider.apiKey
          ? null
          : (mapping.get(provider.name) ?? provider.providerId ?? null),
      }));
      if (providers.length > 0) return { providers };
      // Remote Environment получает mirror-провайдеров через provisioning, но файла
      // настроек не получает: без восстановления из реестра полигон всегда отдаёт
      // «нет включённых моделей» и uncensored-модель не вызывается.
      return { providers: await takeoverConfigFromMirrors() };
    },

    async updateConfig(workspace, write) {
      try {
        const status = await store.write(workspace, write);
        logger.info(undefined, "Uncensored settings updated", {
          providerCount: status.providers.length,
          modelCount: status.providers.reduce(
            (total, provider) => total + provider.models.length,
            0,
          ),
          configuredKeyCount: status.providers.filter((provider) => provider.apiKeyConfigured)
            .length,
        });
        await mirrorProviders(workspace, true);
        return status;
      } catch (error) {
        logger.warn(undefined, "Uncensored settings update rejected", {
          reason: summarizeSettingsError(error),
        });
        throw error;
      }
    },

    async sendMessage(
      workspace: UncensoredSettingsWorkspace,
      input: UncensoredChatInput,
    ): Promise<UncensoredChatResult> {
      const text = input.text.trim();
      if (!text) return { ok: false, error: "empty-message" };
      if (text.length > CHAT_MAX_INPUT_CHARS) return { ok: false, error: "message-too-long" };

      let config;
      try {
        config = await store.readTakeoverConfig(workspace);
      } catch {
        return { ok: false, error: "config" };
      }
      const provider = config.providers.find((candidate) => candidate.id === input.providerId);
      if (!provider) return { ok: false, error: "provider-not-found" };
      if (!provider.models.some((model) => model.id === input.modelId)) {
        return { ok: false, error: "model-not-found" };
      }

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), CHAT_TIMEOUT_MS);
      try {
        const headers: Record<string, string> = { "Content-Type": "application/json" };
        if (provider.apiKey && provider.apiKey.trim().length > 0) {
          headers.Authorization = `Bearer ${provider.apiKey}`;
        }
        const response = await fetchImpl(provider.apiUrl, {
          method: "POST",
          headers,
          body: JSON.stringify({
            model: input.modelId,
            messages: [{ role: "user", content: text }],
            max_tokens: CHAT_MAX_TOKENS,
            stream: false,
          }),
          redirect: "error",
          signal: controller.signal,
        });
        if (!response.ok) return { ok: false, error: `http-${response.status}` };
        const body = (await response.json()) as {
          choices?: Array<{ message?: { content?: unknown } }>;
        };
        const content = body.choices?.[0]?.message?.content;
        if (typeof content !== "string" || content.trim().length === 0) {
          return { ok: false, error: "empty-content" };
        }
        logger.info(undefined, "Uncensored chat completed", {
          providerId: provider.id,
          modelId: input.modelId,
          chars: content.length,
        });
        return { ok: true, text: content };
      } catch {
        return { ok: false, error: controller.signal.aborted ? "timeout" : "network" };
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
