import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveFaceTimeConfig } from "../src/config.js";
import {
  mocks,
  resetTalkDriverMocks,
  startParams,
  startReadyFaceTimeTalkDriver,
} from "./talk-driver.test-support.js";

type Driver = Awaited<ReturnType<typeof startReadyFaceTimeTalkDriver>>;

const info = vi.fn();
const logger = { info, warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
/** A call whose plugin config has `realtime.interruption`, which is what turns all of this on. */
const callWith = (interruption?: Record<string, unknown>) =>
  startParams({
    logger,
    config: resolveFaceTimeConfig({
      ownerHandles: ["caller@example.com"],
      realtime: interruption ? { interruption } : {},
    }),
  });
/** What this feature wrote to the call's timeline, without the call and time prefix. */
const timeline = () =>
  info.mock.calls
    .map(([line]) => String(line).replace(/^\[facetime\] trace \S+ \+\d+\.\d\ds /u, ""))
    .filter((line) =>
      /^(?:interruption|group mode|reply dropped|reply not started|model finished)/u.test(line),
    );
const server = (type: string, responseId?: string) =>
  mocks.sessionParams?.onEvent({
    direction: "server",
    type,
    ...(responseId ? { responseId } : {}),
  });
const callerStarts = () => server("input_audio_buffer.speech_started");
const callerStops = () => server("input_audio_buffer.speech_stopped");
const callerSaid = (text: string) => mocks.sessionParams?.onTranscript?.("user", text, true);
/** The agent starts a reply and the caller can hear it. */
const agentSpeaks = (responseId = "reply") => {
  server("response.created", responseId);
  mocks.sessionParams?.audioSink.sendAudio(Buffer.alloc(480));
  mocks.pump.queuedAudioFrames.mockReturnValue(24 * 5_000);
  mocks.pump.queuedSpeechFrames.mockReturnValue(24 * 5_000);
};
const groupMode = (on: unknown) =>
  mocks.sessionParams?.onToolCall({
    itemId: "item-group",
    callId: "call-group",
    name: "facetime_group_mode",
    args: { on },
  });

describe("FaceTime talk driver interruption", () => {
  let driver: Driver | undefined;
  const start = async (interruption?: Record<string, unknown>) => {
    driver = await startReadyFaceTimeTalkDriver(callWith(interruption));
    vi.useFakeTimers();
  };

  beforeEach(() => {
    resetTalkDriverMocks();
    mocks.pump.playedAudioFrames.mockReturnValue(0);
    mocks.pump.queuedAudioFrames.mockReturnValue(0);
  });
  afterEach(async () => {
    try {
      await driver?.close();
    } finally {
      driver = undefined;
      vi.useRealTimers();
    }
  });

  it("leaves interruption to the provider when the config has no interruption block", async () => {
    await start();

    expect(Object.keys(mocks.sessionParams ?? {})).not.toContain("interruptResponseOnInputAudio");
    expect(mocks.sessionParams?.tools?.map((tool) => tool.name)).not.toContain(
      "facetime_group_mode",
    );
    expect(mocks.sessionParams?.instructions).not.toContain("Group calls:");

    agentSpeaks();
    callerStarts();
    await vi.advanceTimersByTimeAsync(5_000);
    callerStops();
    callerSaid("Lux, stop.");

    expect(mocks.bridge.handleBargeIn).not.toHaveBeenCalled();
    expect(timeline()).toEqual([]);
  });

  it("takes interruption over from the provider and interrupts a single caller at once", async () => {
    await start({});

    expect(mocks.sessionParams?.interruptResponseOnInputAudio).toBe(false);
    agentSpeaks();
    callerStarts();

    expect(mocks.bridge.handleBargeIn).toHaveBeenCalledExactlyOnceWith({
      audioPlaybackActive: true,
      force: true,
    });
    expect(timeline()).toEqual([]);
  });

  it("offers the group mode tool, which the model cannot be promised without tool calls", async () => {
    await start({});
    expect(mocks.sessionParams?.tools?.map((tool) => tool.name)).toContain("facetime_group_mode");
    expect(mocks.sessionParams?.instructions).toContain(
      "- When more than one person is on the call, or the caller asks for group mode, call facetime_group_mode with on true yourself, once, without delegating.",
    );
    await driver?.close();
    vi.useRealTimers();

    resetTalkDriverMocks();
    mocks.resolveProvider.mockImplementationOnce((() => ({
      provider: { id: "openai" },
      providerConfig: {},
      capabilities: { supportsToolCalls: false },
    })) as never);
    await start({});
    expect(mocks.sessionParams?.tools?.map((tool) => tool.name)).not.toContain(
      "facetime_group_mode",
    );
    expect(mocks.sessionParams?.instructions).not.toContain("Group calls:");
  });

  it("in group mode interrupts only once the caller has spoken for the hold", async () => {
    await start({});
    await groupMode(true);
    expect(mocks.bridge.submitToolResult).toHaveBeenLastCalledWith("call-group", {
      ok: true,
      groupMode: true,
    });
    expect(mocks.consult).not.toHaveBeenCalled();

    agentSpeaks();
    callerStarts();
    await vi.advanceTimersByTimeAsync(1_499);
    expect(mocks.bridge.handleBargeIn).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);

    expect(mocks.bridge.handleBargeIn).toHaveBeenCalledExactlyOnceWith({
      audioPlaybackActive: true,
      force: true,
    });
    // The caller's words arrive later and must not interrupt the reply to them.
    callerStops();
    callerSaid("Wait, stop, I have a question.");
    expect(mocks.bridge.handleBargeIn).toHaveBeenCalledOnce();
    expect(timeline()).toEqual(["group mode on", "interruption after 1500ms of caller speech"]);
  });

  it("ignores a caller sound shorter than the hold", async () => {
    await start({ groupHoldMs: 800 });
    await groupMode(true);
    agentSpeaks();

    callerStarts();
    await vi.advanceTimersByTimeAsync(590);
    callerStops();
    callerSaid("Thanks.");
    await vi.advanceTimersByTimeAsync(2_000);

    expect(mocks.bridge.handleBargeIn).not.toHaveBeenCalled();
    expect(timeline()).toEqual([
      "group mode on",
      "interruption ignored: 590ms of caller sound, under 800ms",
    ]);
  });

  it.each([
    ["the agent's name when it has none configured", undefined, undefined, "Hey LUX!"],
    ["the agent's configured name", "Nova", undefined, "nova, one second"],
    ["a default phrase across a line of speech", undefined, undefined, "Oh, hold  on a second."],
    ["a configured word", undefined, ["pineapple"], "Pineapple."],
  ] as const)("stops for %s in a short remark", async (_case, name, words, said) => {
    resetTalkDriverMocks();
    mocks.resolveAgentIdentity.mockReturnValue(name ? { name } : undefined);
    await start(words ? { words: [...words] } : {});
    await groupMode(true);
    agentSpeaks();
    callerStarts();
    await vi.advanceTimersByTimeAsync(400);
    callerStops();

    callerSaid(said);

    expect(mocks.bridge.handleBargeIn).toHaveBeenCalledExactlyOnceWith({
      audioPlaybackActive: true,
      force: true,
    });
    expect(timeline()).toEqual([
      "group mode on",
      "interruption ignored: 400ms of caller sound, under 1500ms",
      "interruption by a stop word",
    ]);
  });

  it.each([
    ["a stop word inside another word", undefined, "We waited at the bus stopover."],
    ["a default word once words are configured", ["pineapple"], "Lux, stop."],
  ] as const)("keeps speaking through %s", async (_case, words, said) => {
    await start(words ? { words: [...words] } : {});
    await groupMode(true);
    agentSpeaks();
    callerStarts();
    await vi.advanceTimersByTimeAsync(400);
    callerStops();

    callerSaid(said);

    expect(mocks.bridge.handleBargeIn).not.toHaveBeenCalled();
  });

  it("does not report a failure when the provider will not answer an ignored sound", async () => {
    const refused = new Error(
      "Conversation already has an active response in progress: resp_1. Wait until the response is finished before creating a new one.",
    );
    await start({});
    await groupMode(true);
    agentSpeaks();
    callerStarts();
    await vi.advanceTimersByTimeAsync(400);
    callerStops();
    logger.warn.mockClear();
    mocks.sessionParams?.onError?.(refused);

    expect(logger.warn).not.toHaveBeenCalled();
    expect(timeline()).toEqual([
      "group mode on",
      "interruption ignored: 400ms of caller sound, under 1500ms",
      "reply not started: the agent was still answering",
    ]);
    // Any other provider error is still one.
    mocks.sessionParams?.onError?.(new Error("server had an error"));
    expect(logger.warn).toHaveBeenCalledExactlyOnceWith(
      "[facetime] realtime bridge failed: server had an error",
    );
    await driver?.close();
    vi.useRealTimers();

    // Without the interruption block the provider owns interruptions, and the refusal is news.
    resetTalkDriverMocks();
    logger.warn.mockClear();
    await start();
    mocks.sessionParams?.onError?.(refused);
    expect(logger.warn).toHaveBeenCalledOnce();
  });

  it("does not take a stop word in the caller's own turn for an interruption", async () => {
    await start({});
    await groupMode(true);

    // The agent is silent: the caller asks, and the agent's reply starts before the words arrive.
    callerStarts();
    await vi.advanceTimersByTimeAsync(700);
    callerStops();
    agentSpeaks();
    callerSaid("Wait, what did Lux say about the stop?");

    expect(mocks.bridge.handleBargeIn).not.toHaveBeenCalled();
    expect(timeline()).toEqual(["group mode on"]);
  });

  it("turns group mode off again, and refuses a request that names no state", async () => {
    await start({});
    await groupMode(true);
    await groupMode("yes");
    expect(mocks.bridge.submitToolResult).toHaveBeenLastCalledWith("call-group", {
      ok: false,
      error: "on must be true or false",
      groupMode: true,
    });
    await groupMode(false);
    expect(mocks.bridge.submitToolResult).toHaveBeenLastCalledWith("call-group", {
      ok: true,
      groupMode: false,
    });

    agentSpeaks();
    callerStarts();

    expect(mocks.bridge.handleBargeIn).toHaveBeenCalledOnce();
    expect(timeline()).toEqual(["group mode on", "group mode off"]);
  });

  it("holds a single caller too when holdMs is set", async () => {
    await start({ holdMs: 300 });
    agentSpeaks();

    callerStarts();
    await vi.advanceTimersByTimeAsync(299);
    expect(mocks.bridge.handleBargeIn).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);

    expect(mocks.bridge.handleBargeIn).toHaveBeenCalledOnce();
    expect(timeline()).toEqual(["interruption after 300ms of caller speech"]);
  });

  it("does not interrupt when the hold ends after the agent has finished", async () => {
    await start({ holdMs: 300 });
    callerStarts();
    await vi.advanceTimersByTimeAsync(300);

    expect(mocks.bridge.handleBargeIn).not.toHaveBeenCalled();
    expect(timeline()).toEqual([]);
  });

  it.each([
    ["the call closes", async () => await driver?.close()],
    ["the provider session loses its continuity", () => server("session.continuity.reset")],
  ] as const)("forgets the caller sound under way when %s", async (_case, end) => {
    await start({ holdMs: 300 });
    agentSpeaks();
    callerStarts();

    await end();
    agentSpeaks("next");
    await vi.advanceTimersByTimeAsync(300);

    expect(mocks.bridge.handleBargeIn).not.toHaveBeenCalled();
    expect(timeline()).toEqual([]);
  });

  describe("replies that start under a finished one", () => {
    const begin = (id: string) => server("response.created", id);
    const audio = () => mocks.sessionParams?.audioSink.sendAudio(Buffer.alloc(480));
    const end = (id: string) => {
      mocks.sessionParams?.onResponseDone?.({ status: "completed", responseId: id });
      server("response.done", id);
    };
    const reply = (id: string) => {
      begin(id);
      audio();
      end(id);
    };
    /** A finished reply with ten seconds still to be heard: past the 8 s a filler line gets. */
    const longReply = () => {
      begin("long");
      audio();
      mocks.pump.queuedAudioFrames.mockReturnValue(24 * 10_000);
      end("long");
    };

    it("plays the finished reply out, and keeps one reply waiting behind it", async () => {
      await start({});
      longReply();
      reply("waiting");
      expect(mocks.pump.writeOutputAudio).toHaveBeenCalledTimes(2);
      reply("dropped");
      reply("also-dropped");
      expect(mocks.pump.writeOutputAudio).toHaveBeenCalledTimes(2);

      // The first reply has ended and the waiting one is being heard: the next one may wait.
      mocks.pump.playedAudioFrames.mockReturnValue(24 * 10_000);
      reply("next");

      expect(mocks.pump.writeOutputAudio).toHaveBeenCalledTimes(3);
      expect(mocks.pump.clearOutputAudio).not.toHaveBeenCalled();
      expect(timeline()).toEqual([
        "reply dropped: one already queued",
        "reply dropped: one already queued",
      ]);
    });

    it("does not count a tool call without speech as the reply that waits", async () => {
      await start({});
      longReply();
      begin("tool-call");
      end("tool-call");
      reply("answer");

      expect(mocks.pump.writeOutputAudio).toHaveBeenCalledTimes(2);
      expect(mocks.pump.clearOutputAudio).not.toHaveBeenCalled();
      expect(timeline()).toEqual([]);
    });

    it("still cuts a reply of more than 8 s off without the interruption block", async () => {
      await start();
      longReply();
      reply("next");

      expect(mocks.pump.clearOutputAudio).toHaveBeenCalledOnce();
      expect(timeline()).toEqual([]);
    });
  });

  it("reports no dropped speech for a reply that was heard to its end", async () => {
    await start();
    server("response.created", "reply");
    mocks.sessionParams?.audioSink.sendAudio(Buffer.alloc(480));
    mocks.pump.queuedAudioFrames.mockReturnValue(24 * 1_712);
    mocks.sessionParams?.onResponseDone?.({ status: "completed", responseId: "reply" });

    // The speech has been heard; the silence that flushes SoX is still queued.
    mocks.pump.playedAudioFrames.mockReturnValue(24 * 1_200);
    mocks.pump.queuedAudioFrames.mockReturnValue(24 * 512);
    mocks.pump.queuedSpeechFrames.mockReturnValue(0);
    mocks.pumpParams?.onPlaybackDrained({ generation: 1, playedFrames: 24 * 1_200 });

    expect(timeline()).toEqual(["model finished speaking: 1200ms heard, 0ms dropped"]);
  });
});
