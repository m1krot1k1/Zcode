// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

type VoiceFixtureStatus = "idle" | "starting" | "listening" | "stopping" | "error";

interface VoiceFixtureState {
  status: VoiceFixtureStatus;
  available: boolean;
  configured: boolean;
  reason: string | null;
  models: Array<{
    id: string;
    name: string;
    languages: string[];
    installed: boolean;
    verified: boolean;
    downloadBytes: number;
    streams: boolean;
  }>;
  modelId: string | null;
  language: string;
  languages: string[];
  shortcut: string;
  capturingShortcut: boolean;
  mode: "streaming" | "rolling" | null;
  progress: null;
  error: string | null;
  startedAt: number | null;
  level: number;
  stable: string;
  tentative: string;
  settingsOpen: boolean;
}

const mocks = vi.hoisted(() => {
  const createVoiceState = (): VoiceFixtureState => ({
    status: "idle",
    available: true,
    configured: true,
    reason: null,
    models: [
      {
        id: "parakeet_unified_en",
        name: "Parakeet Unified English",
        languages: ["en"],
        installed: true,
        verified: true,
        downloadBytes: 1,
        streams: true,
      },
    ],
    modelId: "parakeet_unified_en",
    language: "en",
    languages: ["en"],
    shortcut: "Alt",
    capturingShortcut: false,
    mode: "streaming",
    progress: null,
    error: null,
    startedAt: 1,
    level: 0,
    stable: "",
    tentative: "",
    settingsOpen: false,
  });
  const api = {
    state: createVoiceState(),
    supported: true,
    start: vi.fn(),
    stop: vi.fn(),
    cancel: vi.fn(),
    selectModel: vi.fn(),
    selectLanguage: vi.fn(),
    prepareModel: vi.fn(),
    refreshModels: vi.fn(),
    setSettingsOpen: vi.fn(),
  };
  return {
    api,
    setVoiceState(patch: Partial<VoiceFixtureState>) {
      api.state = { ...api.state, ...patch };
    },
    resetFixtureState() {
      api.state = createVoiceState();
    },
  };
});

vi.mock("@/hooks/usePlatform.js", () => ({
  usePlatform: () => ({ voiceDictation: {} }),
  useOptionalPlatform: () => ({ voiceDictation: {} }),
}));
vi.mock("@/i18n/IntlProvider.js", () => ({
  useZCodeIntl: () => ({
    intl: { formatMessage: ({ id }: { id: string }) => id },
  }),
}));
vi.mock("@/ControlHintTooltip.js", () => ({
  ControlHintTooltip: ({ children }: { children: React.ReactNode }) => children,
}));
vi.mock("./useVoiceDictation.js", () => ({
  useVoiceDictation: () => mocks.api,
}));

import { VoiceDictationButton, VoiceDictationOverlay } from "./VoiceDictationControls.js";

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  mocks.resetFixtureState();
});

describe("voice dictation trigger", () => {
  it("stays visible but inactive until the pre-setup is done", () => {
    mocks.setVoiceState({ status: "idle", configured: false });

    render(<VoiceDictationButton />);

    const trigger = screen.getByTestId("voice-dictation-trigger");
    expect(trigger.getAttribute("data-active")).toBe("false");
    expect(trigger.getAttribute("aria-disabled")).toBe("true");
  });

  it("asks the controller to start so the setup surface opens instead of dictating", () => {
    mocks.setVoiceState({ status: "idle", configured: false });

    render(<VoiceDictationButton />);
    fireEvent.click(screen.getByTestId("voice-dictation-trigger"));

    expect(mocks.api.start).toHaveBeenCalledTimes(1);
    expect(mocks.api.stop).not.toHaveBeenCalled();
  });

  it("is active once the model is set up", () => {
    mocks.setVoiceState({ status: "idle", configured: true });

    render(<VoiceDictationButton />);

    const trigger = screen.getByTestId("voice-dictation-trigger");
    expect(trigger.getAttribute("data-active")).toBe("true");
    expect(trigger.getAttribute("aria-disabled")).toBe("false");
  });

  it("shows one compact stop control while listening and never a cancel button", () => {
    mocks.setVoiceState({ status: "listening", configured: true, level: 0.4, error: null });

    render(<VoiceDictationButton />);

    const trigger = screen.getByTestId("voice-dictation-trigger");
    expect(trigger.getAttribute("aria-label")).toBe("chat.voice.stop");
    expect(screen.getByText("chat.voice.stop")).toBeTruthy();
    expect(screen.getByTestId("voice-stop-glyph")).toBeTruthy();
    expect(screen.getByTestId("voice-dot-scope").getAttribute("data-stage")).toBe("recording");
    expect(screen.queryByText("chat.voice.listening")).toBeNull();
    expect(screen.queryByText("chat.voice.cancel")).toBeNull();
    expect(mocks.api.cancel).not.toHaveBeenCalled();
  });

  it("moves the level bars with the microphone input", () => {
    mocks.setVoiceState({ status: "listening", configured: true, level: 0.2, error: null });
    const { container, rerender } = render(<VoiceDictationButton />);
    const heights = () =>
      Array.from(
        container.querySelectorAll<HTMLElement>('[data-testid="voice-dot-scope"] > span'),
      ).map((bar) => bar.style.height);
    const quiet = heights();

    mocks.setVoiceState({ level: 0.9 });
    rerender(<VoiceDictationButton />);

    expect(heights()).not.toEqual(quiet);
    expect(screen.getByTestId("voice-dot-scope").getAttribute("data-level")).toBe("0.900");
  });

  it("stops an active dictation from the same control", () => {
    mocks.setVoiceState({ status: "listening", configured: true, error: null });

    render(<VoiceDictationButton />);
    fireEvent.click(screen.getByTestId("voice-dictation-trigger"));

    expect(mocks.api.stop).toHaveBeenCalledTimes(1);
    expect(mocks.api.cancel).not.toHaveBeenCalled();
  });
});

describe("voice dictation setup overlay", () => {
  it("renders no listening panel; the composer control owns that state", () => {
    mocks.setVoiceState({ status: "listening", settingsOpen: false, error: null });

    const { container } = render(<VoiceDictationOverlay />);

    expect(container.childElementCount).toBe(0);
    expect(screen.queryByTestId("voice-dictation-overlay")).toBeNull();
  });

  it("renders the setup dialog only when the controller asks for it", () => {
    mocks.setVoiceState({ status: "idle", settingsOpen: true, configured: false });

    render(<VoiceDictationOverlay />);

    expect(screen.getByTestId("voice-dictation-settings")).toBeTruthy();
  });
});
