import { beforeEach, describe, expect, it, vi } from "vitest";

type AgentTurn = { text: string; signal?: AbortSignal; onText: (text: string) => void };

const mocks = vi.hoisted(() => ({
  pump: {
    suppressionReady: vi.fn(async () => {}),
    routeReady: vi.fn(async () => {}),
    processOutputSuppressed: vi.fn(() => true),
    writeOutputAudio: vi.fn(),
    getPlaybackState: vi.fn(() => []),
    finishOutputAudio: vi.fn(),
    clearOutputAudio: vi.fn(),
    playedAudioFrames: vi.fn(() => 0),
    queuedAudioFrames: vi.fn(() => 0),
    queuedSpeechFrames: vi.fn(() => 0),
    suspendMedia: vi.fn(async () => {}),
    stop: vi.fn(async () => {}),
  },
  pumpParams: undefined as
    | undefined
    | {
        onError(error: Error): Promise<boolean>;
        onInputAudio(audio: Buffer): void;
        onPlaybackDrained(): void;
      },
  transcribe: vi.fn(),
  synthesize: vi.fn(),
  createSynthesizer: vi.fn(),
  agentRun: vi.fn(),
  stream: {
    label: "deepgram (mulaw-8k)",
    connect: vi.fn(),
    sendAudio: vi.fn(),
    isConnected: vi.fn(() => true),
    close: vi.fn(),
  },
  streamParams: undefined as
    | undefined
    | { onSpeechStart?: () => void; onTranscript(text: string): void; onError(error: Error): void },
  hangupRequested: vi.fn(async () => {}),
}));

// mock-isolation: No capture helper or SoX runs; the fixture records what the call would play.
vi.mock("../src/audio-pump.js", () => ({
  startFaceTimeAudioPump: vi.fn((params) => {
    mocks.pumpParams = params;
    return mocks.pump;
  }),
}));

// mock-isolation: The three stages are scripted; each has its own test against its contract.
vi.mock("../src/chained-stt.js", () => ({
  createFaceTimeTranscriber: vi.fn(async () => ({
    label: "local:http test",
    transcribe: mocks.transcribe,
  })),
  openFaceTimeTranscriptionStream: vi.fn(async (params) => {
    mocks.streamParams = params;
    return mocks.stream;
  }),
}));
vi.mock("../src/chained-tts.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/chained-tts.js")>()),
  createFaceTimeSpeechSynthesizer: mocks.createSynthesizer,
}));
vi.mock("../src/chained-agent.js", () => ({
  createFaceTimeChainedAgent: vi.fn(() => ({
    agentId: "bridge",
    sessionKey: "agent:bridge:facetime:call-1",
    run: mocks.agentRun,
  })),
}));

import {
  createFaceTimeParticipantTracker,
  normalizeFaceTimeParticipants,
} from "../src/call-participants.js";
import { startFaceTimeChainedDriver } from "../src/chained-driver.js";
import { resolveFaceTimeConfig } from "../src/config.js";
import { pcm, silence, speech, wait } from "./chained-voice.test-support.js";

const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
const traced = () => logger.info.mock.calls.map(([line]) => String(line));

function startParams(voice: Record<string, unknown> = {}, overrides: Record<string, unknown> = {}) {
  return {
    config: resolveFaceTimeConfig({
      ownerHandles: ["caller@example.com"],
      // No wait for the caller to carry on, unless a test is about that wait.
      voice: {
        mode: "chained",
        greeting: "",
        ...voice,
        stt: { resumeMs: 0, ...(voice.stt as Record<string, unknown> | undefined) },
      },
    }),
    fullConfig: {} as never,
    runtime: {} as never,
    logger,
    callUUID: "call-1",
    senderId: "caller@example.com",
    captureBinary: "/capture",
    onHangupRequested: mocks.hangupRequested,
    ...overrides,
  };
}

async function startActive(voice: Record<string, unknown> = {}) {
  const driver = await startFaceTimeChainedDriver(startParams(voice));
  await driver.readyForAudio();
  driver.activate();
  return driver;
}

/** The caller says something and stops. */
const callerSays = (ms = 800) =>
  mocks.pumpParams?.onInputAudio(Buffer.concat([speech(ms), silence(1_000)]));
