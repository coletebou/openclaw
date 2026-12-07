import { isIP } from "node:net";
import {
  isRealtimeVoiceAgentConsultToolPolicy,
  REALTIME_VOICE_AGENT_CONSULT_TOOL_POLICIES,
  type RealtimeVoiceAgentConsultToolPolicy,
} from "openclaw/plugin-sdk/realtime-voice";
import {
  asBoolean,
  asRecord,
  normalizeOptionalString,
  normalizeTrimmedStringList,
} from "openclaw/plugin-sdk/string-coerce-runtime";

type ProducedFaceTimeConfig = ReturnType<typeof resolveFaceTimeConfig>;
type OptionalRealtimeFields = "provider" | "model" | "voice" | "instructions";
export type FaceTimeConfig = Omit<ProducedFaceTimeConfig, "realtime"> & {
  realtime: Omit<ProducedFaceTimeConfig["realtime"], OptionalRealtimeFields> &
    Partial<Pick<ProducedFaceTimeConfig["realtime"], OptionalRealtimeFields>>;
};

const DEFAULT_INSTRUCTIONS = [
  "You are the realtime voice surface for the configured OpenClaw agent during a private 1:1 FaceTime call.",
  "Keep replies concise, natural, and useful for a hands-free voice conversation.",
].join(" ");

function resolveRealtimeVoiceAgentConsultToolPolicy(
  value: unknown,
): RealtimeVoiceAgentConsultToolPolicy {
  if (value === undefined) {
    return "owner";
  }
  const normalized = normalizeOptionalString(value)?.toLowerCase();
  if (!isRealtimeVoiceAgentConsultToolPolicy(normalized)) {
    throw new Error(
      `realtime.toolPolicy must be one of ${REALTIME_VOICE_AGENT_CONSULT_TOOL_POLICIES.join(", ")}`,
    );
  }
  return normalized;
}

export const FACETIME_VOICE_MODES = ["realtime", "chained"] as const;
export type FaceTimeVoiceMode = (typeof FACETIME_VOICE_MODES)[number];
/** The built-in speech-to-text stage: this Mac hears the turn end, then transcribes the utterance. */
export const FACETIME_LOCAL_STT_PROVIDER = "local";
const LOCAL_STT_BACKENDS = ["media", "http", "command"] as const;
const LOCAL_STT_FALLBACKS = ["none", "media"] as const;
const STT_AUDIO_FORMATS = ["mulaw-8k", "pcm16-24k"] as const;
const AGENT_HISTORY_MODES = ["call", "none"] as const;
const DEFAULT_CHAINED_GREETING = "Hey, I'm here.";

function resolveChoice<const T extends readonly string[]>(
  value: unknown,
  choices: T,
  fallback: T[number],
  path: string,
): T[number] {
  if (value === undefined) {
    return fallback;
  }
  const normalized = normalizeOptionalString(value)?.toLowerCase();
  if (!normalized || !choices.includes(normalized)) {
    throw new Error(`${path} must be one of ${choices.join(", ")}`);
  }
  return normalized;
}

function resolveMs(value: unknown, fallback: number, min: number, max: number, path: string) {
  if (value === undefined) {
    return fallback;
  }
  if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max) {
    throw new Error(`${path} must be a number from ${min} to ${max}`);
  }
  return Math.round(value);
}

function resolveHoldMs(value: unknown, fallback: number, path: string) {
  if (value === undefined) {
    return fallback;
  }
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > 60_000) {
    throw new Error(`${path} must be a whole number of milliseconds from 0 to 60000`);
  }
  return value;
}

/**
 * How hard the agent is to interrupt in realtime mode. Unset, the provider stops the agent at
 * the first caller sound, as it always has, and none of this applies.
 */
function resolveInterruption(value: unknown) {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("realtime.interruption must be an object");
  }
  const raw = asRecord(value);
  if (raw.words !== undefined && !Array.isArray(raw.words)) {
    throw new Error("realtime.interruption.words must be a list of words or phrases");
  }
  return {
    /** How long a caller must speak before the agent stops, on a call with one person. */
    holdMs: resolveHoldMs(raw.holdMs, 0, "realtime.interruption.holdMs"),
    /** The same, once the model has turned group mode on for the call. */
    groupHoldMs: resolveHoldMs(raw.groupHoldMs, 1_500, "realtime.interruption.groupHoldMs"),
    /**
     * Words that stop the agent although the sound that carried them was shorter than the
     * hold. Unset, they are the agent's name and "stop", "wait", "hold on".
     */
    words: raw.words === undefined ? undefined : normalizeTrimmedStringList(raw.words),
  };
}

