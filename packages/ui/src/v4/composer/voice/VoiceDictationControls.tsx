import { Loader2, MicIcon } from "lucide-react";
import { Button } from "@/components/ui/button.js";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog.js";
import { ControlHintTooltip } from "@/ControlHintTooltip.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { cn } from "@/components/lib/utils.js";
import { useVoiceDictation, type VoiceDictationApi } from "./useVoiceDictation.js";
import { describeVoiceError } from "./voiceErrorMessages.js";
import { formatShortcut } from "./shortcut.js";
import { VoiceDotScope } from "./VoiceDotScope.js";

function formatBytes(value: number | null): string {
  if (!value || value <= 0) return "";
  const units = ["B", "KB", "MB", "GB"];
  let amount = value;
  let unit = 0;
  while (amount >= 1024 && unit < units.length - 1) {
    amount /= 1024;
    unit += 1;
  }
  return `${amount >= 10 || unit === 0 ? Math.round(amount) : amount.toFixed(1)} ${units[unit]}`;
}

function StopGlyph() {
  return (
    <span
      data-testid="voice-stop-glyph"
      className="flex size-4 shrink-0 items-center justify-center rounded-full border border-current"
      aria-hidden
    >
      <span className="size-1.5 rounded-[1px] bg-current" />
    </span>
  );
}

function VoiceDictationButtonImpl({ disabled }: { disabled: boolean }) {
  const intl = useZCodeIntl().intl;
  const api = useVoiceDictation();
  const { state } = api;
  const busy = state.status === "starting" || state.status === "stopping";
  const listening = state.status === "listening";
  // The control stays visible on every platform. It is inactive until the
  // mandatory pre-setup is done; a press then opens the voice settings.
  const active = state.available && state.configured;
  const label = listening
    ? intl.formatMessage({ id: "chat.voice.stop" })
    : intl.formatMessage({ id: "chat.voice.start" });
  const tooltip =
    listening || busy
      ? label
      : active
        ? `${label} · ${intl.formatMessage(
            { id: "chat.voice.hint" },
            { shortcut: formatShortcut(state.shortcut) },
          )}`
        : intl.formatMessage({ id: "chat.voice.setupRequired" });
  const onClick = () => {
    if (listening) {
      void api.stop();
      return;
    }
    if (busy) return;
    void api.start();
  };
  return (
    <div
      className={cn("flex items-center gap-1", listening && "text-[var(--color-destructive)]")}
      data-testid="voice-dictation-control"
    >
      {listening ? <VoiceDotScope compact stage="recording" level={state.level} /> : null}
      <ControlHintTooltip title={tooltip}>
        <Button
          type="button"
          variant={listening ? "secondary" : "ghost"}
          size="default"
          data-testid="voice-dictation-trigger"
          data-state={state.status}
          data-mode={state.mode ?? undefined}
          data-active={active ? "true" : "false"}
          aria-label={label}
          aria-pressed={listening}
          aria-disabled={!active}
          disabled={busy || (disabled && !listening)}
          onClick={onClick}
          style={listening ? { color: "var(--color-destructive)" } : undefined}
          className={cn(
            "group/voice h-7 w-fit justify-center gap-1 rounded-lg px-1.5 py-1.5 text-ui-base",
            "data-[composer-compact=true]:size-7 data-[composer-compact=true]:gap-0 data-[composer-compact=true]:p-0",
            listening && "text-[var(--color-destructive)]",
            !active && !listening && "text-foreground-subtle opacity-70",
          )}
        >
          {busy ? (
            <Loader2 className="size-4 shrink-0 animate-spin" aria-hidden />
          ) : listening ? (
            <StopGlyph />
          ) : (
            <MicIcon className="size-4 shrink-0" aria-hidden />
          )}
          <span
            className="inline-flex whitespace-nowrap group-data-[composer-compact=true]/voice:hidden"
            data-voice-label
          >
            {label}
          </span>
        </Button>
      </ControlHintTooltip>
    </div>
  );
}

export function VoiceDictationButton({ disabled = false }: { disabled?: boolean }) {
  const platform = useOptionalPlatform();
  if (!platform?.voiceDictation) return null;
  return <VoiceDictationButtonImpl disabled={disabled} />;
}

