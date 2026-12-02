import { beforeEach, describe, expect, it, vi } from "vitest";
import { resolveFaceTimeConfig } from "../src/config.js";
import {
  mocks,
  resetTalkDriverMocks,
  startParams,
  startReadyFaceTimeTalkDriver,
} from "./talk-driver.test-support.js";

type SessionParams = NonNullable<typeof mocks.sessionParams>;

const voices = ["alloy", "cedar", "marin"];
const askVoice = (voice?: string) => ({
  itemId: "item-voice",
  callId: "call-voice",
  name: "facetime_voice",
  args: voice ? { voice } : {},
});
const replacementBridge = () => ({
  bridge: { supportsToolResultContinuation: false },
  close: vi.fn(),
  connect: vi.fn(async () => {}),
  sendAudio: vi.fn(),
  setMediaTimestamp: vi.fn(),
  submitToolResult: vi.fn(),
  triggerGreeting: vi.fn(),
});

describe("FaceTime talk driver voice", () => {
  // The call's first provider session is the shared fixture bridge; a voice change opens another.
  let sessions: Array<{ params: SessionParams; bridge: ReturnType<typeof replacementBridge> }>;

  beforeEach(() => {
    resetTalkDriverMocks();
    sessions = [];
    // Like the real providers, this one reads a configured speakerVoice before voice.
    mocks.resolveProvider.mockImplementation(((request: {
      providerConfigs?: Record<string, { speakerVoice?: string }>;
      providerConfigOverrides?: { voice?: string; speakerVoice?: string };
    }) => ({
      provider: { id: "openai", voices },
      providerConfig: {
        voice:
          request.providerConfigOverrides?.speakerVoice ??
          request.providerConfigs?.openai?.speakerVoice ??
          request.providerConfigOverrides?.voice ??
          "Cedar",
      },
    })) as never);
    mocks.createSession.mockImplementation((params: SessionParams) => {
      const bridge = sessions.length === 0 ? mocks.bridge : replacementBridge();
      sessions.push({ params, bridge });
      mocks.sessionParams ??= params;
      return bridge;
    });
  });

  it("tells the model its voices itself, and offers no voice tool without a catalog", async () => {
    const driver = await startReadyFaceTimeTalkDriver();
    const first = sessions[0]?.params;

    expect(first?.tools?.map((tool) => tool.name)).toContain("facetime_voice");
    expect(first?.instructions).toContain("Voice:");

    await first?.onToolCall(askVoice());
    expect(mocks.bridge.submitToolResult).toHaveBeenLastCalledWith("call-voice", {
      ok: true,
      voice: "cedar",
      voices,
    });
    await first?.onToolCall(askVoice("nova"));
    expect(mocks.bridge.submitToolResult).toHaveBeenLastCalledWith("call-voice", {
      ok: false,
      error: 'no voice named "nova"',
      voices,
    });
    await first?.onToolCall(askVoice("Cedar"));
    expect(mocks.bridge.submitToolResult).toHaveBeenLastCalledWith("call-voice", {
      ok: true,
      voice: "cedar",
      message: "You are already speaking in cedar. Nothing needs to change.",
    });
    expect(mocks.consult).not.toHaveBeenCalled();
    expect(sessions).toHaveLength(1);
    await driver.close();

    resetTalkDriverMocks();
    mocks.resolveProvider.mockImplementation((() => ({
      provider: { id: "openai" },
      providerConfig: {},
    })) as never);
    const withoutCatalog = await startReadyFaceTimeTalkDriver();
    expect(mocks.sessionParams?.tools?.map((tool) => tool.name)).not.toContain("facetime_voice");
    expect(mocks.sessionParams?.instructions).not.toContain("Voice:");
    await withoutCatalog.close();

    // Voices alone are not enough: a model that cannot call tools is not promised one.
    resetTalkDriverMocks();
    mocks.resolveProvider.mockImplementation((() => ({
      provider: { id: "openai", voices },
      providerConfig: { voice: "cedar" },
      capabilities: { supportsToolCalls: false },
    })) as never);
    const withoutTools = await startReadyFaceTimeTalkDriver();
    expect(mocks.sessionParams?.tools?.map((tool) => tool.name)).not.toContain("facetime_voice");
    expect(mocks.sessionParams?.instructions).not.toContain("Voice:");
    await withoutTools.close();
  });

  it("moves the call to a session in the new voice, which confirms the change", async () => {
    const driver = await startReadyFaceTimeTalkDriver();
    driver.activate();
    const first = sessions[0]?.params;
    first?.onTranscript?.("user", "Use <marin> instead", true);
    // The old connection may take its time to close; the confirmation does not wait for it.
    mocks.bridge.close.mockReturnValueOnce(new Promise(() => {}));

    const change = first?.onToolCall(askVoice("Marin"));
    await vi.waitFor(() => expect(sessions).toHaveLength(2));
    const next = sessions[1];

    expect(mocks.resolveProvider).toHaveBeenLastCalledWith(
      expect.objectContaining({
        providerConfigOverrides: { voice: "marin", speakerVoice: "marin" },
      }),
    );
    // The new session knows what was said, as quoted history that cannot pass for instructions.
    expect(next?.params.instructions).toContain('"text":"Use \\u003cmarin\\u003e instead"');
    // It is told the request is done, so it does not ask for the same voice again.
    expect(next?.params.instructions).toContain("you now speak as marin");
    expect(first?.instructions).not.toContain("you now speak as");
    expect(next?.params.tools?.map((tool) => tool.name)).toContain("facetime_voice");

    // Until it is ready the call stays on the first session, and the new one is silent.
    expect(next?.params.audioSink.isOpen()).toBe(false);
    next?.params.audioSink.sendAudio(Buffer.alloc(480));
    expect(mocks.pump.writeOutputAudio).not.toHaveBeenCalled();
    mocks.pumpParams?.onInputAudio(Buffer.alloc(960));
    expect(mocks.bridge.sendAudio).toHaveBeenCalledOnce();
    expect(next?.bridge.sendAudio).not.toHaveBeenCalled();
    expect(mocks.bridge.close).not.toHaveBeenCalled();

    next?.params.onReady();
    await change;

    expect(mocks.bridge.close).toHaveBeenCalledOnce();
    expect(mocks.pump.clearOutputAudio).toHaveBeenCalled();
    // The session that asked is gone, so the new one speaks the answer.
    expect(mocks.bridge.submitToolResult).not.toHaveBeenCalled();
    expect(next?.bridge.triggerGreeting).toHaveBeenCalledWith(expect.stringContaining("marin"));

    // The call now hears and speaks through the new session only.
    mocks.pumpParams?.onInputAudio(Buffer.alloc(960));
    expect(next?.bridge.sendAudio).toHaveBeenCalledOnce();
    expect(mocks.bridge.sendAudio).toHaveBeenCalledOnce();
    first?.audioSink.sendAudio(Buffer.alloc(480));
    expect(mocks.pump.writeOutputAudio).not.toHaveBeenCalled();
    next?.params.audioSink.sendAudio(Buffer.alloc(480));
    expect(mocks.pump.writeOutputAudio).toHaveBeenCalledOnce();

    // The first session ending is the change completing, not the call failing.
    first?.onClose("completed");
    expect(mocks.pump.suspendMedia).not.toHaveBeenCalled();
    expect(driver.realtimeActive()).toBe(true);

    await next?.params.onToolCall(askVoice());
    expect(next?.bridge.submitToolResult).toHaveBeenLastCalledWith("call-voice", {
      ok: true,
      voice: "marin",
      voices,
    });

    await driver.close();
    expect(next?.bridge.close).toHaveBeenCalled();
  });

  it("keeps the call and its voice when the new session cannot start", async () => {
    const warn = vi.fn();
    const driver = await startReadyFaceTimeTalkDriver(
      startParams({ logger: { ...console, warn } }),
    );
    const first = sessions[0]?.params;
    mocks.createSession.mockImplementationOnce((params: SessionParams) => {
      const bridge = replacementBridge();
      bridge.connect.mockRejectedValue(new Error("no route to the provider"));
      sessions.push({ params, bridge });
      return bridge;
    });

    await first?.onToolCall(askVoice("marin"));

    expect(sessions[1]?.bridge.close).toHaveBeenCalledOnce();
    expect(mocks.bridge.close).not.toHaveBeenCalled();
    expect(mocks.bridge.submitToolResult).toHaveBeenLastCalledWith("call-voice", {
      ok: false,
      error: "the voice could not be changed: no route to the provider",
      voice: "cedar",
    });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("voice change to marin failed"));
    // The discarded session closing must not take the call with it.
    sessions[1]?.params.onClose("error");
    expect(mocks.pump.suspendMedia).not.toHaveBeenCalled();
    expect(driver.realtimeActive()).toBe(true);
    await driver.close();
  });

  it("changes a voice set as the provider's speakerVoice, and claims no change it did not get", async () => {
    const driver = await startReadyFaceTimeTalkDriver(
      startParams({
        config: resolveFaceTimeConfig({
          realtime: { providers: { openai: { speakerVoice: "alloy" } } },
        }),
      }),
    );
    const first = sessions[0]?.params;
    await first?.onToolCall(askVoice());
    expect(mocks.bridge.submitToolResult).toHaveBeenLastCalledWith(
      "call-voice",
      expect.objectContaining({ voice: "alloy" }),
    );

    const change = first?.onToolCall(askVoice("marin"));
    await vi.waitFor(() => expect(sessions).toHaveLength(2));
    sessions[1]?.params.onReady();
    await change;
    expect(sessions[1]?.bridge.triggerGreeting).toHaveBeenCalledOnce();

    // A provider that keeps its own voice gets no session, and the caller is told.
    mocks.resolveProvider.mockImplementation((() => ({
      provider: { id: "openai", voices },
      providerConfig: { voice: "marin" },
    })) as never);
    await sessions[1]?.params.onToolCall(askVoice("cedar"));
    expect(sessions).toHaveLength(2);
    expect(sessions[1]?.bridge.submitToolResult).toHaveBeenLastCalledWith("call-voice", {
      ok: false,
      error: "the voice could not be changed: the provider did not select that voice",
      voice: "marin",
    });
    await driver.close();
  });

  it("gives up a voice change when the call ends first", async () => {
    const driver = await startReadyFaceTimeTalkDriver();
    const change = sessions[0]?.params.onToolCall(askVoice("marin"));
    await vi.waitFor(() => expect(sessions).toHaveLength(2));

    await driver.close("hangup");
    await change;

    expect(sessions[1]?.bridge.close).toHaveBeenCalledOnce();
    expect(sessions[1]?.bridge.triggerGreeting).not.toHaveBeenCalled();
    // A session that becomes ready after the call ended never speaks into it.
    sessions[1]?.params.onReady();
    expect(sessions[1]?.params.audioSink.isOpen()).toBe(false);
  });
});
