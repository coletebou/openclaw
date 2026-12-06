import { beforeEach, describe, expect, it, vi } from "vitest";
import { resolveFaceTimeConfig } from "../src/config.js";
import {
  mocks,
  resetTalkDriverMocks,
  startParams,
  startReadyFaceTimeTalkDriver,
} from "./talk-driver.test-support.js";

const mouse = { provider: "elevenlabs", providers: { elevenlabs: { voiceId: "voice-1" } } };
const askVoice = (voice?: string) => ({
  itemId: "item-voice",
  callId: "call-voice",
  name: "facetime_voice",
  args: voice ? { voice } : {},
});
// What a text-to-speech provider returns for `text`: short enough to reach the call in one piece.
const spoken = (text: string) => Buffer.from(`<${text}>`);
const modelAudio = Buffer.alloc(480, 7);

describe("FaceTime talk driver character voice", () => {
  const tts = {
    prepareTtsRequest: vi.fn(),
    textToSpeechTelephony: vi.fn(),
  };
  /** Everything put into the call, in order, as text. */
  const heard = () =>
    mocks.pump.writeOutputAudio.mock.calls.map(([audio]) =>
      (audio as Buffer).equals(modelAudio) ? "(model audio)" : (audio as Buffer).toString(),
    );
  const start = async (realtime: Record<string, unknown> = {}) => {
    const driver = await startReadyFaceTimeTalkDriver(
      startParams({
        config: resolveFaceTimeConfig({
          ownerHandles: ["caller@example.com"],
          realtime: { characterVoices: { mouse }, ...realtime },
        }),
        runtime: {
          agent: {
            session: {
              resolveStorePath: vi.fn(() => "/store"),
              getSessionEntry: mocks.getSessionEntry,
            },
          },
          tts,
        } as never,
      }),
    );
    driver.activate();
    const session = mocks.sessionParams;
    if (!session) {
      throw new Error("the call has no provider session");
    }
    return { driver, session };
  };
  /** One whole reply from the provider: announced, said, and ended both ways it ends one. */
  const reply = (session: NonNullable<typeof mocks.sessionParams>, id: string, text: string) => {
    session.onEvent({ direction: "server", type: "response.created", responseId: id });
    session.audioSink.sendAudio(modelAudio);
    session.onTranscript?.("assistant", text, false);
    session.onTranscript?.("assistant", text, true);
    session.onEvent({ direction: "server", type: "response.done", responseId: id });
    session.onResponseDone?.({ status: "completed", responseId: id });
  };

  beforeEach(() => {
    resetTalkDriverMocks();
    mocks.resolveProvider.mockImplementation((() => ({
      provider: { id: "openai", voices: ["alloy", "cedar"] },
      providerConfig: { voice: "cedar" },
    })) as never);
    tts.prepareTtsRequest.mockReset().mockImplementation(async (request) => ({
      cfg: request.override ? { tts: request.override } : request.cfg,
      directives: { hasDirective: false, cleanedText: request.text },
    }));
    tts.textToSpeechTelephony.mockReset().mockImplementation(async ({ text }) => ({
      success: true,
      audioBuffer: spoken(text),
      sampleRate: 24_000,
      outputFormat: "pcm_24000",
      provider: "elevenlabs",
    }));
  });

  it("offers the characters beside the provider's voices and tells the model which they are", async () => {
    const { driver, session } = await start();

    expect(session.instructions).toContain("These voices are characters: mouse.");
    await session.onToolCall(askVoice());
    expect(mocks.bridge.submitToolResult).toHaveBeenLastCalledWith("call-voice", {
      ok: true,
      voice: "cedar",
      voices: ["alloy", "cedar", "mouse"],
    });
    // Nothing is asked of a text-to-speech provider until a character is chosen.
    expect(tts.prepareTtsRequest).not.toHaveBeenCalled();
    await driver.close();

    resetTalkDriverMocks();
    mocks.resolveProvider.mockImplementation((() => ({
      provider: { id: "openai", voices: ["alloy", "cedar"] },
      providerConfig: { voice: "cedar" },
    })) as never);
    const plain = await startReadyFaceTimeTalkDriver();
    expect(mocks.sessionParams?.instructions).not.toContain("characters");
    await plain.close();
  });

  it("speaks the model's words in the character voice and drops the model's own audio", async () => {
    const { driver, session } = await start();

    await session.onToolCall(askVoice("Mouse"));
    expect(tts.prepareTtsRequest).toHaveBeenCalledWith({ cfg: {}, override: mouse, text: "" });
    // The voice proves it can speak before the caller is promised it, and nobody hears that.
    expect(tts.textToSpeechTelephony).toHaveBeenCalledWith(
      expect.objectContaining({ text: "Okay.", cfg: { tts: mouse } }),
    );
    expect(heard()).toEqual([]);
    expect(mocks.bridge.submitToolResult).toHaveBeenLastCalledWith("call-voice", {
      ok: true,
      voice: "mouse",
      changed: true,
      message: expect.stringContaining("You now speak as mouse."),
    });
    // The provider session stays: only what the caller hears changes.
    expect(mocks.createSession).toHaveBeenCalledOnce();

    session.onEvent({ direction: "server", type: "response.created", responseId: "r1" });
    session.audioSink.sendAudio(modelAudio);
    session.onTranscript?.("assistant", "Hello there, I am the mouse. ", false);
    session.audioSink.sendAudio(modelAudio);
    session.onTranscript?.("assistant", "How can I **help**?", false);
    session.onTranscript?.("assistant", "Hello there, I am the mouse. How can I **help**?", true);
    session.onEvent({ direction: "server", type: "response.done", responseId: "r1" });
    session.onResponseDone?.({ status: "completed", responseId: "r1" });
    // The provider has finished the reply; the caller has not heard a word of it yet.
    expect(mocks.pump.finishOutputAudio).not.toHaveBeenCalled();

    await vi.waitFor(() => expect(mocks.pump.finishOutputAudio).toHaveBeenCalledOnce());
    expect(heard()).toEqual(["<Hello there, I am the mouse.>", "<How can I help?>"]);
    expect(mocks.pump.finishOutputAudio.mock.invocationCallOrder[0]).toBeGreaterThan(
      mocks.pump.writeOutputAudio.mock.invocationCallOrder[1] ?? Infinity,
    );

    await session.onToolCall(askVoice("mouse"));
    expect(mocks.bridge.submitToolResult).toHaveBeenLastCalledWith("call-voice", {
      ok: true,
      voice: "mouse",
      message: "You are already speaking in mouse. Nothing needs to change.",
    });
    await driver.close();
  });

  it("speaks replies in the order the provider made them, one after the other", async () => {
    const { driver, session } = await start();
    await session.onToolCall(askVoice("mouse"));

    // The second reply starts before the first has been spoken, as after a tool call.
    reply(session, "r1", "Let me check that for you right now.");
    reply(session, "r2", "It is a quarter past three in the afternoon.");

    await vi.waitFor(() => expect(mocks.pump.finishOutputAudio).toHaveBeenCalledTimes(2));
    expect(heard()).toEqual([
      "<Let me check that for you right now.>",
      "<It is a quarter past three in the afternoon.>",
    ]);
    expect(mocks.pump.clearOutputAudio).not.toHaveBeenCalled();
    await driver.close();
  });

  it("lets one reply wait behind the one being heard when the call decides its interruptions", async () => {
    const { driver, session } = await start({ interruption: {} });
    await session.onToolCall(askVoice("mouse"));

    reply(session, "r1", "The first reply is the one being heard.");
    reply(session, "r2", "The second reply waits behind the first.");
    reply(session, "r3", "The third reply is never spoken at all.");

    await vi.waitFor(() => expect(mocks.pump.finishOutputAudio).toHaveBeenCalledTimes(2));
    expect(heard()).toEqual([
      "<The first reply is the one being heard.>",
      "<The second reply waits behind the first.>",
    ]);
    await driver.close();
  });

  it("stops speaking when the caller interrupts, and does not speak the rest of that reply", async () => {
    const { driver, session } = await start();
    await session.onToolCall(askVoice("mouse"));

    session.onEvent({ direction: "server", type: "response.created", responseId: "r1" });
    session.onTranscript?.("assistant", "This is the first sentence of it. ", false);
    await vi.waitFor(() => expect(heard()).toEqual(["<This is the first sentence of it.>"]));
    session.audioSink.clearAudio();
    // The provider had these words ready before it learned of the interruption.
    session.onTranscript?.("assistant", "And this is the part nobody hears. ", false);
    session.onTranscript?.("assistant", "This is the first sentence of it. And this.", true);
    session.onResponseDone?.({ status: "cancelled", responseId: "r1" });

    reply(session, "r2", "Sure, go ahead and ask me that.");
    await vi.waitFor(() => expect(heard()).toHaveLength(2));
    expect(heard()).toEqual([
      "<This is the first sentence of it.>",
      "<Sure, go ahead and ask me that.>",
    ]);
    await driver.close();
  });

  it("returns to the session's own voice without opening another session", async () => {
    const { driver, session } = await start();
    await session.onToolCall(askVoice("mouse"));

    await session.onToolCall(askVoice("Cedar"));
    expect(mocks.bridge.submitToolResult).toHaveBeenLastCalledWith("call-voice", {
      ok: true,
      voice: "cedar",
      changed: true,
      message: "You speak as cedar again. Tell the caller so in one short sentence.",
    });
    expect(mocks.createSession).toHaveBeenCalledOnce();

    session.onEvent({ direction: "server", type: "response.created", responseId: "r1" });
    session.audioSink.sendAudio(modelAudio);
    session.onTranscript?.("assistant", "This is my own voice again.", true);
    expect(heard()).toEqual(["(model audio)"]);
    expect(tts.textToSpeechTelephony).toHaveBeenCalledOnce();
    await driver.close();
  });

  it("keeps the voice it had when the character cannot speak", async () => {
    tts.textToSpeechTelephony.mockResolvedValue({ success: false, error: "no API key" });
    const { driver, session } = await start();

    await session.onToolCall(askVoice("mouse"));
    expect(mocks.bridge.submitToolResult).toHaveBeenLastCalledWith("call-voice", {
      ok: false,
      error: "the voice could not be changed: no API key",
      voice: "cedar",
    });
    session.onEvent({ direction: "server", type: "response.created", responseId: "r1" });
    session.audioSink.sendAudio(modelAudio);
    expect(heard()).toEqual(["(model audio)"]);
    await driver.close();
  });

  it("goes back to the model's own voice when the character stops speaking during a call", async () => {
    const { driver, session } = await start();
    await session.onToolCall(askVoice("mouse"));
    tts.textToSpeechTelephony.mockResolvedValue({ success: false, error: "quota exceeded" });

    reply(session, "r1", "Nobody hears this reply at all.");
    await vi.waitFor(() => expect(mocks.pump.finishOutputAudio).toHaveBeenCalledOnce());
    expect(heard()).toEqual([]);

    // The caller is not left in silence for the rest of the call.
    session.onEvent({ direction: "server", type: "response.created", responseId: "r2" });
    session.audioSink.sendAudio(modelAudio);
    expect(heard()).toEqual(["(model audio)"]);
    await session.onToolCall(askVoice());
    expect(mocks.bridge.submitToolResult).toHaveBeenLastCalledWith("call-voice", {
      ok: true,
      voice: "cedar",
      voices: ["alloy", "cedar", "mouse"],
    });
    await driver.close();
  });
});