/**
 * Voices a text-to-speech provider speaks for the realtime model, by the name the agent
 * switches to. Each value is laid over the host's `tts` settings, as `voice.tts` is.
 */
function resolveCharacterVoices(value: unknown): Record<string, Record<string, unknown>> {
  const voices: Record<string, Record<string, unknown>> = {};
  for (const [key, tts] of Object.entries(asRecord(value))) {
    const name = normalizeOptionalString(key);
    if (!name) {
      continue;
    }
    if (name.length > 40) {
      throw new Error("realtime.characterVoices names must not exceed 40 characters");
    }
    if (Object.keys(asRecord(tts)).length === 0) {
      throw new Error(
        `realtime.characterVoices.${name} must be text-to-speech settings, such as a provider and its voice`,
      );
    }
    voices[name] = asRecord(tts);
  }
  return voices;
}

function resolveLevel(value: unknown, fallback: number) {
  if (value === undefined) {
    return fallback;
  }
  if (typeof value !== "number" || !Number.isFinite(value) || value < -70 || value > -10) {
    throw new Error("voice.stt.speechThresholdDbfs must be a number from -70 to -10");
  }
  return value;
}

/**
 * The chained voice mode: speech to text, then a turn of the agent's own session, then text
 * to speech. Each stage is chosen here; nothing in it applies while `mode` is "realtime".
 */
function resolveVoice(value: unknown) {
  const raw = asRecord(value);
  const stt = asRecord(raw.stt);
  const local = asRecord(stt.local);
  const agent = asRecord(raw.agent);
  if (typeof agent.instructions === "string" && agent.instructions.length > 4000) {
    throw new Error("voice.agent.instructions must not exceed 4000 characters");
  }
  const command = normalizeTrimmedStringList(local.command);
  const backend = resolveChoice(
    local.backend,
    LOCAL_STT_BACKENDS,
    "media",
    "voice.stt.local.backend",
  );
  if (backend === "http" && !normalizeOptionalString(local.baseUrl)) {
    throw new Error('voice.stt.local.baseUrl is required when voice.stt.local.backend is "http"');
  }
  if (backend === "command" && !command.some((part) => part.includes("{input}"))) {
    throw new Error(
      'voice.stt.local.command must be a command line that contains {input} when voice.stt.local.backend is "command"',
    );
  }
  return {
    mode: resolveChoice(raw.mode, FACETIME_VOICE_MODES, "realtime", "voice.mode"),
    /** Caller speech stops the reply that is playing. */
    bargeIn: asBoolean(raw.bargeIn) ?? true,
    /** Spoken once when the call connects. An empty string means no greeting. */
    greeting: typeof raw.greeting === "string" ? raw.greeting.trim() : DEFAULT_CHAINED_GREETING,
    stt: {
      /** "local", or the id of a registered realtime transcription provider. */
      provider: normalizeOptionalString(stt.provider) ?? FACETIME_LOCAL_STT_PROVIDER,
      /** What a registered provider is sent. Every bundled one accepts mu-law at 8 kHz. */
      audioFormat: resolveChoice(
        stt.audioFormat,
        STT_AUDIO_FORMATS,
        "mulaw-8k",
        "voice.stt.audioFormat",
      ),
      providers: resolveProviders(stt.providers),
      local: {
        backend,
        baseUrl: normalizeOptionalString(local.baseUrl),
        model: normalizeOptionalString(local.model),
        apiKey: local.apiKey,
        language: normalizeOptionalString(local.language),
        /**
         * What transcribes a turn when the "http" or "command" backend fails: nothing, or the
         * host's own transcription. Off unless asked for, because the host's transcription
         * may be a hosted model and a local backend may have been chosen to keep audio here.
         */
        fallback: resolveChoice(
          local.fallback,
          LOCAL_STT_FALLBACKS,
          "none",
          "voice.stt.local.fallback",
        ),
        command,
        timeoutMs: resolveMs(local.timeoutMs, 30_000, 1_000, 120_000, "voice.stt.local.timeoutMs"),
      },
      /** Silence after speech that ends the caller's turn, for the local stage. */
      silenceMs: resolveMs(stt.silenceMs, 900, 200, 5_000, "voice.stt.silenceMs"),
      /** Shorter sounds are not speech: a click, a cough, a door. */
      minSpeechMs: resolveMs(stt.minSpeechMs, 250, 40, 2_000, "voice.stt.minSpeechMs"),
      /** The quietest level that can be speech. The endpointer raises it over a noisy room. */
      speechThresholdDbfs: resolveLevel(stt.speechThresholdDbfs, -34),
      /** A turn longer than this is cut and sent as it stands. */
      maxUtteranceMs: resolveMs(
        stt.maxUtteranceMs,
        30_000,
        2_000,
        300_000,
        "voice.stt.maxUtteranceMs",
      ),
      /**
       * After a turn ends, how long the caller has to carry on before it is answered. People
       * pause mid thought for longer than `silenceMs`; what follows joins the same message.
       */
      resumeMs: resolveMs(stt.resumeMs, 600, 0, 5_000, "voice.stt.resumeMs"),
    },
    agent: {
      /** The session that answers. Unset, it is the call's own session of realtime.sessionKey's agent. */
      sessionKey: normalizeOptionalString(agent.sessionKey),
      /**
       * "call" keeps this call's turns as the agent's context. "none" sends each turn alone,
       * for an agent whose model is itself a session that remembers (a bridge to another Gateway).
       */
      history: resolveChoice(agent.history, AGENT_HISTORY_MODES, "call", "voice.agent.history"),
      instructions: normalizeOptionalString(agent.instructions),
      timeoutMs:
        agent.timeoutMs === undefined
          ? undefined
          : resolveMs(agent.timeoutMs, 0, 1_000, 3_600_000, "voice.agent.timeoutMs"),
    },
    /** Laid over the host's `tts` settings for this call: provider, voice, model. */
    tts: asRecord(raw.tts),
  };
}

