// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { VoiceDictationEvent, VoiceDictationPort, VoiceSpeechModel } from "@zcode/shared";
import { setActiveLexicalChatInput } from "@/lexical-chat-input/contract.js";
import {
  getVoiceDictationController,
  getVoiceDictationState,
  subscribeVoiceDictation,
} from "./voiceDictationController.js";

const installedModel: VoiceSpeechModel = {
  id: "parakeet_unified_en",
  name: "Parakeet Unified English",
  languages: ["en"],
  installed: true,
  verified: true,
  downloadBytes: 1,
  streams: true,
};

function createPort(): VoiceDictationPort {
  return {
    getStatus: vi.fn(async () => ({ available: true, running: false })),
    listModels: vi.fn(async () => [installedModel]),
    prepareModel: vi.fn(async () => {}),
    start: vi.fn(async () => ({
      mode: "streaming" as const,
      model: installedModel.id,
      language: "en",
      partials: true,
    })),
    appendAudio: vi.fn(async () => {}),
    stop: vi.fn(async () => {}),
    cancel: vi.fn(async () => {}),
    onEvent: vi.fn(() => () => {}),
  };
}

beforeEach(() => {
  window.localStorage.clear();
  setActiveLexicalChatInput(null);
});

function installCaptureStubs(): void {
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: { getUserMedia: vi.fn(async () => ({ getTracks: () => [] })) },
  });
  class FakeAudioContext {
    sampleRate = 48_000;
    destination = {};
    async resume() {}
    async close() {}
    createMediaStreamSource() {
      return { connect: () => undefined, disconnect: () => undefined };
    }
    createScriptProcessor() {
      return {
        onaudioprocess: null,
        connect: () => undefined,
        disconnect: () => undefined,
      };
    }
  }
  vi.stubGlobal("AudioContext", FakeAudioContext);
}

function createVoiceInput() {
  const calls = { begin: 0, apply: [] as string[], cancel: 0, finish: 0 };
  const handle = {
    beginVoiceDictation: () => {
      calls.begin += 1;
    },
    applyVoiceDictation: (text: string) => {
      calls.apply.push(text);
    },
    cancelVoiceDictation: () => {
      calls.cancel += 1;
    },
    finishVoiceDictation: () => {
      calls.finish += 1;
    },
  };
  setActiveLexicalChatInput(handle as never);
  return calls;
}

describe("voice dictation pre-setup", () => {
  it("does not treat an auto-selected model as a finished setup", async () => {
    const controller = getVoiceDictationController();
    controller.configure(createPort());
    await controller.refresh(true);

    expect(getVoiceDictationState().modelId).toBe(installedModel.id);
    expect(getVoiceDictationState().configured).toBe(false);
  });

  it("completes the setup when the user picks an installed model", async () => {
    const controller = getVoiceDictationController();
    controller.configure(createPort());
    await controller.refresh(true);

    controller.selectModel(installedModel.id);

    expect(getVoiceDictationState().configured).toBe(true);
  });

  it("opens the setup instead of dictating when the setup is missing", async () => {
    const port = createPort();
    const controller = getVoiceDictationController();
    controller.configure(port);
    await controller.refresh(true);

    await controller.start();

    expect(port.start).not.toHaveBeenCalled();
    expect(getVoiceDictationState().settingsOpen).toBe(true);
  });

  it("reports the engine as unavailable instead of dictating", async () => {
    const port = createPort();
    port.getStatus = vi.fn(async () => ({
      available: false,
      reason: "binary-missing" as const,
      running: false,
    }));
    const controller = getVoiceDictationController();
    controller.configure(port);
    await controller.refresh(true);

    await controller.start();

    expect(port.start).not.toHaveBeenCalled();
    expect(getVoiceDictationState().settingsOpen).toBe(true);
  });

  it("offers the languages of the whole catalog, not only of one model", async () => {
    const port = createPort();
    port.listModels = vi.fn(async (language?: string) =>
      language
        ? [installedModel]
        : [installedModel, { ...installedModel, id: "gigaam_ru", languages: ["ru", "en"] }],
    );
    const controller = getVoiceDictationController();
    controller.configure(port);
    await controller.refresh(true);

    expect(getVoiceDictationState().languages).toEqual(["en", "ru"]);
  });

  it("stores a new shortcut and keeps it in the state", () => {
    const controller = getVoiceDictationController();

    controller.setShortcut("Control+Shift+Space");

    expect(getVoiceDictationState().shortcut).toBe("Control+Shift+Space");
    expect(window.localStorage.getItem("zcode.voice.shortcut")).toBe("Control+Shift+Space");

    controller.setShortcut("Alt");
  });

  it("does not notify subscribers when the capture flag is unchanged", () => {
    // The settings capture effect reacts to this state; a redundant write re-rendered the
    // form, re-ran the effect and looped until React error #185.
    const controller = getVoiceDictationController();
    let notifications = 0;
    const unsubscribe = subscribeVoiceDictation(() => {
      notifications += 1;
    });

    controller.setShortcutCapturing(false);
    expect(notifications).toBe(0);

    controller.setShortcutCapturing(true);
    expect(notifications).toBe(1);

    controller.setShortcutCapturing(true);
    expect(notifications).toBe(1);

    controller.setShortcutCapturing(false);
    expect(notifications).toBe(2);

    unsubscribe();
  });

  it("ends the dictation on send, keeps the text, and drops the late final", async () => {
    installCaptureStubs();
    const port = createPort();
    let emit: (event: VoiceDictationEvent) => void = () => undefined;
    port.onEvent = vi.fn((listener: (event: VoiceDictationEvent) => void) => {
      emit = listener;
      return () => undefined;
    });
    const controller = getVoiceDictationController();
    controller.configure(port);
    await controller.refresh(true);
    controller.selectModel(installedModel.id);
    const calls = createVoiceInput();

    await controller.start();
    expect(getVoiceDictationState().status).toBe("listening");

    controller.finishForSend();

    expect(port.cancel).toHaveBeenCalledTimes(1);
    expect(calls.finish).toBe(1);
    // The inserted text stays in the message being sent: no rewrite to an empty string.
    expect(calls.apply).not.toContain("");
    expect(getVoiceDictationState().status).toBe("idle");

    emit({ type: "final", text: "late tail" });
    expect(calls.apply).toEqual([]);
    setActiveLexicalChatInput(null);
  });
});
