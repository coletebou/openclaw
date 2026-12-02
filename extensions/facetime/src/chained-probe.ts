import { randomUUID } from "node:crypto";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import type { PluginRuntime, RuntimeLogger } from "openclaw/plugin-sdk/plugin-runtime";
import { createFaceTimeChainedAgent } from "./chained-agent.js";
import {
  createFaceTimeTranscriber,
  openFaceTimeTranscriptionStream,
  resolveFaceTimeTranscriptionProvider,
} from "./chained-stt.js";
import {
  createFaceTimeSpeechSynthesizer,
  splitIntoSpokenSentences,
  toSpeakableText,
} from "./chained-tts.js";
import { FACETIME_LOCAL_STT_PROVIDER, type FaceTimeConfig } from "./config.js";
import { agentIdFromSessionKey } from "./talk-driver-config.js";

const PROBE_SENTENCE = "Testing the call voice. One, two, three.";
const STREAM_HOP_BYTES = 960; // 20 ms of PCM16 mono at 24 kHz
const STREAM_TRAILING_SILENCE_MS = 2_000;
const STREAM_TRANSCRIPT_TIMEOUT_MS = 15_000;

type StageParams = {
  config: FaceTimeConfig;
  fullConfig: OpenClawConfig;
  runtime: PluginRuntime;
};

/**
 * Resolves the chained mode's stages without running them, for preflight: the transcriber
 * or transcription provider exists and is configured, and text to speech can be prepared.
 */
export async function describeFaceTimeChainedStages(params: StageParams): Promise<string> {
  const voice = params.config.voice;
  const agentId = agentIdFromSessionKey(
    voice.agent.sessionKey ?? params.config.realtime.sessionKey,
    params.fullConfig,
  );
  const stt =
    voice.stt.provider === FACETIME_LOCAL_STT_PROVIDER
      ? (await createFaceTimeTranscriber({ ...params, agentId })).label
      : (await resolveFaceTimeTranscriptionProvider(params)).label;
  const prepared = await params.runtime.tts.prepareTtsRequest({
    cfg: params.fullConfig,
    override: Object.keys(voice.tts).length > 0 ? voice.tts : undefined,
    text: "",
  });
  return `stt=${stt} agent=${agentId} tts=${prepared.cfg.tts?.provider ?? "host default"}`;
}

/** Plays `pcm` into a transcription provider at the speed of speech and waits for its turn. */
async function transcribeThroughStream(params: StageParams, pcm: Buffer): Promise<string> {
  let settle: ((text: string) => void) | undefined;
  let fail: ((error: Error) => void) | undefined;
  const transcript = new Promise<string>((resolve, reject) => {
    settle = resolve;
    fail = reject;
  });
  const stream = await openFaceTimeTranscriptionStream({
    config: params.config,
    fullConfig: params.fullConfig,
    onTranscript: (text) => settle?.(text),
    onError: (error) => fail?.(error),
  });
  const timeout = setTimeout(
    () => fail?.(new Error("the transcription provider returned no transcript within 15 seconds")),
    STREAM_TRANSCRIPT_TIMEOUT_MS + pcm.byteLength / 48,
  );
  try {
    await stream.connect();
    const audio = Buffer.concat([pcm, Buffer.alloc(STREAM_TRAILING_SILENCE_MS * 48)]);
    void (async () => {
      for (let offset = 0; offset < audio.byteLength; offset += STREAM_HOP_BYTES) {
        stream.sendAudio(audio.subarray(offset, offset + STREAM_HOP_BYTES));
        await new Promise((resolve) => {
          setTimeout(resolve, 20);
        });
      }
    })();
    return await transcript;
  } finally {
    clearTimeout(timeout);
    stream.close();
  }
}

/**
 * Runs the chained mode's stages for real, with no call: speaks a sentence, transcribes that
 * audio, optionally sends the transcript (or `say`) to the agent as a turn, and synthesizes
 * the start of the reply. It returns each stage's time and text to the operator who asked;
 * nothing of it is logged. An agent turn is a real message in the agent's session, so it is
 * only sent when `agent` is true.
 */