/** Names for the people on a call, keyed by FaceTime handle. */
function resolveParticipantNames(value: unknown): Record<string, string> {
  const names: Record<string, string> = {};
  for (const [handle, name] of Object.entries(asRecord(value))) {
    const key = normalizeOptionalString(handle);
    const label = normalizeOptionalString(name);
    if (key && label) {
      names[key] = label.slice(0, 80);
    }
  }
  return names;
}

function resolveProviders(value: unknown): Record<string, Record<string, unknown>> {
  const raw = asRecord(value);
  const providers: Record<string, Record<string, unknown>> = {};
  for (const [key, providerConfig] of Object.entries(raw)) {
    const id = normalizeOptionalString(key);
    if (id) {
      providers[id] = asRecord(providerConfig);
    }
  }
  return providers;
}

function resolveCanvas(value: unknown) {
  const raw = asRecord(value);
  const gateway = asRecord(raw.gateway);
  const ingress = asRecord(raw.ingress);
  const gatewayEnabled = asBoolean(gateway.enabled) ?? false;
  const ingressEnabled = asBoolean(ingress.enabled) ?? false;
  const url = normalizeOptionalString(gateway.url);
  const target = url ? URL.parse(url) : undefined;
  const tokenEnv = normalizeOptionalString(gateway.tokenEnv) ?? "FACETIME_CANVAS_GATEWAY_TOKEN";
  const host = normalizeOptionalString(ingress.host);
  const port = ingress.port ?? 18795;
  const allowPeers =
    ingress.allowPeers === undefined ? undefined : normalizeTrimmedStringList(ingress.allowPeers);
  if (gatewayEnabled && !url) {
    throw new Error("canvas.gateway.url is required when canvas.gateway.enabled is true");
  }
  if (
    url &&
    (!target ||
      !["ws:", "wss:"].includes(target.protocol) ||
      target.username ||
      target.password ||
      target.hash ||
      target.search)
  ) {
    throw new Error(
      "canvas.gateway.url must be a ws or wss endpoint without embedded credentials, query, or fragment",
    );
  }
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(tokenEnv)) {
    throw new Error("canvas.gateway.tokenEnv must be an environment variable name");
  }
  if (ingressEnabled && !host) {
    throw new Error("canvas.ingress.host is required when canvas.ingress.enabled is true");
  }
  if (host && (!isIP(host) || host === "0.0.0.0" || host === "::" || host === "::0")) {
    throw new Error("canvas.ingress.host must be a specific IP address");
  }
  if (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error("canvas.ingress.port must be a TCP port from 1 through 65535");
  }
  if (ingressEnabled && !allowPeers?.length) {
    throw new Error(
      "canvas.ingress.allowPeers must contain at least one IP address when canvas.ingress.enabled is true",
    );
  }
  if (allowPeers?.some((peer) => !isIP(peer))) {
    throw new Error("canvas.ingress.allowPeers must contain IP literals");
  }
  return {
    enabled: asBoolean(raw.enabled) ?? false,
    rendererBinary:
      normalizeOptionalString(raw.rendererBinary) ??
      "/Applications/LuxCamera.app/Contents/MacOS/LuxCamera",
    gateway:
      gatewayEnabled && target
        ? { enabled: true as const, url: target.href, tokenEnv }
        : { enabled: false as const, url: target?.href, tokenEnv },
    ingress:
      ingressEnabled && host && allowPeers
        ? { enabled: true as const, host, port, allowPeers }
        : { enabled: false as const, host, port, allowPeers },
  };
}

