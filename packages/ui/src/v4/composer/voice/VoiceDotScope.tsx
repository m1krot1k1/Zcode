import { cn } from "@/components/lib/utils.js";

/**
 * Compact recording level meter.
 *
 * The old dot-matrix scope was visually accurate but too dim at the centre and only kept
 * moving while the smoothed level was non-zero. Bars are brighter, react to every level
 * update, and keep a readable baseline while the microphone is open, so "is it listening?"
 * is obvious at a glance. `stage` still carries the failure/processing tone.
 */
export type DotScopeStage = "recording" | "processing" | "failed" | "idle";

const BAR_WEIGHTS = [0.5, 0.78, 1, 0.72, 0.54, 0.86, 0.62] as const;

export function VoiceDotScope({
  stage,
  level,
  compact = false,
  className,
}: {
  stage: DotScopeStage;
  /** Smoothed 0..1 microphone level from the Composer capture. */
  level: number;
  /** Smaller field for the inline composer stop control. */
  compact?: boolean;
  className?: string;
}) {
  const recording = stage === "recording";
  const activity = recording
    ? Math.max(0.18, Math.min(1, level))
    : stage === "processing"
      ? 0.55
      : stage === "failed"
        ? 0.32
        : 0.12;

  return (
    <span
      data-testid="voice-dot-scope"
      data-stage={stage}
      data-level={activity.toFixed(3)}
      aria-hidden
      className={cn(
        "flex shrink-0 items-center justify-center gap-[2px]",
        compact ? "h-4" : "h-6",
        stage === "failed" && "text-[var(--color-destructive)]",
        className,
      )}
    >
      {BAR_WEIGHTS.map((weight, index) => {
        const height = recording
          ? 24 + weight * activity * 76
          : stage === "processing"
            ? 30 + weight * 38
            : 100;
        return (
          <span
            key={index}
            className="w-[2px] rounded-full bg-current transition-[height,opacity] duration-75 motion-reduce:transition-none"
            style={{
              height: `${Math.round(height)}%`,
              opacity: recording ? 0.62 + activity * 0.38 : stage === "idle" ? 0.46 : 0.85,
            }}
          />
        );
      })}
    </span>
  );
}
