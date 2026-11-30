import type {
  ZCodeUncensoredGetConfigResult,
  ZCodeUncensoredProviderStatus,
  ZCodeUncensoredSettingsWrite,
} from "@zcode/shared";

/**
 * Настройки нецензурированных провайдеров и их mirror-провайдеры живут на том Host,
 * который обслуживает настройки (локальный). Агент удалённого workspace работает на
 * удалённом Host и читает собственный реестр провайдеров, поэтому без переноса:
 * - композер удалённого workspace не видит mirror-модель (список пуст);
 * - takeover на удалённом Host получает `no-enabled-models`.
 *
 * Перенос идёт ровно в один Host — целевой Environment активного workspace, тем же
 * `updateConfig`, что и обычное сохранение: он и зеркалит провайдеров, и пишет секрет
 * в credential store целевого Host. Сравнение по имени и моделям не даёт перезаписывать
 * удалённый реестр на каждом монтировании.
 */

export type UncensoredRemoteSyncOutcome = "not-remote" | "unchanged" | "synced" | "empty";

export interface UncensoredRemoteSyncPorts {
  readLocal(): Promise<ZCodeUncensoredGetConfigResult>;
  readTarget(): Promise<{ providers: readonly ZCodeUncensoredProviderStatus[] }>;
  writeTarget(write: ZCodeUncensoredSettingsWrite): Promise<unknown>;
  refreshTarget(): Promise<unknown>;
}

function providerSignature(provider: { name: string; models: readonly { id: string }[] }): string {
  return `${provider.name}\u0000${provider.models.map((model) => model.id).join("\u0001")}`;
}

function configSignature(
  providers: readonly { name: string; models: readonly { id: string }[] }[],
) {
  return providers.map(providerSignature).sort().join("\u0002");
}

export type UncensoredRemoteSyncRetryResult =
  | { status: "done"; outcome: UncensoredRemoteSyncOutcome }
  | { status: "cancelled" }
  | { status: "failed"; error: unknown };

export interface UncensoredRemoteSyncRetryOptions {
  sync: () => Promise<UncensoredRemoteSyncOutcome>;
  isCancelled: () => boolean;
  isRetryable: (error: unknown) => boolean;
  sleep: (ms: number) => Promise<void>;
  onRetry?: (attempt: number, delayMs: number, error: unknown) => void;
  delaysMs?: readonly number[];
}

/**
 * Повторяет перенос настроек, пока Remote Host недоступен. Прокси отдаёт
 * `ZCODE_REMOTE_WORKSPACE_DISCONNECTED` и на монтировании, и после реконнекта;
 * один эффект без повторов оставлял удалённый реестр без mirror-провайдера.
 * Общий бюджет ~8 минут; после него workspace нужно переоткрыть.
 */
const DEFAULT_SYNC_RETRY_DELAYS_MS: readonly number[] = [
  2_000, 5_000, 10_000, 20_000, 30_000, 60_000, 60_000, 60_000, 60_000, 60_000, 60_000, 60_000,
];

export async function runUncensoredSyncWithRetry(
  options: UncensoredRemoteSyncRetryOptions,
): Promise<UncensoredRemoteSyncRetryResult> {
  const delays = options.delaysMs ?? DEFAULT_SYNC_RETRY_DELAYS_MS;
  for (let attempt = 0; ; attempt += 1) {
    if (options.isCancelled()) return { status: "cancelled" };
    try {
      return { status: "done", outcome: await options.sync() };
    } catch (error) {
      if (!options.isRetryable(error)) return { status: "failed", error };
      const delay = delays[attempt];
      if (delay === undefined) return { status: "failed", error };
      options.onRetry?.(attempt + 1, delay, error);
      await options.sleep(delay);
    }
  }
}

export async function syncUncensoredSettingsToTarget(
  ports: UncensoredRemoteSyncPorts,
): Promise<UncensoredRemoteSyncOutcome> {
  const local = await ports.readLocal();
  if (local.providers.length === 0) return "empty";

  const target = await ports.readTarget();
  if (configSignature(local.providers) === configSignature(target.providers)) {
    return "unchanged";
  }

  await ports.writeTarget({
    providers: local.providers.map((provider) => ({
      id: provider.id,
      name: provider.name,
      apiUrl: provider.apiUrl,
      // Пустой ключ на целевом Host означает «не настроен», а не «стереть»: источник —
      // единственный, кто знает секрет, поэтому всегда передаём его значение.
      apiKey: provider.apiKey ?? null,
      models: provider.models.map((model) => ({ id: model.id, enabled: model.enabled })),
    })),
  });
  await ports.refreshTarget();
  return "synced";
}