export function resolveFaceTimeConfig(input: unknown) {
  const raw = asRecord(input);
  const trustedTeamId = asRecord(raw.helper).trustedTeamId;
  if (
    trustedTeamId !== undefined &&
    (typeof trustedTeamId !== "string" || !/^[A-Z0-9]{10}$/u.test(trustedTeamId))
  ) {
    throw new Error("helper.trustedTeamId must be 10 uppercase alphanumeric characters");
  }
  const realtime = asRecord(raw.realtime);
  if (typeof realtime.instructions === "string" && realtime.instructions.length > 4000) {
    throw new Error("realtime.instructions must not exceed 4000 characters");
  }
  return {
    enabled: asBoolean(raw.enabled) ?? true,
    helper: { trustedTeamId },
    ownerHandles: normalizeTrimmedStringList(raw.ownerHandles),
    realtime: {
      provider: normalizeOptionalString(realtime.provider),
      model: normalizeOptionalString(realtime.model),
      voice: normalizeOptionalString(realtime.voice),
      sessionKey: normalizeOptionalString(realtime.sessionKey) ?? "main",
      toolPolicy: resolveRealtimeVoiceAgentConsultToolPolicy(realtime.toolPolicy),
      instructions: normalizeOptionalString(realtime.instructions) ?? DEFAULT_INSTRUCTIONS,
      providers: resolveProviders(realtime.providers),
      interruption: resolveInterruption(realtime.interruption),
      characterVoices: resolveCharacterVoices(realtime.characterVoices),
    },
    voice: resolveVoice(raw.voice),
    // What to call each person on a call. Without an entry, a participant goes by the name
    // in this Mac's Contacts, or by the last digits of the number.
    participants: { names: resolveParticipantNames(asRecord(raw.participants).names) },
    // Both features change what leaves and enters the call, so they stay opt-in.
    vision: { enabled: asBoolean(asRecord(raw.vision).enabled) ?? false },
    avatar: { enabled: asBoolean(asRecord(raw.avatar).enabled) ?? false },
    canvas: resolveCanvas(raw.canvas),
    // Keeps what was said and seen on this Mac's disk, so it is opt-in as well. `media` adds
    // the sound of both sides and a movie of the call window to each record.
    callRecords: {
      enabled: asBoolean(asRecord(raw.callRecords).enabled) ?? false,
      media: asBoolean(asRecord(raw.callRecords).media) ?? false,
    },
  };
}

export function validateFaceTimeConfig(config: FaceTimeConfig): {
  valid: boolean;
  errors: string[];
} {
  const errors: string[] = [];
  if (!config.ownerHandles.length) {
    errors.push("ownerHandles must contain at least one authorized FaceTime handle");
  }
  if (process.platform !== "darwin") {
    errors.push("facetime requires macOS");
  }
  return { valid: errors.length === 0, errors };
}
