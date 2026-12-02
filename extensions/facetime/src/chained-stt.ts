import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import type { PluginRuntime } from "openclaw/plugin-sdk/plugin-runtime";
import {
  assertOkOrThrowProviderError,
  buildAudioTranscriptionFormData,
  postTranscriptionRequest,
  requireTranscriptionText,
} from "openclaw/plugin-sdk/provider-http";
import {
  getRealtimeTranscriptionProvider,
  type RealtimeTranscriptionSession,
} from "openclaw/plugin-sdk/realtime-transcription";
import { convertPcmToMulaw8k, resamplePcm } from "openclaw/plugin-sdk/realtime-voice";
import { resolveConfiguredSecretInputString } from "openclaw/plugin-sdk/secret-input-runtime";
import { resolvePreferredOpenClawTmpDir, withTempWorkspace } from "openclaw/plugin-sdk/temp-path";
import { FACETIME_LOCAL_STT_PROVIDER, type FaceTimeConfig } from "./config.js";

const CALL_SAMPLE_RATE_HZ = 24_000;
// What local transcribers are trained on. Sending more only makes the upload larger.
const TRANSCRIBER_SAMPLE_RATE_HZ = 16_000;

/** A mono PCM16 WAV file of `pcm`. */
export function pcm16ToWav(pcm: Buffer, sampleRateHz: number): Buffer {
  const header = Buffer.alloc(44);
  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(36 + pcm.byteLength, 4);
  header.write("WAVEfmt ", 8, "ascii");
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRateHz, 24);
  header.writeUInt32LE(sampleRateHz * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36, "ascii");
  header.writeUInt32LE(pcm.byteLength, 40);
  return Buffer.concat([header, pcm]);
}

async function resolveSecret(params: {
  fullConfig: OpenClawConfig;
  value: unknown;
  path: string;
}): Promise<string | undefined> {
  const resolved = await resolveConfiguredSecretInputString({
    config: params.fullConfig,
    env: process.env,
    value: params.value,
    path: params.path,
  });
  if (!resolved.value && resolved.unresolvedRefReason) {
    throw new Error(resolved.unresolvedRefReason);
  }
  return resolved.value || undefined;
}

export type FaceTimeTranscriber = {
  /** Names the stage in logs: "local:http parakeet", "local:command whisper-cli". */
  label: string;
  /** Transcribes one finished turn (PCM16 mono, 24 kHz). An empty string means no speech. */
  transcribe: (pcm: Buffer, signal?: AbortSignal) => Promise<string>;
};

/**
 * The transcriber behind the "local" speech-to-text stage. This Mac has already found the
 * turn's end, so each backend gets one finished utterance:
 * - "http": an OpenAI-compatible `/audio/transcriptions` endpoint, for a model kept loaded by a
 *   server on this Mac (whisper.cpp's server, an MLX or sherpa server) or for a hosted API;
 * - "command": a command line run once per turn, which prints the transcript;
 * - "media": the host's own audio transcription, as set under `tools.media.audio`.
 *
 * With `voice.stt.local.fallback` "media", a turn the "http" or "command" backend fails on is
 * transcribed by "media". It is off by default: "media" may be a hosted model.
 */
export async function createFaceTimeTranscriber(
  params: TranscriberParams & {
    /** The configured backend failed and the host's own transcription is being tried. */
    onFallback?: (error: Error) => void;
  },
): Promise<FaceTimeTranscriber> {
  const backend = params.config.voice.stt.local.backend;
  const primary = await createBackendTranscriber(params, backend);
  if (backend === "media" || params.config.voice.stt.local.fallback !== "media") {
    return primary;
  }
  // Asked for, so that a model server that is down does not leave the call deaf.
  const media = await createBackendTranscriber(params, "media");
  return {
    label: primary.label,
    async transcribe(pcm, signal) {
      try {
        return await primary.transcribe(pcm, signal);
      } catch (error) {
        if (signal?.aborted) {
          throw error;
        }
        params.onFallback?.(error instanceof Error ? error : new Error(String(error)));
        return await media.transcribe(pcm, signal);
      }
    },
  };
}

type TranscriberParams = {
  config: FaceTimeConfig;
  fullConfig: OpenClawConfig;
  runtime: PluginRuntime;
  agentId: string;
};