export async function probeFaceTimeChainedVoice(
  params: StageParams & {
    logger: RuntimeLogger;
    /** Spoken and transcribed to test the two audio stages. */
    text?: string;
    /** Send a turn to the agent. */
    agent?: boolean;
    /** What to send the agent, instead of the transcript of `text`. */
    say?: string;
  },
) {
  const voice = params.config.voice;
  const stages: Record<string, unknown> = { mode: voice.mode };
  const timed = async <T>(name: string, run: () => Promise<T>): Promise<T | undefined> => {
    const startedAt = Date.now();
    try {
      const value = await run();
      stages[name] = { ...(stages[name] as object), ok: true, ms: Date.now() - startedAt };
      return value;
    } catch (error) {
      stages[name] = { ok: false, ms: Date.now() - startedAt, error: formatErrorMessage(error) };
      return undefined;
    }
  };
  const synthesizer = await timed("ttsPrepare", async () =>
    createFaceTimeSpeechSynthesizer({
      runtime: params.runtime,
      fullConfig: params.fullConfig,
      override: voice.tts,
      logger: params.logger,
    }),
  );
  const sentence = params.text?.trim() || PROBE_SENTENCE;
  const speech = synthesizer
    ? await timed("tts", async () => {
        const result = await synthesizer.synthesize(sentence);
        stages.tts = {
          provider: result.provider,
          chars: sentence.length,
          audioMs: Math.round(result.pcm.byteLength / 48),
        };
        return result.pcm;
      })
    : undefined;
  let transcript: string | undefined;
  if (speech) {
    transcript = await timed("stt", async () => {
      if (voice.stt.provider !== FACETIME_LOCAL_STT_PROVIDER) {
        const text = await transcribeThroughStream(params, speech);
        stages.stt = { stage: voice.stt.provider, text, includesAudioMs: true };
        return text;
      }
      const agentId = agentIdFromSessionKey(
        voice.agent.sessionKey ?? params.config.realtime.sessionKey,
        params.fullConfig,
      );
      const transcriber = await createFaceTimeTranscriber({ ...params, agentId });
      const text = await transcriber.transcribe(speech);
      stages.stt = { stage: transcriber.label, text };
      return text;
    });
  }
  if (params.agent) {
    const turnText = params.say?.trim() || transcript?.trim();
    if (!turnText) {
      stages.agent = { ok: false, error: "there is no text to send the agent" };
    } else {
      const agent = createFaceTimeChainedAgent({
        config: params.config,
        fullConfig: params.fullConfig,
        runtime: params.runtime,
        callUUID: `probe-${randomUUID()}`,
        senderId: "facetime-voice-probe",
      });
      const sentAt = Date.now();
      let firstTextMs: number | undefined;
      const reply = await timed("agent", async () => {
        const result = await agent.run({
          text: turnText,
          onText: () => {
            firstTextMs ??= Date.now() - sentAt;
          },
        });
        stages.agent = {
          session: agent.sessionKey,
          history: voice.agent.history,
          sent: turnText,
          reply: result.text,
          firstTextMs,
          hangup: result.hangup,
          aborted: result.aborted,
        };
        return result.text;
      });
      const firstSentence = splitIntoSpokenSentences(toSpeakableText(reply ?? ""))[0];
      if (synthesizer && firstSentence) {
        await timed("replyTts", async () => {
          const result = await synthesizer.synthesize(firstSentence);
          stages.replyTts = {
            provider: result.provider,
            chars: firstSentence.length,
            audioMs: Math.round(result.pcm.byteLength / 48),
          };
        });
      }
    }
  }
  return {
    ok: Object.values(stages).every(
      (stage) => typeof stage !== "object" || (stage as { ok?: boolean }).ok !== false,
    ),
    stages,
  };
}
