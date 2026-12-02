import { describe, expect, it, vi } from "vitest";
import {
  createFaceTimeSpeechSynthesizer,
  splitIntoSpokenSentences,
  toSpeakableText,
} from "../src/chained-tts.js";

const noDirectives = { hasDirective: false, warnings: [], cleanedText: "", overrides: {} };

function ttsRuntime(result: Record<string, unknown>) {
  const prepareTtsRequest = vi.fn(
    async (params: { cfg: Record<string, unknown>; override?: unknown; text: string }) => ({
      cfg: params.override ? { ...params.cfg, tts: params.override } : params.cfg,
      directives: noDirectives,
    }),
  );
  const textToSpeechTelephony = vi.fn(async () => result);
  return {
    runtime: { tts: { prepareTtsRequest, textToSpeechTelephony } } as never,
    prepareTtsRequest,
    textToSpeechTelephony,
  };
}

const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };

describe("FaceTime chained text to speech", () => {
  it("lays the plugin's voice.tts over the host settings and returns the call's audio format", async () => {
    // 100 ms of PCM16 at 22.05 kHz, the rate ElevenLabs answers the telephony path with.
    const { runtime, prepareTtsRequest, textToSpeechTelephony } = ttsRuntime({
      success: true,
      audioBuffer: Buffer.alloc(2_205 * 2, 1),
      sampleRate: 22_050,
      outputFormat: "pcm_22050",
      provider: "elevenlabs",
    });
    const override = { provider: "elevenlabs", providers: { elevenlabs: { voiceId: "abc" } } };

    const synthesizer = await createFaceTimeSpeechSynthesizer({
      runtime,
      fullConfig: {} as never,
      override,
      logger,
    });
    const speech = await synthesizer.synthesize("Hello there.");

    expect(prepareTtsRequest.mock.calls[0]?.[0]).toMatchObject({ override, text: "" });
    expect(textToSpeechTelephony).toHaveBeenCalledWith(
      expect.objectContaining({ text: "Hello there.", cfg: { tts: override } }),
    );
    expect(speech.provider).toBe("elevenlabs");
    // The same 100 ms, now at the call's 24 kHz.
    expect(speech.pcm.byteLength / 48).toBeCloseTo(100, 0);
  });

  it("passes no override when voice.tts is empty, so the host's own voice speaks", async () => {
    const { runtime, prepareTtsRequest } = ttsRuntime({
      success: true,
      audioBuffer: Buffer.alloc(4_800),
      sampleRate: 24_000,
      provider: "openai",
    });

    const synthesizer = await createFaceTimeSpeechSynthesizer({
      runtime,
      fullConfig: {} as never,
      override: {},
      logger,
    });
    const speech = await synthesizer.synthesize("Hi.");

    expect(prepareTtsRequest.mock.calls[0]?.[0].override).toBeUndefined();
    expect(speech.pcm.byteLength).toBe(4_800);
  });

  it("decodes mu-law telephony audio", async () => {
    const { runtime } = ttsRuntime({
      success: true,
      audioBuffer: Buffer.alloc(800, 0xff),
      sampleRate: 8_000,
      outputFormat: "ulaw_8000",
      provider: "gradium",
    });

    const synthesizer = await createFaceTimeSpeechSynthesizer({
      runtime,
      fullConfig: {} as never,
      override: {},
      logger,
    });
    const speech = await synthesizer.synthesize("Hi.");

    expect(speech.pcm.byteLength / 48).toBeCloseTo(100, 0);
  });

  it.each([
    [{ success: false, error: "no speech provider is configured" }, "no speech provider"],
    [
      { success: true, audioBuffer: Buffer.alloc(10), sampleRate: 24_000, outputFormat: "mp3" },
      "which a call cannot play",
    ],
  ])("fails with the reason when there is nothing a call can play", async (result, message) => {
    const { runtime } = ttsRuntime(result);
    const synthesizer = await createFaceTimeSpeechSynthesizer({
      runtime,
      fullConfig: {} as never,
      override: {},
      logger,
    });

    await expect(synthesizer.synthesize("Hi.")).rejects.toThrow(message);
  });

  it("turns written habits into something a voice can say", () => {
    expect(
      toSpeakableText(
        "## Plan\n- **First**, open `config.ts` 🙂\n- Then read [the docs](https://example.com/a) or https://example.com/b\n```ts\nconst a = 1;\n```",
      ),
    ).toBe("Plan First, open config.ts Then read the docs or a link");
  });

  it("joins short sentences and cuts long ones, so each piece is worth a request", () => {
    expect(splitIntoSpokenSentences("Yes. It is done. The build passed and I pushed it.")).toEqual([
      "Yes. It is done. The build passed and I pushed it.",
    ]);
    expect(
      splitIntoSpokenSentences(
        "The first sentence is long enough to stand alone. So is the second one, clearly. Ok.",
      ),
    ).toEqual([
      "The first sentence is long enough to stand alone.",
      "So is the second one, clearly.",
      "Ok.",
    ]);
    const long = splitIntoSpokenSentences(`${"word ".repeat(150).trim()}.`);
    expect(long.length).toBeGreaterThan(1);
    expect(long.every((piece) => piece.length <= 320)).toBe(true);
    expect(long.join(" ")).toBe(`${"word ".repeat(150).trim()}.`);
    expect(splitIntoSpokenSentences("   ")).toEqual([]);
  });
});