async function createBackendTranscriber(
  params: TranscriberParams,
  backend: FaceTimeConfig["voice"]["stt"]["local"]["backend"],
): Promise<FaceTimeTranscriber> {
  const local = params.config.voice.stt.local;
  const toWav = (pcm: Buffer) =>
    pcm16ToWav(
      resamplePcm(pcm, CALL_SAMPLE_RATE_HZ, TRANSCRIBER_SAMPLE_RATE_HZ),
      TRANSCRIBER_SAMPLE_RATE_HZ,
    );
  if (backend === "http") {
    const baseUrl = (local.baseUrl ?? "").replace(/\/+$/u, "");
    const apiKey = await resolveSecret({
      fullConfig: params.fullConfig,
      value: local.apiKey,
      path: "plugins.entries.facetime.config.voice.stt.local.apiKey",
    });
    const headers = new Headers(apiKey ? { Authorization: `Bearer ${apiKey}` } : {});
    return {
      label: `local:http ${local.model ?? "default model"}`,
      async transcribe(pcm, signal) {
        const { response, release } = await postTranscriptionRequest({
          url: `${baseUrl}/audio/transcriptions`,
          headers,
          body: buildAudioTranscriptionFormData({
            buffer: toWav(pcm),
            fileName: "turn.wav",
            mime: "audio/wav",
            fields: { model: local.model, language: local.language, response_format: "json" },
          }),
          timeoutMs: local.timeoutMs,
          ...(signal ? { signal } : {}),
          fetchFn: fetch,
          pinDns: false,
          // The owner names this endpoint in the plugin's own config, and it is usually loopback.
          allowPrivateNetwork: true,
        });
        try {
          await assertOkOrThrowProviderError(response, "FaceTime speech-to-text failed", {
            requestHeaders: headers,
          });
          const payload = (await response.json()) as { text?: unknown };
          return requireTranscriptionText(
            payload.text,
            "FaceTime speech-to-text response has no text",
          );
        } finally {
          await release();
        }
      },
    };
  }
  const withTurnFile = async <T>(pcm: Buffer, run: (filePath: string) => Promise<T>) =>
    await withTempWorkspace(
      { rootDir: resolvePreferredOpenClawTmpDir(), prefix: "openclaw-facetime-stt-" },
      async (temp) => {
        const filePath = join(temp.dir, "turn.wav");
        await writeFile(filePath, toWav(pcm), { mode: 0o600 });
        return await run(filePath);
      },
    );
  if (backend === "command") {
    return {
      label: `local:command ${local.command[0] ?? ""}`,
      transcribe: async (pcm, signal) =>
        await withTurnFile(pcm, async (filePath) => {
          const result = await params.runtime.system.runCommandWithTimeout(
            local.command.map((part) => part.replaceAll("{input}", filePath)),
            { timeoutMs: local.timeoutMs, ...(signal ? { signal } : {}) },
          );
          if (result.code !== 0) {
            throw new Error(
              `speech-to-text command exited ${result.code ?? "on a signal"}: ${result.stderr.trim().slice(-300)}`,
            );
          }
          return result.stdout.replace(/\s+/gu, " ").trim();
        }),
    };
  }
  return {
    label: "local:media",
    transcribe: async (pcm) =>
      await withTurnFile(pcm, async (filePath) => {
        const result = await params.runtime.mediaUnderstanding.transcribeAudioFile({
          filePath,
          cfg: params.fullConfig,
          agentId: params.agentId,
          mime: "audio/wav",
          language: local.language,
        });
        return (result.text ?? "").trim();
      }),
  };
}

export type FaceTimeTranscriptionStream = {
  label: string;
  connect: () => Promise<void>;
  /** Caller audio as the call delivers it: PCM16 mono at 24 kHz. */
  sendAudio: (pcm: Buffer) => void;
  isConnected: () => boolean;
  close: () => void;
};

/** Finds the configured realtime transcription provider and checks that it can be used. */
export async function resolveFaceTimeTranscriptionProvider(params: {
  config: FaceTimeConfig;
  fullConfig: OpenClawConfig;
}) {
  const stt = params.config.voice.stt;
  const provider = getRealtimeTranscriptionProvider(stt.provider, params.fullConfig);
  if (!provider) {
    throw new Error(
      `voice.stt.provider "${stt.provider}" is neither "${FACETIME_LOCAL_STT_PROVIDER}" nor a registered realtime transcription provider`,
    );
  }
  const rawConfig = { ...(stt.providers[stt.provider] ?? stt.providers[provider.id]) };
  const apiKey = await resolveSecret({
    fullConfig: params.fullConfig,
    value: rawConfig.apiKey,
    path: `plugins.entries.facetime.config.voice.stt.providers.${stt.provider}.apiKey`,
  });
  if (apiKey) {
    rawConfig.apiKey = apiKey;
  } else {
    delete rawConfig.apiKey;
  }
  const providerConfig =
    provider.resolveConfig?.({ cfg: params.fullConfig, rawConfig }) ?? rawConfig;
  const configured = provider.isConfiguredAsync
    ? await provider.isConfiguredAsync({ cfg: params.fullConfig, providerConfig })
    : provider.isConfigured({ cfg: params.fullConfig, providerConfig });
  if (!configured) {
    throw new Error(
      `realtime transcription provider "${provider.id}" is not configured (it has no API key)`,
    );
  }
  return { provider, providerConfig, label: `${provider.id} (${stt.audioFormat})` };
}

/**
 * Opens a registered realtime transcription provider for the call. The provider hears the
 * stream, finds the turns itself and reports each finished one through `onTranscript`.
 */
export async function openFaceTimeTranscriptionStream(params: {
  config: FaceTimeConfig;
  fullConfig: OpenClawConfig;
  onSpeechStart?: () => void;
  onPartial?: (text: string) => void;
  onTranscript: (text: string) => void;
  onError: (error: Error) => void;
}): Promise<FaceTimeTranscriptionStream> {
  const { provider, providerConfig, label } = await resolveFaceTimeTranscriptionProvider(params);
  const session: RealtimeTranscriptionSession = await provider.createSession({
    cfg: params.fullConfig,
    providerConfig,
    onSpeechStart: params.onSpeechStart,
    onPartial: params.onPartial,
    onTranscript: params.onTranscript,
    onError: params.onError,
  });
  const mulaw = params.config.voice.stt.audioFormat === "mulaw-8k";
  return {
    label,
    connect: async () => await session.connect(),
    sendAudio(pcm) {
      if (session.isConnected()) {
        session.sendAudio(mulaw ? convertPcmToMulaw8k(pcm, CALL_SAMPLE_RATE_HZ) : pcm);
      }
    },
    isConnected: () => session.isConnected(),
    close: () => session.close(),
  };
}
