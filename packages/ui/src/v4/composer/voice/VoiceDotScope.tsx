import { useEffect, useRef } from "react";
import { cn } from "@/components/lib/utils.js";

/**
 * Dot scope — the recording meter, ported from Hex's HUD.
 *
 * Hex draws a 43×9 field of dots lit by a braided pair of oscilloscope traces:
 * warm ivory while recording, cool blue while the transcript is produced, and
 * coral on failure. The field lives on a near-black pill with a dim rim.
 *
 * This renderer keeps the same geometry and palette with a 2-D canvas so the
 * composer overlay reads like Hex without a GPU shader or an OS-level window.
 * The simulation is bounded: one canvas, at most 60 fps, and it stops when the
 * dictation is not active or the user prefers reduced motion.
 */

const COLUMNS = 43;
const ROWS = 9;
const PITCH = 3;
const PADDING_X = 6;
const PADDING_Y = 4;
const DOT_RADIUS = 0.9;

export type DotScopeStage = "recording" | "processing" | "failed" | "idle";

interface Rgb {
  readonly r: number;
  readonly g: number;
  readonly b: number;
}

/** Hex's dark palette: you (warm) → agent (cool), coral for a failure. */
const WARM: Rgb = { r: 219, g: 212, b: 196 };
const WARM_CORE: Rgb = { r: 250, g: 245, b: 235 };
const COOL: Rgb = { r: 179, g: 199, b: 230 };
const COOL_CORE: Rgb = { r: 235, g: 242, b: 255 };
const CORAL: Rgb = { r: 255, g: 97, b: 79 };
const CORAL_CORE: Rgb = { r: 255, g: 168, b: 153 };

function mixColor(from: Rgb, to: Rgb, amount: number): Rgb {
  const clamped = Math.max(0, Math.min(1, amount));
  return {
    r: Math.round(from.r + (to.r - from.r) * clamped),
    g: Math.round(from.g + (to.g - from.g) * clamped),
    b: Math.round(from.b + (to.b - from.b) * clamped),
  };
}

function stagePalette(stage: DotScopeStage): { base: Rgb; core: Rgb } {
  if (stage === "failed") return { base: CORAL, core: CORAL_CORE };
  if (stage === "processing") return { base: COOL, core: COOL_CORE };
  if (stage === "recording") return { base: WARM, core: WARM_CORE };
  return { base: mixColor(WARM, COOL, 0.5), core: mixColor(WARM_CORE, COOL_CORE, 0.5) };
}

function reducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

export function VoiceDotScope({
  stage,
  level,
  compact = false,
  className,
}: {
  stage: DotScopeStage;
  /** Smoothed 0..1 microphone level from the Composer capture. */
  level: number;
  /** Smaller 15×5 field for the inline composer stop control. */
  compact?: boolean;
  className?: string;
}) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const stageRef = useRef(stage);
  const levelRef = useRef(level);
  stageRef.current = stage;
  levelRef.current = level;

  const columns = compact ? 15 : COLUMNS;
  const rows = compact ? 5 : ROWS;
  const width = columns * PITCH + PADDING_X * 2;
  const height = rows * PITCH + PADDING_Y * 2;

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const context = canvas.getContext("2d");
    if (!context) return;
    const scale = typeof window === "undefined" ? 1 : window.devicePixelRatio || 1;
    canvas.width = Math.round(width * scale);
    canvas.height = Math.round(height * scale);
    context.setTransform(scale, 0, 0, scale, 0, 0);

    let frame = 0;
    let raf = 0;
    let smoothed = 0;
    let last = performance.now();
    let still = reducedMotion();
    const startedAt = last;
    // Phosphor history per column: the newest brightness on the centre column
    // travels outward, so a spoken syllable leaves a fading trail like Hex.
    const history = new Float32Array(columns);

    const draw = (now: number) => {
      const delta = Math.min(0.05, (now - last) / 1000);
      last = now;
      const seconds = still ? 0 : (now - startedAt) / 1000;
      const active = stageRef.current === "recording";
      const target = active ? Math.max(0, Math.min(1, levelRef.current)) : 0;
      // Fast attack, slower release: a syllable lights up and then settles.
      const response = target > smoothed ? 16 : 5;
      smoothed += (target - smoothed) * Math.min(1, delta * response);
      const palette = stagePalette(stageRef.current);
      const mid = (columns - 1) / 2;

      context.clearRect(0, 0, width, height);
      for (let column = 0; column < columns; column += 1) {
        const centred = (column - mid) / mid;
        const braid =
          0.5 +
          0.25 * Math.sin(seconds * 2.6 + centred * 4.2) +
          0.25 * Math.sin(seconds * 1.7 - centred * 2.8);
        const envelope = Math.max(0, 1 - Math.abs(centred) * 0.85);
        const live =
          (stageRef.current === "recording" ? Math.max(0.08, smoothed) : smoothed) *
          envelope *
          (0.35 + 0.65 * braid);
        if (live > history[column]!) history[column] = live;
        history[column] = Math.max(0, history[column]! - delta * 0.55);
        const brightness = Math.max(history[column]!, still ? 0.45 : 0);

        for (let row = 0; row < rows; row += 1) {
          const rowDistance = Math.abs(row - (rows - 1) / 2) / ((rows - 1) / 2);
          const reach = Math.max(0, brightness - rowDistance * 0.55);
          const alpha = Math.pow(reach, 1.35) * 0.9;
          const core = Math.min(1, reach * 1.6);
          const color = mixColor(palette.base, palette.core, core);
          context.beginPath();
          context.arc(
            PADDING_X + column * PITCH + PITCH / 2,
            PADDING_Y + row * PITCH + PITCH / 2,
            DOT_RADIUS,
            0,
            Math.PI * 2,
          );
          context.fillStyle = `rgba(${color.r}, ${color.g}, ${color.b}, ${Math.max(0.05, alpha)})`;
          context.fill();
        }
      }

      const moving = stageRef.current === "processing" || stageRef.current === "recording";
      if (moving && !still) {
        raf = requestAnimationFrame(draw);
      } else if (still) {
        raf = 0;
      } else {
        // One settling frame after the level falls, then stop for idle surfaces.
        frame += 1;
        if (frame < 6) raf = requestAnimationFrame(draw);
      }
    };
    raf = requestAnimationFrame(draw);

    const media =
      typeof window !== "undefined" && typeof window.matchMedia === "function"
        ? window.matchMedia("(prefers-reduced-motion: reduce)")
        : null;
    const onMotionChange = () => {
      still = reducedMotion();
      if (still) {
        cancelAnimationFrame(raf);
        raf = requestAnimationFrame(draw);
      }
    };
    media?.addEventListener?.("change", onMotionChange);
    return () => {
      cancelAnimationFrame(raf);
      media?.removeEventListener?.("change", onMotionChange);
    };
  }, [columns, height, rows, stage, width]);

  const restart = stage === "recording" || stage === "processing";
  return (
    <canvas
      ref={canvasRef}
      aria-hidden
      data-testid="voice-dot-scope"
      data-stage={stage}
      className={cn(
        "h-6 shrink-0 rounded-sm",
        restart && "motion-safe:will-change-transform",
        className,
      )}
      style={{ width: `${width}px`, height: `${height}px` }}
    />
  );
}
