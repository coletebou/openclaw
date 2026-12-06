import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createFaceTimeParticipantTracker,
  normalizeFaceTimeParticipants,
} from "../src/call-participants.js";
import { resolveFaceTimeConfig } from "../src/config.js";
import {
  mocks,
  resetTalkDriverMocks,
  startParams,
  startReadyFaceTimeTalkDriver,
} from "./talk-driver.test-support.js";

type Driver = Awaited<ReturnType<typeof startReadyFaceTimeTalkDriver>>;
type Person = [id: string, handle: string, audioPriority: number];

const OMAR: [string, string] = ["1", "+15550100"];
const GUEST: [string, string] = ["2", "+15550142"];
const info = vi.fn();
const logger = { info, warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
const timeline = () =>
  info.mock.calls
    .map(([line]) => String(line).replace(/^\[facetime\] trace \S+ \+\d+\.\d\ds /u, ""))
    .filter((line) => /^(?:interruption|group mode|participants)/u.test(line));
const server = (type: string, responseId?: string) =>
  mocks.sessionParams?.onEvent({
    direction: "server",
    type,
    ...(responseId ? { responseId } : {}),
  });
const agentSpeaks = () => {
  server("response.created", "reply");
  mocks.sessionParams?.audioSink.sendAudio(Buffer.alloc(480));
  mocks.pump.queuedAudioFrames.mockReturnValue(24 * 5_000);
  mocks.pump.queuedSpeechFrames.mockReturnValue(24 * 5_000);
};
const toolNames = () => mocks.sessionParams?.tools?.map((tool) => tool.name);

describe("FaceTime talk driver participants", () => {
  let driver: Driver | undefined;
  let tracker: ReturnType<typeof createFaceTimeParticipantTracker>;
  const on = (...people: Person[]) =>
    tracker.observe(
      normalizeFaceTimeParticipants({
        participants: people.map(([id, handle, audio_priority]) => ({
          id,
          handle,
          audio_priority,
        })),
      })!,
    );
  /** A call on a helper that reports participants, with the people already on it. */
  const start = async (interruption: Record<string, unknown> | undefined, ...people: Person[]) => {
    on(...people);
    driver = await startReadyFaceTimeTalkDriver(
      startParams({
        logger,
        participants: tracker,
        config: resolveFaceTimeConfig({
          ownerHandles: ["+15550100"],
          participants: { names: { "+15550100": "Omar" } },
          realtime: interruption ? { interruption } : {},
        }),
      }),
    );
    vi.useFakeTimers();
  };

  beforeEach(() => {
    resetTalkDriverMocks();
    mocks.pump.playedAudioFrames.mockReturnValue(0);
    mocks.pump.queuedAudioFrames.mockReturnValue(0);
    tracker = createFaceTimeParticipantTracker({
      ownerHandles: ["+15550100"],
      names: { "+15550100": "Omar" },
    });
  });
  afterEach(async () => {
    try {
      await driver?.close();
    } finally {
      driver = undefined;
      vi.useRealTimers();
    }
  });

  it("offers the participants tool only on a helper that reports participants", async () => {
    driver = await startReadyFaceTimeTalkDriver(startParams({ logger, participants: tracker }));
    expect(toolNames()).not.toContain("facetime_participants");
    expect(mocks.sessionParams?.instructions).not.toContain("People on the call:");
    await driver.close();

    resetTalkDriverMocks();
    await start(undefined, [...OMAR, 0]);
    expect(toolNames()).toContain("facetime_participants");
    expect(mocks.sessionParams?.instructions).toContain(
      "- More than one person can join this call. When you hear a voice that is not your owner's, or someone asks who is on the call, call facetime_participants yourself, without delegating: it lists who is on the call, which of them is your owner, and who spoke last.",
    );
    // Without the interruption block the provider still decides interruptions.
    expect(Object.keys(mocks.sessionParams ?? {})).not.toContain("interruptResponseOnInputAudio");
    expect(timeline()).toEqual(["participants: 1 other person on the call"]);
  });

  it("turns group mode on by itself when a second person joins, and off when they leave", async () => {
    await start({}, [...OMAR, 0]);
    expect(mocks.sessionParams?.instructions).toContain(
      "- The call turns group mode on by itself when more than one other person joins.",
    );

    on([...OMAR, 0], [...GUEST, 0]);
    agentSpeaks();
    server("input_audio_buffer.speech_started");
    await vi.advanceTimersByTimeAsync(1_499);
    expect(mocks.bridge.handleBargeIn).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(mocks.bridge.handleBargeIn).toHaveBeenCalledExactlyOnceWith({
      audioPlaybackActive: true,
      force: true,
    });
    server("input_audio_buffer.speech_stopped");

    // The model cannot turn off what the call itself sees.
    await mocks.sessionParams?.onToolCall({
      itemId: "item-group",
      callId: "call-group",
      name: "facetime_group_mode",
      args: { on: false },
    });
    expect(mocks.bridge.submitToolResult).toHaveBeenLastCalledWith("call-group", {
      ok: true,
      groupMode: true,
      note: "More than one other person is on the call, so group mode stays on.",
    });

    on([...OMAR, 0]);
    mocks.bridge.handleBargeIn.mockClear();
    agentSpeaks();
    server("input_audio_buffer.speech_started");
    expect(mocks.bridge.handleBargeIn).toHaveBeenCalledOnce();
    expect(timeline()).toEqual([
      "participants: 1 other person on the call",
      "participants: 2 other people on the call",
      "group mode on: more than one other person is on the call",
      "interruption after 1500ms of caller speech",
      "group mode on",
      "participants: 1 other person on the call",
      "group mode off: one other person is left on the call",
    ]);
    // The Gateway log never names the people on a call.
    expect(info.mock.calls.flat().join("\n")).not.toMatch(/Omar|0142|5550/u);
  });

  it("gives the agent each group-call turn with its speaker's name", async () => {
    mocks.consult.mockResolvedValue({ text: "Noon." });
    await start(undefined, [...OMAR, 0], [...GUEST, 0]);

    on([...OMAR, 0], [...GUEST, 6]);
    server("input_audio_buffer.speech_started");
    await vi.advanceTimersByTimeAsync(2_000);
    on([...OMAR, 0], [...GUEST, 0]);
    server("input_audio_buffer.speech_stopped");
    await vi.advanceTimersByTimeAsync(700);
    mocks.sessionParams?.onTranscript?.("user", "What time is it in Tokyo?", true);
    mocks.sessionParams?.onTranscript?.("assistant", "Let me check.", true);

    void mocks.sessionParams?.onToolCall({
      itemId: "item-consult",
      callId: "call-consult",
      name: "openclaw_agent_consult",
      args: { question: "time in Tokyo" },
    });
    await vi.waitFor(() => expect(mocks.consult).toHaveBeenCalledOnce());
    const consulted = mocks.consult.mock.calls[0]?.[0] as {
      transcript: Array<{ role: string; text: string }>;
    };
    expect(consulted.transcript.map(({ role, text }) => `${role}: ${text}`)).toEqual([
      "user: [caller ending 0142] What time is it in Tokyo?",
      "assistant: Let me check.",
    ]);

    await mocks.sessionParams?.onToolCall({
      itemId: "item-who",
      callId: "call-who",
      name: "facetime_participants",
      args: {},
    });
    expect(mocks.bridge.submitToolResult).toHaveBeenCalledWith("call-who", {
      ok: true,
      groupCall: true,
      people: [
        { name: "Omar", owner: true, muted: false },
        { name: "caller ending 0142", owner: false, muted: false },
      ],
      lastSpeaker: "caller ending 0142",
      note: "Several people share this call. Answer the person who spoke; lastSpeaker is missing when it was unclear.",
    });
    expect(mocks.consult).toHaveBeenCalledOnce();
  });
});
