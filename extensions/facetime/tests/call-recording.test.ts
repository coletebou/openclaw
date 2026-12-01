import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { useAutoCleanupTempDirTracker } from "openclaw/plugin-sdk/test-env";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFaceTimeCallRecording } from "../src/call-recording.js";

const START = 1_700_000_000_000;
// 24 kHz mono PCM16: 48 bytes a millisecond.
const tone = (ms: number, value: number) => {
  const pcm = Buffer.alloc(ms * 48);
  for (let offset = 0; offset < pcm.byteLength; offset += 2) {
    pcm.writeInt16LE(value, offset);
  }
  return pcm;
};

describe("FaceTime call recording", () => {
  const tempDirs = useAutoCleanupTempDirTracker(afterEach);
  const warn = vi.fn();
  let dir: string;
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(START);
    warn.mockReset();
    dir = tempDirs.make("openclaw-facetime-recording-");
  });
  afterEach(() => vi.useRealTimers());
  const start = () =>
    createFaceTimeCallRecording({ dir, callUUID: "CALL-1", logger: { ...console, warn } });
  const sampleAt = (file: string, ms: number) => readFileSync(join(dir, file)).readInt16LE(ms * 48);

  it("places both voices on one clock and says how the files line up", async () => {
    const recording = start();

    // The caller speaks in real time: each chunk arrives as it ends.
    vi.setSystemTime(START + 20);
    recording.callerAudio(tone(20, 100));
    vi.setSystemTime(START + 43); // three milliseconds late: still the same stretch of speech
    recording.callerAudio(tone(20, 200));
    vi.setSystemTime(START + 1_020); // nothing arrived for a second: the gap stays silent
    recording.callerAudio(tone(20, 300));
    // The agent's speech arrives early, stamped with when the caller hears it.
    recording.agentAudio(tone(100, 7), START + 500);
    recording.videoStarted(START + 250);
    vi.setSystemTime(START + 2_000);
    await recording.stop();

    expect(sampleAt("caller.pcm", 0)).toBe(100);
    expect(sampleAt("caller.pcm", 20)).toBe(200);
    expect(sampleAt("caller.pcm", 39)).toBe(200);
    expect(sampleAt("caller.pcm", 500)).toBe(0);
    expect(sampleAt("caller.pcm", 1_000)).toBe(300);
    expect(sampleAt("agent.pcm", 499)).toBe(0);
    expect(sampleAt("agent.pcm", 500)).toBe(7);
    expect(statSync(join(dir, "agent.pcm")).size).toBe(600 * 48);
    expect(JSON.parse(readFileSync(join(dir, "recording.json"), "utf8"))).toEqual({
      version: 1,
      call: "CALL-1",
      startedAtMs: START,
      endedAtMs: START + 2_000,
      audio: {
        format: "s16le",
        sampleRateHz: 24_000,
        channels: 1,
        caller: "caller.pcm",
        agent: "agent.pcm",
      },
      video: { file: "video.mov", startedAtMs: START + 250 },
    });
    expect(warn).not.toHaveBeenCalled();
  });

  it("drops the agent speech the caller never heard when they interrupt", async () => {
    const recording = start();

    recording.agentAudio(tone(1_000, 7), START + 100); // heard from 100 ms to 1100 ms
    vi.setSystemTime(START + 400);
    recording.agentCleared(); // interrupted 300 ms in
    recording.agentAudio(tone(50, 9), START + 900); // the next answer
    vi.setSystemTime(START + 1_000);
    await recording.stop();

    expect(sampleAt("agent.pcm", 399)).toBe(7);
    expect(sampleAt("agent.pcm", 400)).toBe(0);
    expect(sampleAt("agent.pcm", 899)).toBe(0);
    expect(sampleAt("agent.pcm", 900)).toBe(9);
    expect(statSync(join(dir, "agent.pcm")).size).toBe(950 * 48);
    // No movie was started, so the manifest names none.
    expect(JSON.parse(readFileSync(join(dir, "recording.json"), "utf8"))).not.toHaveProperty(
      "video",
    );
  });

  it("gives up quietly when the folder cannot be written, and writes no manifest", async () => {
    dir = join(dir, "missing");
    const recording = start();

    recording.callerAudio(tone(20, 100));
    recording.agentCleared();
    await recording.stop();

    expect(warn).toHaveBeenCalledOnce();
    expect(warn.mock.calls[0]?.[0]).toContain("call recording stopped");
  });
});
