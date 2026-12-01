import { describe, expect, it, vi } from "vitest";
import { createCallerNoiseGate } from "../src/caller-noise-gate.js";

const HOP_BYTES = 960; // 20 ms of PCM16 mono at 24 kHz

// A 300 Hz tone whose RMS is `dbfs`. Whole 20 ms hops hold six complete cycles.
function tone(dbfs: number, ms: number): Buffer {
  const samples = (24_000 * ms) / 1000;
  const peak = 32_768 * Math.SQRT2 * 10 ** (dbfs / 20);
  const audio = Buffer.alloc(samples * 2);
  for (let index = 0; index < samples; index += 1) {
    audio.writeInt16LE(
      Math.round(peak * Math.sin((2 * Math.PI * 300 * index) / 24_000)),
      index * 2,
    );
  }
  return audio;
}
const silence = (ms: number) => Buffer.alloc((24_000 * ms * 2) / 1000);
// Room noise as the phone lets it through, and a voice at the level callers speak.
const room = (ms: number) => tone(-49, ms);
const voice = (ms: number) => tone(-20, ms);

describe("FaceTime caller noise gate", () => {
  it("sends silence for room noise that starts out of silence", () => {
    const onChange = vi.fn();
    const gate = createCallerNoiseGate(onChange);

    const heard = gate(Buffer.concat([silence(200), room(1_800), silence(200)]));

    expect(heard.equals(silence(2_200))).toBe(true);
    expect(onChange).not.toHaveBeenCalled();
  });

  it("passes a sentence whole, with the room noise just before its first sound", () => {
    const onChange = vi.fn();
    const gate = createCallerNoiseGate(onChange);
    // Two words with a pause, then the room again.
    const sentence = Buffer.concat([voice(300), room(300), voice(200)]);

    const heard = gate(Buffer.concat([room(400), sentence, room(1_000)]));

    // The gate opens on the second hop of voice. It has sent 420 ms of silence by then, and
    // sends the 120 ms before that hop again as they were: 100 ms of room and 20 ms of voice.
    const opened = Buffer.concat([silence(420), room(100), voice(20)]);
    expect(heard.subarray(0, opened.byteLength).equals(opened)).toBe(true);
    const rest = heard.subarray(opened.byteLength);
    // The rest of the sentence, and the room for the 400 ms the gate stays open after it.
    const kept = Buffer.concat([sentence.subarray(HOP_BYTES), room(400)]);
    expect(rest.subarray(0, kept.byteLength).equals(kept)).toBe(true);
    expect(rest.subarray(kept.byteLength).equals(silence(600))).toBe(true);
    expect(onChange.mock.calls).toEqual([[true], [false]]);
  });

  it("does not open for a single loud click", () => {
    const gate = createCallerNoiseGate();

    const heard = gate(Buffer.concat([room(200), voice(20), room(600)]));

    expect(heard.equals(silence(820))).toBe(true);
  });

  it("hears the same thing however the line is cut into chunks", () => {
    const line = Buffer.concat([room(310), voice(250), room(150), voice(90), room(710)]);
    const whole = createCallerNoiseGate()(line);

    const gate = createCallerNoiseGate();
    const pieces: Buffer[] = [];
    // 331 bytes: chunks that end inside a hop and inside a sample.
    for (let offset = 0; offset < line.byteLength; offset += 331) {
      pieces.push(gate(line.subarray(offset, offset + 331)));
    }

    expect(Buffer.concat(pieces).equals(whole)).toBe(true);
    // Only whole hops are released, so the last 10 ms wait for audio that never comes. The
    // gate opened once and sent the six hops before that again.
    expect(whole.byteLength).toBe(line.byteLength - HOP_BYTES / 2 + 6 * HOP_BYTES);
  });
});
