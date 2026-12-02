import { describe, expect, it, vi } from "vitest";
import { createFaceTimeSpeaker } from "../src/chained-speaker.js";
import { pcm, wait } from "./chained-voice.test-support.js";

function speaker(overrides: { synthesize?: (text: string) => Promise<Buffer> } = {}) {
  const written: Buffer[] = [];
  const output = {
    write: vi.fn((audio: Buffer) => written.push(Buffer.from(audio))),
    queuedMs: vi.fn(() => 0),
    finish: vi.fn(),
    clear: vi.fn(),
    callerSpeaking: vi.fn(() => false),
  };
  const onError = vi.fn();
  const onSynthesized = vi.fn();
  const synthesize = vi.fn(overrides.synthesize ?? (async (text: string) => pcm(text.length * 10)));
  const speak = createFaceTimeSpeaker({
    synthesize,
    output,
    onError,
    onSynthesized,
    sleep: async () => await wait(0),
  });
  return { speak, output, written, onError, onSynthesized, synthesize };
}

describe("FaceTime chained speaker", () => {
  it("speaks a reply's pieces in order and reports it played once the pump has drained", async () => {
    const { speak, output, written, synthesize, onSynthesized } = speaker({
      synthesize: async (text) => pcm(250, text === "One." ? 1 : 2),
    });
    const onFirstAudio = vi.fn();
    const reply = speak.begin({ onFirstAudio });

    reply.say("One.");
    reply.say("Two.");
    const ended = reply.end();
    await vi.waitFor(() => expect(output.finish).toHaveBeenCalledOnce());

    expect(synthesize.mock.calls.map(([text]) => text)).toEqual(["One.", "Two."]);
    expect(onFirstAudio).toHaveBeenCalledOnce();
    const audio = Buffer.concat(written);
    expect(audio.byteLength).toBe(500 * 48);
    expect(audio.subarray(0, 250 * 48).every((byte) => byte === 1)).toBe(true);
    expect(audio.subarray(250 * 48).every((byte) => byte === 2)).toBe(true);
    // 100 ms at a time, so an interruption has little to throw away.
    expect(written.every((chunk) => chunk.byteLength <= 4_800)).toBe(true);
    expect(onSynthesized).toHaveBeenCalledWith(expect.objectContaining({ chars: 4, audioMs: 250 }));

    speak.drained();
    await expect(ended).resolves.toBe("played");
    expect(speak.audible()).toBe(false);
  });

  it("keeps only a short lead queued in the pump", async () => {
    const { speak, output, written } = speaker({ synthesize: async () => pcm(1_000) });
    let queued = 600;
    output.queuedMs.mockImplementation(() => queued);
    const reply = speak.begin();

    reply.say("A long sentence.");
    void reply.end();
    await wait();
    expect(written).toHaveLength(0);

    queued = 0;
    await vi.waitFor(() => expect(output.finish).toHaveBeenCalledOnce());
    expect(Buffer.concat(written).byteLength).toBe(1_000 * 48);
  });

  it("stops at once when interrupted and speaks nothing more of that reply", async () => {
    let releaseSecond: ((audio: Buffer) => void) | undefined;
    const { speak, output, written } = speaker({
      synthesize: async (text) =>
        text === "First."
          ? pcm(100)
          : await new Promise<Buffer>((resolve) => {
              releaseSecond = resolve;
            }),
    });
    const reply = speak.begin();

    reply.say("First.");
    reply.say("Second.");
    const ended = reply.end();
    await vi.waitFor(() => expect(written).toHaveLength(1));
    // The pump still holds what was written.
    output.queuedMs.mockReturnValue(100);
    expect(speak.audible()).toBe(true);

    speak.interrupt();
    releaseSecond?.(pcm(100));

    await expect(ended).resolves.toBe("cancelled");
    expect(output.clear).toHaveBeenCalledOnce();
    expect(written).toHaveLength(1);
    expect(output.finish).not.toHaveBeenCalled();
  });

  it("does not treat a reply that has no audio yet as something to interrupt", async () => {
    let release: ((audio: Buffer) => void) | undefined;
    const { speak, output } = speaker({
      synthesize: async () =>
        await new Promise<Buffer>((resolve) => {
          release = resolve;
        }),
    });
    const reply = speak.begin();
    reply.say("Still being made.");
    const ended = reply.end();

    expect(speak.audible()).toBe(false);
    speak.interrupt();
    await vi.waitFor(() => expect(release).toBeTypeOf("function"));
    release?.(pcm(100));
    await vi.waitFor(() => expect(output.finish).toHaveBeenCalledOnce());
    speak.drained();

    await expect(ended).resolves.toBe("played");
    expect(output.clear).not.toHaveBeenCalled();
  });

  it("leaves a reply alone that has spoken and is waiting for the agent to write more", async () => {
    // "Let me check." has played out and a tool is running. The caller says "ok".
    const { speak, output, written } = speaker({ synthesize: async () => pcm(100) });
    const reply = speak.begin();
    reply.say("Let me check.");
    await vi.waitFor(() => expect(written).toHaveLength(1));

    expect(speak.audible()).toBe(false);
    speak.interrupt();
    reply.say("It is at four.");
    const ended = reply.end();
    await vi.waitFor(() => expect(output.finish).toHaveBeenCalledOnce());
    speak.drained();

    await expect(ended).resolves.toBe("played");
    expect(output.clear).not.toHaveBeenCalled();
    expect(written).toHaveLength(2);
  });

  it("holds the next piece, with nothing playing, while the caller is mid-sentence", async () => {
    const { speak, output, written } = speaker({ synthesize: async () => pcm(100) });
    const reply = speak.begin();
    reply.say("Let me check.");
    await vi.waitFor(() => expect(written).toHaveLength(1));

    output.callerSpeaking.mockReturnValue(true);
    reply.say("It is at four.");
    await wait();
    expect(written).toHaveLength(1);

    output.callerSpeaking.mockReturnValue(false);
    await vi.waitFor(() => expect(written).toHaveLength(2));
  });

  it("waits for the caller to finish a sentence before starting a reply", async () => {
    const { speak, output, written } = speaker();
    output.callerSpeaking.mockReturnValue(true);
    const reply = speak.begin();

    reply.say("Here is the answer.");
    void reply.end();
    await wait();
    expect(written).toHaveLength(0);

    output.callerSpeaking.mockReturnValue(false);
    await vi.waitFor(() => expect(written.length).toBeGreaterThan(0));
  });

  it("skips a piece that cannot be synthesized and speaks the rest", async () => {
    const { speak, output, written, onError } = speaker({
      synthesize: async (text) => {
        if (text === "Broken.") {
          throw new Error("provider said no");
        }
        return pcm(100);
      },
    });
    const reply = speak.begin();

    reply.say("Broken.");
    reply.say("Fine.");
    const ended = reply.end();
    await vi.waitFor(() => expect(output.finish).toHaveBeenCalledOnce());
    speak.drained();

    await expect(ended).resolves.toBe("played");
    expect(onError).toHaveBeenCalledWith(expect.any(Error), "Broken.");
    expect(Buffer.concat(written).byteLength).toBe(100 * 48);
  });

  it("reports a reply with nothing to say as silent without touching the pump", async () => {
    const { speak, output } = speaker();
    const reply = speak.begin();

    reply.say("   ");

    await expect(reply.end()).resolves.toBe("silent");
    expect(output.finish).not.toHaveBeenCalled();
    expect(output.write).not.toHaveBeenCalled();
  });

  it("ends the reply in progress when another one begins", async () => {
    const { speak, output } = speaker({ synthesize: async () => pcm(100) });
    const first = speak.begin();
    first.say("First reply.");
    const firstEnded = first.end();
    await vi.waitFor(() => expect(output.finish).toHaveBeenCalledOnce());

    const second = speak.begin();

    await expect(firstEnded).resolves.toBe("cancelled");
    expect(output.clear).toHaveBeenCalledOnce();
    await expect(second.end()).resolves.toBe("silent");
  });
});
