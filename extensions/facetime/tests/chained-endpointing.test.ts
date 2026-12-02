import { describe, expect, it, vi } from "vitest";
import { createFaceTimeEndpointer, type FaceTimeUtterance } from "../src/chained-endpointing.js";
import { silence, speech, tone } from "./chained-voice.test-support.js";

function endpointer(overrides: Partial<Parameters<typeof createFaceTimeEndpointer>[0]> = {}) {
  const onSpeechStart = vi.fn();
  const turns: FaceTimeUtterance[] = [];
  const detector = createFaceTimeEndpointer({
    silenceMs: 900,
    minSpeechMs: 250,
    maxUtteranceMs: 60_000,
    speechThresholdDbfs: -30,
    collect: true,
    onSpeechStart,
    onSpeechEnd: (turn) => turns.push(turn),
    ...overrides,
  });
  return { detector, onSpeechStart, turns };
}

describe("FaceTime chained endpointer", () => {
  it("hears nothing in silence", () => {
    const { detector, onSpeechStart, turns } = endpointer();

    detector.push(silence(5_000));

    expect(onSpeechStart).not.toHaveBeenCalled();
    expect(turns).toEqual([]);
    expect(detector.hearing).toBe(false);
  });

  it("delivers a turn once the caller has been quiet for the silence window", () => {
    const { detector, onSpeechStart, turns } = endpointer();

    detector.push(Buffer.concat([silence(400), speech(1_200), silence(800)]));
    expect(onSpeechStart).toHaveBeenCalledOnce();
    expect(turns).toEqual([]);
    expect(detector.hearing).toBe(true);

    detector.push(silence(200));

    expect(turns).toHaveLength(1);
    expect(turns[0]?.reason).toBe("silence");
    // 1.2 s of syllables with 40 ms dips: the dips are not voice.
    expect(turns[0]?.speechMs).toBeGreaterThanOrEqual(850);
    expect(turns[0]?.speechMs).toBeLessThanOrEqual(1_200);
    expect(turns[0]?.sinceSpeechMs).toBeGreaterThanOrEqual(900);
    // The audio holds the speech with a little room before and after it, not the whole wait.
    const audioMs = (turns[0]?.pcm.byteLength ?? 0) / 48;
    expect(audioMs).toBeGreaterThanOrEqual(1_300);
    expect(audioMs).toBeLessThanOrEqual(1_700);
    expect(detector.hearing).toBe(false);
  });

  it("ignores a click and a cough: sounds shorter than the minimum are not a turn", () => {
    const { detector, onSpeechStart, turns } = endpointer();

    detector.push(Buffer.concat([silence(300), tone(-10, 60), silence(2_000)]));
    detector.push(Buffer.concat([speech(160), silence(2_000)]));

    expect(onSpeechStart).not.toHaveBeenCalled();
    expect(turns).toEqual([]);
  });

  it("finds the end of a question inside seconds of open-microphone noise", () => {
    // Measured on a real call: the room sits between -48 and -36 dBFS for seconds around each
    // sentence, and a fixed -40 dBFS line held a two second question open for nine.
    const { detector, turns } = endpointer();
    const room = (ms: number) => tone(-38, ms);

    detector.push(Buffer.concat([silence(500), room(3_000), speech(2_000), room(1_000)]));

    expect(turns).toHaveLength(1);
    expect(turns[0]?.speechMs).toBeGreaterThanOrEqual(1_400);
    expect(turns[0]?.speechMs).toBeLessThanOrEqual(2_000);

    detector.push(Buffer.concat([room(4_000), silence(1_000)]));
    expect(turns).toHaveLength(1);
  });

  it("follows a room louder than the floor setting instead of hearing it as speech", () => {
    const { detector, onSpeechStart, turns } = endpointer();
    const room = (ms: number) => tone(-27, ms);

    detector.push(Buffer.concat([silence(500), room(6_000)]));
    expect(onSpeechStart).not.toHaveBeenCalled();

    detector.push(Buffer.concat([speech(1_000, -14, -27), room(2_000)]));
    expect(turns).toHaveLength(1);
  });

  it("does not take sound at the speech level for a turn unless a voice rises out of it", () => {
    // A room that wanders across the threshold in bursts. A transcriber given this invents
    // a sentence, which would reach the agent as if the caller had said it.
    const { detector, onSpeechStart, turns } = endpointer();
    const bursts: Buffer[] = [];
    for (let at = 0; at < 20; at += 1) {
      bursts.push(tone(-27, 120), tone(-45, 80));
    }

    detector.push(Buffer.concat([silence(300), ...bursts, silence(1_500)]));

    expect(onSpeechStart).not.toHaveBeenCalled();
    expect(turns).toEqual([]);
  });

  it("says when the caller is speaking, and not before a sound has proved to be a voice", () => {
    const { detector } = endpointer();

    detector.push(Buffer.concat([silence(200), speech(100)]));
    expect(detector.hearing).toBe(true);
    expect(detector.speaking).toBe(false);

    detector.push(speech(400));
    expect(detector.speaking).toBe(true);

    detector.push(silence(1_000));
    expect(detector.speaking).toBe(false);
  });

  it("gives a new sound a moment to prove it is the caller, and no longer", () => {
    // Replies wait while the caller may be speaking. A room that stays at the speech level
    // without a voice in it must not hold them: on a recorded call that was 42 seconds.
    const { detector } = endpointer();
    const murmur = (ms: number) => {
      const parts: Buffer[] = [];
      for (let at = 0; at < ms; at += 200) {
        parts.push(tone(-28, 120), tone(-45, 80));
      }
      return Buffer.concat(parts);
    };

    detector.push(Buffer.concat([silence(200), murmur(400)]));
    expect(detector.mayBeSpeaking).toBe(true);

    detector.push(murmur(1_000));
    expect(detector.hearing).toBe(true);
    expect(detector.mayBeSpeaking).toBe(false);

    detector.reset();
    detector.push(Buffer.concat([silence(200), speech(1_200)]));
    expect(detector.mayBeSpeaking).toBe(true);
  });

  it("cuts a turn that never pauses at the length limit and keeps listening", () => {
    const { detector, turns } = endpointer({ maxUtteranceMs: 2_000 });

    detector.push(speech(2_100));
    expect(turns).toHaveLength(1);
    expect(turns[0]?.reason).toBe("max-length");

    detector.push(Buffer.concat([speech(500), silence(1_000)]));
    expect(turns).toHaveLength(2);
    expect(turns[1]?.reason).toBe("silence");
  });

  it("reports timing without keeping audio when a provider transcribes the stream", () => {
    const { detector, turns } = endpointer({ collect: false });

    detector.push(Buffer.concat([silence(200), speech(800), silence(1_000)]));

    expect(turns).toHaveLength(1);
    expect(turns[0]?.pcm.byteLength).toBe(0);
    expect(turns[0]?.speechMs).toBeGreaterThanOrEqual(500);
  });

  it("gives the same turns however the audio is chunked", () => {
    const audio = Buffer.concat([silence(300), speech(900), silence(1_200)]);
    const whole = endpointer();
    whole.detector.push(audio);
    const pieces = endpointer();
    for (let offset = 0; offset < audio.byteLength; offset += 1_234) {
      pieces.detector.push(audio.subarray(offset, offset + 1_234));
    }

    expect(pieces.turns).toHaveLength(1);
    expect(pieces.turns[0]?.pcm.equals(whole.turns[0]?.pcm ?? Buffer.alloc(0))).toBe(true);
  });

  it("forgets a turn in progress on reset", () => {
    const { detector, turns } = endpointer();

    detector.push(speech(600));
    detector.reset();
    detector.push(silence(2_000));

    expect(turns).toEqual([]);
    expect(detector.hearing).toBe(false);
  });
});