function VoiceSettingsDialog({ api }: { api: VoiceDictationApi }) {
  const intl = useZCodeIntl().intl;
  const { state } = api;
  // The catalog lists the languages of every model, not only of the selected one:
  // a single model must not lock the language.
  const languages =
    state.languages.length > 0
      ? state.languages
      : (state.models.find((model) => model.id === state.modelId)?.languages ?? []);
  const progress = state.progress;
  return (
    <Dialog open={state.settingsOpen} onOpenChange={(open) => api.setSettingsOpen(open)}>
      <DialogContent className="max-w-xl" data-testid="voice-dictation-settings">
        <DialogHeader>
          <DialogTitle>{intl.formatMessage({ id: "chat.voice.settings" })}</DialogTitle>
          <DialogDescription>
            {intl.formatMessage(
              { id: "chat.voice.hint" },
              { shortcut: formatShortcut(state.shortcut) },
            )}
          </DialogDescription>
        </DialogHeader>
        {!state.available ? (
          <p className="text-ui-base text-foreground-subtle">
            {intl.formatMessage({ id: "chat.voice.unavailable" })}
          </p>
        ) : (
          <div className="space-y-4">
            <label className="block space-y-1 text-ui-base">
              <span className="text-foreground-subtle">
                {intl.formatMessage({ id: "chat.voice.language" })}
              </span>
              <select
                className="h-9 w-full rounded-md border border-border bg-background px-2 text-ui-base"
                value={state.language}
                onChange={(event) => api.selectLanguage(event.target.value)}
              >
                {languages.length === 0 ? (
                  <option value={state.language}>{state.language}</option>
                ) : (
                  languages.map((language) => (
                    <option key={language} value={language}>
                      {language}
                    </option>
                  ))
                )}
              </select>
            </label>
            <div className="space-y-2">
              <div className="text-ui-base text-foreground-subtle">
                {intl.formatMessage({ id: "chat.voice.model" })}
              </div>
              {state.models.length === 0 ? (
                <p className="text-ui-base text-foreground-subtle">
                  {intl.formatMessage({ id: "chat.voice.noModels" })}
                </p>
              ) : (
                <ul className="max-h-80 space-y-2 overflow-y-auto">
                  {state.models.map((model) => {
                    const active = model.id === state.modelId;
                    return (
                      <li
                        key={model.id}
                        className={cn(
                          "flex items-center gap-3 rounded-lg border px-3 py-2",
                          active ? "border-foreground/30 bg-surface-raised" : "border-border",
                        )}
                      >
                        <button
                          type="button"
                          className="min-w-0 flex-1 text-left"
                          onClick={() => api.selectModel(model.id)}
                        >
                          <div className="flex items-center gap-2 text-ui-base text-foreground">
                            <span className="truncate">{model.name}</span>
                            {model.streams ? (
                              <span className="rounded-full border border-border px-1.5 py-0.5 text-ui-xs text-foreground-subtle">
                                live
                              </span>
                            ) : null}
                          </div>
                          <div className="text-ui-xs text-foreground-subtle">
                            {model.languages.slice(0, 8).join(", ")}
                            {model.languages.length > 8 ? "…" : ""}
                            {model.downloadBytes ? ` · ${formatBytes(model.downloadBytes)}` : ""}
                          </div>
                        </button>
                        {model.installed ? (
                          <span className="text-ui-xs text-foreground-subtle">
                            {intl.formatMessage({ id: "chat.voice.downloaded" })}
                          </span>
                        ) : (
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            disabled={progress?.modelId === model.id}
                            onClick={() => {
                              api.selectModel(model.id);
                              void api.prepareModel(model.id, state.language);
                            }}
                          >
                            {progress?.modelId === model.id
                              ? intl.formatMessage({ id: "chat.voice.downloading" })
                              : intl.formatMessage({ id: "chat.voice.download" })}
                          </Button>
                        )}
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
            {progress ? (
              <div className="space-y-1 text-ui-xs text-foreground-subtle">
                <div className="flex items-center justify-between">
                  <span>{progress.stage}</span>
                  <span>
                    {progress.totalBytes > 0
                      ? `${Math.min(100, Math.round((progress.downloadedBytes / progress.totalBytes) * 100))}%`
                      : ""}
                  </span>
                </div>
                <div className="h-1.5 overflow-hidden rounded-full bg-border">
                  <div
                    className="h-full rounded-full bg-foreground transition-[width]"
                    style={{
                      width:
                        progress.totalBytes > 0
                          ? `${Math.min(100, Math.round((progress.downloadedBytes / progress.totalBytes) * 100))}%`
                          : "0%",
                    }}
                  />
                </div>
              </div>
            ) : null}
            {state.error ? (
              <p className="text-ui-base text-[var(--color-destructive)]">
                {describeVoiceError(intl, state.error)}
              </p>
            ) : null}
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}

function VoiceDictationOverlayImpl() {
  const api = useVoiceDictation();
  // The listening UI lives in the composer button; only the setup dialog is
  // still rendered here, so there is no separate "Listening…" panel with its
  // own Cancel/Stop pair.
  if (!api.state.settingsOpen) return null;
  return <VoiceSettingsDialog api={api} />;
}

export function VoiceDictationOverlay() {
  const platform = useOptionalPlatform();
  if (!platform?.voiceDictation) return null;
  return <VoiceDictationOverlayImpl />;
}
