import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import type { PluginRuntime, RuntimeLogger } from "openclaw/plugin-sdk/plugin-runtime";
import { mulawToPcm, resamplePcm } from "openclaw/plugin-sdk/realtime-voice";

const CALL_SAMPLE_RATE_HZ = 24_000;
const DEFAULT_SYNTHESIS_TIMEOUT_MS = 20_000;
type TtsOverride = NonNullable<
  Parameters<PluginRuntime["tts"]["prepareTtsRequest"]>[0]["override"]
>;

export type FaceTimeSpeechSynthesizer = {
  /** Speech for `text` as the call plays it: PCM16 mono at 24 kHz. */
  synthesize: (text: string) => Promise<{ pcm: Buffer; provider: string }>;
};

/**
 * Text to speech through the host's speech providers, for the chained voice mode. `override`
 * is the plugin's `voice.tts`, laid over the host's own `tts` settings, so a call can use
 * another provider or voice than messages do. The telephony path is used because it returns
 * raw PCM that needs no decoder; every provider that can speak on a phone call can speak here.
 */
export async function createFaceTimeSpeechSynthesizer(params: {
  runtime: Pick<PluginRuntime, "tts">;
  fullConfig: OpenClawConfig;
  override: Record<string, unknown>;
  logger: RuntimeLogger;
}): Promise<FaceTimeSpeechSynthesizer> {
  const tts = params.runtime.tts;
  const base = await tts.prepareTtsRequest({
    cfg: params.fullConfig,
    override:
      Object.keys(params.override).length > 0 ? (params.override as TtsOverride) : undefined,
    text: "",
  });
  const configuredTimeoutMs = base.cfg.tts?.timeoutMs;
  const timeoutMs =
    typeof configuredTimeoutMs === "number" && configuredTimeoutMs > 0
      ? configuredTimeoutMs
      : DEFAULT_SYNTHESIS_TIMEOUT_MS;
  return {
    async synthesize(text) {
      const prepared = await tts.prepareTtsRequest({ cfg: base.cfg, text });
      const directives = prepared.directives;
      const spoken = directives.hasDirective
        ? directives.ttsText?.trim() || directives.cleanedText.trim()
        : text;
      const result = await tts.textToSpeechTelephony({
        text: spoken,
        cfg: prepared.cfg,
        overrides: directives.overrides,
        timeoutMs,
      });
      if (!result.success || !result.audioBuffer || !result.sampleRate) {
        throw new Error(result.error ?? "text to speech returned no audio");
      }
      const provider = result.provider ?? "unknown";
      if (result.fallbackFrom && result.fallbackFrom !== provider) {
        params.logger.warn(
          `[facetime] text to speech fell back from ${result.fallbackFrom} to ${provider}`,
        );
      }
      const format = result.outputFormat?.trim().toLowerCase();
      // The same two families the telephony contract names: mu-law at 8 kHz, or PCM16.
      if (
        (format === "raw-8khz-8bit-mono-mulaw" || format === "ulaw_8000") &&
        result.sampleRate === 8_000
      ) {
        return {
          pcm: resamplePcm(mulawToPcm(result.audioBuffer), 8_000, CALL_SAMPLE_RATE_HZ),
          provider,
        };
      }
      const isPcm =
        !format ||
        format === "pcm" ||
        /^pcm[_-]\d+$/u.test(format) ||
        (format.includes("raw") &&
          (format.includes("16bit") || format.includes("16-bit")) &&
          format.includes("pcm"));
      if (!isPcm) {
        throw new Error(
          `text to speech provider "${provider}" returned "${result.outputFormat ?? "an unnamed format"}", which a call cannot play`,
        );
      }
      return {
        pcm: resamplePcm(result.audioBuffer, result.sampleRate, CALL_SAMPLE_RATE_HZ),
        provider,
      };
    },
  };
}

const MIN_SENTENCE_CHARS = 30;
const MAX_SENTENCE_CHARS = 320;

/**
 * Turns reply text into what a voice should say: no markdown marks, no emoji, links by name.
 * The agent is asked to write for speech; this catches the habits that slip through.
 */
export function toSpeakableText(text: string): string {
  return text
    .replace(/```[\s\S]*?```/gu, " ")
    .replace(/!?\[([^\]]*)\]\((?:[^)]*)\)/gu, "$1")
    .replace(/https?:\/\/\S+/gu, "a link")
    .replace(/^\s{0,3}(?:#{1,6}|[-*+•]|\d+[.)])\s+/gmu, "")
    .replace(/[*_`~]+/gu, "")
    .replace(/\p{Extended_Pictographic}|️/gu, "")
    .replace(/\s+/gu, " ")
    .trim();
}

/**
 * Cuts reply text into pieces to synthesize one after another, so the first sentence plays
 * while the rest is still being made. Short sentences join the next one: a voice sounds
 * better over a whole thought, and each piece costs a request.
 */
export function splitIntoSpokenSentences(text: string): string[] {
  const sentences = text
    .split(/(?<=[.!?…])["')\]]*\s+/u)
    .map((sentence) => sentence.trim())
    .filter(Boolean);
  const pieces: string[] = [];
  let current = "";
  const flush = () => {
    if (current) {
      pieces.push(current);
      current = "";
    }
  };
  for (const sentence of sentences) {
    if (current && current.length + 1 + sentence.length > MAX_SENTENCE_CHARS) {
      flush();
    }
    let rest = sentence;
    // A sentence with no break in it is cut at a word boundary.
    while (rest.length > MAX_SENTENCE_CHARS) {
      const cut = rest.lastIndexOf(" ", MAX_SENTENCE_CHARS);
      const at = cut > MAX_SENTENCE_CHARS / 2 ? cut : MAX_SENTENCE_CHARS;
      pieces.push(rest.slice(0, at).trim());
      rest = rest.slice(at).trim();
    }
    current = current ? `${current} ${rest}` : rest;
    if (current.length >= MIN_SENTENCE_CHARS) {
      flush();
    }
  }
  flush();
  return pieces;
}