const audioWritten = () =>
  mocks.pump.writeOutputAudio.mock.calls.reduce((total, [audio]) => total + audio.byteLength, 0);

beforeEach(() => {
  vi.clearAllMocks();
  mocks.pumpParams = undefined;
  mocks.streamParams = undefined;
  mocks.pump.queuedAudioFrames.mockReturnValue(0);
  mocks.transcribe.mockResolvedValue("What time is it?");
  mocks.synthesize.mockImplementation(async (text: string) => ({
    pcm: pcm(text.length * 10),
    provider: "test",
  }));
  mocks.createSynthesizer.mockResolvedValue({ synthesize: mocks.synthesize });
  mocks.agentRun.mockImplementation(async (turn: AgentTurn) => {
    turn.onText("It is noon.");
    return { text: "It is noon.", hangup: false, aborted: false };
  });
});

describe("FaceTime chained driver", () => {
  it("turns a caller's sentence into an agent turn and speaks the reply", async () => {
    const driver = await startActive();
    expect(driver.realtimeActive()).toBe(true);

    callerSays();

    await vi.waitFor(() => expect(mocks.pump.finishOutputAudio).toHaveBeenCalledOnce());
    expect(mocks.transcribe).toHaveBeenCalledOnce();
    expect(mocks.agentRun.mock.calls[0]?.[0].text).toBe("What time is it?");
    expect(mocks.synthesize).toHaveBeenCalledWith("It is noon.");
    expect(audioWritten()).toBe("It is noon.".length * 10 * 48);

    mocks.pumpParams?.onPlaybackDrained();
    // Each stage's time is on one line of the call's timeline, with no words on it.
    await vi.waitFor(() =>
      expect(traced().some((line) => line.includes("turn timing:"))).toBe(true),
    );
    const timing = traced().find((line) => line.includes("turn timing:")) ?? "";
    expect(timing).toMatch(
      /stt=\d+ms agent_first_text=\d+ms agent_total=\d+ms tts_first_audio=\d+ms caller_stopped_to_first_audio=\d+ms reply=11chars outcome=played/u,
    );
    expect(traced().join("\n")).not.toContain("noon");
    expect(driver.recentTalkEvents.some((event) => event.type === "transcript.done")).toBe(true);
    await driver.close();
  });

  it("speaks the greeting once the call is audible", async () => {
    const driver = await startActive({ greeting: "Hey, I'm here." });

    await vi.waitFor(() => expect(mocks.synthesize).toHaveBeenCalledWith("Hey, I'm here."));
    await vi.waitFor(() => expect(mocks.pump.finishOutputAudio).toHaveBeenCalledOnce());
    expect(mocks.agentRun).not.toHaveBeenCalled();
    await driver.close();
  });

  it("stops the reply when the caller talks over it", async () => {
    const driver = await startActive();
    callerSays();
    await vi.waitFor(() => expect(mocks.pump.finishOutputAudio).toHaveBeenCalledOnce());

    // Still playing: the pump holds audio and has not reported the drain.
    mocks.pump.queuedAudioFrames.mockReturnValue(6_000);
    mocks.pumpParams?.onInputAudio(speech(600));

    expect(mocks.pump.clearOutputAudio).toHaveBeenCalledOnce();
    await vi.waitFor(() =>
      expect(traced().some((line) => line.includes("outcome=cancelled"))).toBe(true),
    );
    expect(traced().some((line) => line.includes("caller interrupted"))).toBe(true);
    await driver.close();
  });

  it("leaves the reply playing when barge-in is off", async () => {
    const driver = await startActive({ bargeIn: false });
    callerSays();
    await vi.waitFor(() => expect(mocks.pump.finishOutputAudio).toHaveBeenCalledOnce());
    mocks.pump.queuedAudioFrames.mockReturnValue(6_000);

    mocks.pumpParams?.onInputAudio(speech(600));

    expect(mocks.pump.clearOutputAudio).not.toHaveBeenCalled();
    await driver.close();
  });

  it("answers turns in order and sends what was said meanwhile as one message", async () => {
    let finishFirst: (() => void) | undefined;
    mocks.agentRun.mockImplementationOnce(
      async () =>
        await new Promise((resolve) => {
          finishFirst = () => resolve({ text: "", hangup: false, aborted: false });
        }),
    );
    mocks.transcribe
      .mockResolvedValueOnce("First question.")
      .mockResolvedValueOnce("Also this.")
      .mockResolvedValueOnce("And that.");
    const driver = await startActive();

    callerSays();
    await vi.waitFor(() => expect(mocks.agentRun).toHaveBeenCalledOnce());
    callerSays();
    callerSays();
    await vi.waitFor(() => expect(mocks.transcribe).toHaveBeenCalledTimes(3));
    expect(mocks.agentRun).toHaveBeenCalledOnce();

    finishFirst?.();

    await vi.waitFor(() => expect(mocks.agentRun).toHaveBeenCalledTimes(2));
    expect(mocks.agentRun.mock.calls[1]?.[0].text).toBe("Also this. And that.");
    await driver.close();
  });

  it("does not drop the rest of an answer when the caller speaks while a tool runs", async () => {
    // "Let me check." has played out and the agent is still working. The caller says "ok".
    let finish: (() => void) | undefined;
    mocks.agentRun.mockImplementationOnce(async (turn: AgentTurn) => {
      turn.onText("Let me check.");
      await new Promise<void>((resolve) => {
        finish = resolve;
      });
      turn.onText("You are free at four.");
      return { text: "Let me check. You are free at four.", hangup: false, aborted: false };
    });
    const driver = await startActive();
    callerSays();
    await vi.waitFor(() => expect(mocks.synthesize).toHaveBeenCalledWith("Let me check."));
    await vi.waitFor(() => expect(audioWritten()).toBeGreaterThan(0));

    mocks.pumpParams?.onInputAudio(speech(600));
    finish?.();

    await vi.waitFor(() => expect(mocks.synthesize).toHaveBeenCalledWith("You are free at four."));
    expect(mocks.pump.clearOutputAudio).not.toHaveBeenCalled();
    await driver.close();
  });

  it("waits for a caller who pauses mid thought and sends the whole thought as one turn", async () => {
    mocks.transcribe
      .mockResolvedValueOnce("Can you check my calendar")
      .mockResolvedValueOnce("and move the four o'clock.");
    const driver = await startActive({ stt: { resumeMs: 400 } });

    // The pause is longer than the silence that ends a turn, shorter than the wait after it.
    mocks.pumpParams?.onInputAudio(Buffer.concat([speech(800), silence(900)]));
    await vi.waitFor(() => expect(mocks.transcribe).toHaveBeenCalledOnce());
    await wait(100);
    expect(mocks.agentRun).not.toHaveBeenCalled();
    mocks.pumpParams?.onInputAudio(Buffer.concat([speech(800), silence(1_000)]));

    await vi.waitFor(() => expect(mocks.agentRun).toHaveBeenCalledOnce(), { timeout: 3_000 });
    expect(mocks.agentRun.mock.calls[0]?.[0].text).toBe(
      "Can you check my calendar and move the four o'clock.",
    );
    await driver.close();
  });

  it("apologizes when the turn fails after the agent has said part of the answer", async () => {
    mocks.agentRun.mockImplementation(async (turn: AgentTurn) => {
      turn.onText("Let me check.");
      return { text: "Let me check.", hangup: false, aborted: false, error: "tool timed out" };
    });
    const driver = await startActive();

    callerSays();

    await vi.waitFor(() =>
      expect(mocks.synthesize).toHaveBeenCalledWith("Sorry, I couldn't get an answer just now."),
    );
    expect(mocks.synthesize).toHaveBeenCalledWith("Let me check.");
    await driver.close();
  });

  it("waits for a provider's transcript of what the caller added before answering", async () => {
    const driver = await startActive({
      stt: { provider: "deepgram", providers: { deepgram: { apiKey: "key" } }, resumeMs: 200 },
    });

    // The provider has reported the first half. The caller carries on and stops again; the
    // provider's transcript of the second half is still on its way.
    mocks.streamParams?.onTranscript("Can you check my calendar");
    mocks.pumpParams?.onInputAudio(Buffer.concat([speech(800), silence(1_000)]));
    await wait(300);
    expect(mocks.agentRun).not.toHaveBeenCalled();
    mocks.streamParams?.onTranscript("and move the four o'clock.");

    await vi.waitFor(() => expect(mocks.agentRun).toHaveBeenCalledOnce(), { timeout: 3_000 });
    expect(mocks.agentRun.mock.calls[0]?.[0].text).toBe(
      "Can you check my calendar and move the four o'clock.",
    );
    await driver.close();
  });

  it("transcribes the rest of the call here when a provider's stream stays down", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const driver = await startActive({
        stt: { provider: "deepgram", providers: { deepgram: { apiKey: "key" } } },
      });
      mocks.stream.isConnected.mockReturnValue(false);
      for (let attempt = 0; attempt < 6; attempt += 1) {
        mocks.streamParams?.onError(new Error("socket closed"));
        await vi.advanceTimersByTimeAsync(2_100);
      }
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("stayed down"));

      vi.useRealTimers();
      callerSays();

      await vi.waitFor(() => expect(mocks.transcribe).toHaveBeenCalledOnce());
      await vi.waitFor(() => expect(mocks.agentRun).toHaveBeenCalledOnce());
      await driver.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("says it did not catch a turn that could not be transcribed", async () => {
    mocks.transcribe.mockRejectedValue(new Error("the transcriber is down"));
    const driver = await startActive();

    callerSays();

    await vi.waitFor(() =>
      expect(mocks.synthesize).toHaveBeenCalledWith("Sorry, I didn't catch that."),
    );
    expect(mocks.agentRun).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("the transcriber is down"));
    await driver.close();
  });

  it("reopens a transcription stream that has stayed down", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const driver = await startActive({
        stt: { provider: "deepgram", providers: { deepgram: { apiKey: "key" } } },
      });
      mocks.stream.isConnected.mockReturnValue(false);

      mocks.streamParams?.onError(new Error("socket closed"));
      await vi.advanceTimersByTimeAsync(2_100);

      expect(mocks.stream.close).toHaveBeenCalledOnce();
      expect(mocks.stream.connect).toHaveBeenCalledTimes(2);
      await driver.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("hangs up after the goodbye has been heard when the agent asks to", async () => {
    mocks.agentRun.mockImplementation(async (turn: AgentTurn) => {
      turn.onText("Talk soon.");
      return { text: "Talk soon.", hangup: true, aborted: false };
    });
    const driver = await startActive();

    callerSays();
    await vi.waitFor(() => expect(mocks.pump.finishOutputAudio).toHaveBeenCalledOnce());
    expect(mocks.hangupRequested).not.toHaveBeenCalled();

    mocks.pumpParams?.onPlaybackDrained();
    await vi.waitFor(() => expect(mocks.hangupRequested).toHaveBeenCalledOnce());
    await driver.close();
  });

  it("says so when the agent's turn fails instead of going silent", async () => {
    mocks.agentRun.mockRejectedValue(new Error("gateway unreachable"));
    const driver = await startActive();

    callerSays();

    await vi.waitFor(() =>
      expect(mocks.synthesize).toHaveBeenCalledWith("Sorry, I couldn't get an answer just now."),
    );
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("gateway unreachable"));
    await driver.close();
  });

  it("sends nothing to the agent when the transcriber heard no words", async () => {
    mocks.transcribe.mockResolvedValue("   ");
    const driver = await startActive();

    callerSays();
    await vi.waitFor(() => expect(mocks.transcribe).toHaveBeenCalledOnce());
    await wait();

    expect(mocks.agentRun).not.toHaveBeenCalled();
    await driver.close();
  });

  it("lets a transcription provider find the turns and hears the voice only", async () => {
    const driver = await startActive({
      stt: { provider: "deepgram", providers: { deepgram: { apiKey: "key" } } },
    });
    expect(mocks.stream.connect).toHaveBeenCalledOnce();

    mocks.pumpParams?.onInputAudio(Buffer.concat([speech(800), silence(1_000)]));
    expect(mocks.transcribe).not.toHaveBeenCalled();
    const sent = Buffer.concat(mocks.stream.sendAudio.mock.calls.map(([audio]) => audio));
    expect(sent.byteLength).toBeGreaterThan(0);

    mocks.streamParams?.onTranscript("Play some music.");

    await vi.waitFor(() => expect(mocks.agentRun).toHaveBeenCalledOnce());
    expect(mocks.agentRun.mock.calls[0]?.[0].text).toBe("Play some music.");
    await driver.close();
    expect(mocks.stream.close).toHaveBeenCalledOnce();
  });

  it("tells the agent who spoke once a second person has joined the call", async () => {
    const participants = createFaceTimeParticipantTracker({
      ownerHandles: ["caller@example.com"],
      names: { "caller@example.com": "Omar" },
    });
    const report = (...people: Array<[id: string, handle: string, audioPriority: number]>) =>
      participants.observe(
        normalizeFaceTimeParticipants({
          participants: people.map(([id, handle, audio_priority]) => ({
            id,
            handle,
            audio_priority,
          })),
        })!,
      );
    report(["1", "caller@example.com", 0]);
    const driver = await startFaceTimeChainedDriver(
      startParams(
        { stt: { provider: "deepgram", providers: { deepgram: { apiKey: "key" } } } },
        { participants },
      ),
    );
    await driver.readyForAudio();
    driver.activate();

    mocks.streamParams?.onTranscript("What time is it?");
    await vi.waitFor(() => expect(mocks.agentRun).toHaveBeenCalledOnce());
    // One other person on the call: the turn is sent as it was said.
    expect(mocks.agentRun.mock.calls[0]?.[0].text).toBe("What time is it?");
    const replyHeard = async (replies: number) => {
      await vi.waitFor(() => expect(mocks.pump.finishOutputAudio).toHaveBeenCalledTimes(replies));
      mocks.pumpParams?.onPlaybackDrained();
    };
    await replyHeard(1);

    report(["1", "caller@example.com", 0], ["2", "+15550142", 9]);
    mocks.streamParams?.onSpeechStart?.();
    await wait(30);
    mocks.streamParams?.onTranscript("And in Tokyo?");
    await vi.waitFor(() => expect(mocks.agentRun).toHaveBeenCalledTimes(2));
    expect(mocks.agentRun.mock.calls[1]?.[0].text).toBe("[caller ending 0142] And in Tokyo?");
    await replyHeard(2);

    report(["1", "caller@example.com", 0], ["2", "+15550142", 0]);
    // A turn also counts the quarter second before it, so the last speaker has to be quiet first.
    await wait(400);
    report(["1", "caller@example.com", 9], ["2", "+15550142", 0]);
    mocks.streamParams?.onSpeechStart?.();
    await wait(30);
    mocks.streamParams?.onTranscript("Thanks.");
    await vi.waitFor(() => expect(mocks.agentRun).toHaveBeenCalledTimes(3));
    expect(mocks.agentRun.mock.calls[2]?.[0].text).toBe("[Omar] Thanks.");
    await driver.close();
  });

  it("hears nothing until the call is active and nothing after it closes", async () => {
    const driver = await startFaceTimeChainedDriver(startParams());
    await driver.readyForAudio();

    callerSays();
    driver.activate();
    await driver.close("call-ended");
    callerSays();
    await wait();

    expect(mocks.transcribe).not.toHaveBeenCalled();
    expect(mocks.pump.suspendMedia).toHaveBeenCalledOnce();
    expect(mocks.pump.stop).toHaveBeenCalledOnce();
    expect(driver.realtimeActive()).toBe(false);
  });

  it("aborts the turn in flight when the call ends", async () => {
    let signal: AbortSignal | undefined;
    mocks.agentRun.mockImplementation(async (turn: AgentTurn) => {
      signal = turn.signal;
      return await new Promise(() => {});
    });
    const driver = await startActive();
    callerSays();
    await vi.waitFor(() => expect(mocks.agentRun).toHaveBeenCalledOnce());

    await driver.close("call-ended");

    expect(signal?.aborted).toBe(true);
  });

  it("fails the call's start when a stage cannot be made ready", async () => {
    mocks.createSynthesizer.mockRejectedValue(new Error("no speech provider is configured"));
    const onFailure = vi.fn(async () => true);
    const driver = await startFaceTimeChainedDriver(startParams({}, { onFailure }));

    await expect(driver.readyForAudio()).rejects.toThrow("no speech provider is configured");

    expect(onFailure).toHaveBeenCalledOnce();
    expect(mocks.pump.stop).toHaveBeenCalledOnce();
    expect(driver.realtimeActive()).toBe(false);
  });

  it("says that vision is unused instead of failing the call", async () => {
    const driver = await startFaceTimeChainedDriver(
      startParams({}, { videoCaptureBinary: "/video-capture" }),
    );

    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("continuing without it"));
    await driver.close();
  });
});
