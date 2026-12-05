import { describe, expect, it, vi } from "vitest";
import {
  createFaceTimeParticipantTracker,
  normalizeFaceTimeParticipants,
} from "../src/call-participants.js";
import { createFaceTimeTalkParticipants } from "../src/talk-participants.js";

function setup() {
  let nowMs = 0;
  const tracker = createFaceTimeParticipantTracker({
    ownerHandles: ["+15550100"],
    names: { "+15550100": "Omar" },
    now: () => nowMs,
  });
  const report = (
    atMs: number,
    ...people: Array<[id: string, handle: string, priority: number]>
  ) => {
    nowMs = atMs;
    tracker.observe(
      normalizeFaceTimeParticipants({
        participants: people.map(([id, handle, audio_priority]) => ({
          id,
          handle,
          audio_priority,
        })),
      })!,
    );
  };
  const trace: string[] = [];
  const record: string[] = [];
  const groups: boolean[] = [];
  const submitToolResult = vi.fn(async () => {});
  const remembered: Array<{ type: string; payload?: unknown }> = [];
  const talk = createFaceTimeTalkParticipants({
    participants: tracker,
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    getBridge: () => ({ submitToolResult }) as never,
    ensureTurn: () => "turn-1",
    remember: (input) => remembered.push(input),
    trace: (detail) => trace.push(detail),
    record: (detail) => record.push(detail),
    onGroup: (group) => groups.push(group),
    now: () => nowMs,
  });
  return {
    talk,
    report,
    trace,
    record,
    groups,
    submitToolResult,
    remembered,
    at: (ms: number) => {
      nowMs = ms;
    },
  };
}

describe("FaceTime realtime participants", () => {
  it("turns group mode on when a second person joins and off when they leave", () => {
    const { talk, report, trace, record, groups } = setup();
    report(0, ["1", "+15550100", 0]);
    talk.start();
    expect(groups).toEqual([]);
    report(1_000, ["1", "+15550100", 0], ["2", "+15550142", 0]);
    expect(groups).toEqual([true]);
    // Louder or quieter is not a change in who is on the call.
    report(1_250, ["1", "+15550100", 5], ["2", "+15550142", 0]);
    report(2_000, ["1", "+15550100", 0]);
    expect(groups).toEqual([true, false]);
    // The Gateway log gets counts; only the call record names people.
    expect(trace).toEqual([
      "participants: 1 other person on the call",
      "participants: 2 other people on the call",
      "participants: 1 other person on the call",
    ]);
    expect(record).toEqual([
      "participants are Omar",
      "participants are Omar, caller ending 0142",
      "participants are Omar",
    ]);
    talk.stop();
    report(3_000, ["1", "+15550100", 0], ["2", "+15550142", 0]);
    expect(groups).toEqual([true, false]);
  });

  it("stays silent on a call whose helper reports no participants", () => {
    const { talk, trace, groups } = setup();
    talk.start();
    expect(trace).toEqual([]);
    expect(groups).toEqual([]);
    expect(talk.callerSaid("Hello there.")).toBe("Hello there.");
  });

  it("names the speaker of each caller turn on a group call, in the order the turns ended", () => {
    const { talk, report, record, at } = setup();
    report(0, ["1", "+15550100", 0], ["2", "+15550142", 0]);
    talk.start();
    // Omar speaks, then the other caller, and both transcripts arrive afterwards.
    report(1_000, ["1", "+15550100", 8], ["2", "+15550142", 0]);
    at(1_000);
    talk.providerEvent("input_audio_buffer.speech_started");
    report(3_000, ["1", "+15550100", 0], ["2", "+15550142", 0]);
    at(3_000);
    talk.providerEvent("input_audio_buffer.speech_stopped");
    report(5_000, ["1", "+15550100", 0], ["2", "+15550142", 7]);
    at(5_000);
    talk.providerEvent("input_audio_buffer.speech_started");
    report(7_000, ["1", "+15550100", 0], ["2", "+15550142", 0]);
    at(7_000);
    talk.providerEvent("input_audio_buffer.speech_stopped");
    at(9_000);

    expect(talk.callerSaid("What time is it?")).toBe("[Omar] What time is it?");
    expect(talk.callerSaid("And in Tokyo?")).toBe("[caller ending 0142] And in Tokyo?");
    // A turn nobody led keeps its words and gets no name.
    at(12_000);
    talk.providerEvent("input_audio_buffer.speech_started");
    at(13_000);
    talk.providerEvent("input_audio_buffer.speech_stopped");
    at(14_000);
    expect(talk.callerSaid("Mm.")).toBe("Mm.");
    expect(record.filter((line) => line.startsWith("speaker "))).toEqual([
      "speaker Omar, 100% of the audio priority over 2000ms; now Omar=0 caller ending 0142=0",
      "speaker caller ending 0142, 100% of the audio priority over 2000ms; now Omar=0 caller ending 0142=0",
      "speaker unclear over 1000ms; now Omar=0 caller ending 0142=0",
    ]);
  });

  it("leaves a one-to-one caller's words as they were said", () => {
    const { talk, report, record, at } = setup();
    report(0, ["1", "+15550100", 4]);
    talk.start();
    at(1_000);
    talk.providerEvent("input_audio_buffer.speech_started");
    at(2_000);
    talk.providerEvent("input_audio_buffer.speech_stopped");
    expect(talk.callerSaid("What time is it?")).toBe("What time is it?");
    expect(record.some((line) => line.startsWith("speaker "))).toBe(false);
  });

  it("answers the participants tool with who is on the call and who spoke last", async () => {
    const { talk, report, submitToolResult, remembered, at } = setup();
    report(0, ["1", "+15550100", 0], ["2", "+15550142", 0]);
    talk.start();
    report(1_000, ["1", "+15550100", 0], ["2", "+15550142", 6]);
    at(1_000);
    talk.providerEvent("input_audio_buffer.speech_started");
    report(2_000, ["1", "+15550100", 0], ["2", "+15550142", 0]);
    at(2_000);
    talk.providerEvent("input_audio_buffer.speech_stopped");
    at(3_000);
    talk.callerSaid("Who am I?");

    await talk.handleTool({
      callId: "call-9",
      itemId: "item-9",
      name: "facetime_participants",
      args: {},
    });
    expect(submitToolResult).toHaveBeenCalledWith("call-9", {
      ok: true,
      groupCall: true,
      people: [
        { name: "Omar", owner: true, muted: false },
        { name: "caller ending 0142", owner: false, muted: false },
      ],
      lastSpeaker: "caller ending 0142",
      note: "Several people share this call. Answer the person who spoke; lastSpeaker is missing when it was unclear.",
    });
    expect(remembered.map((event) => event.type)).toEqual(["tool.call", "tool.result"]);
  });
});
