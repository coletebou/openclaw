import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import type { RuntimeLogger } from "openclaw/plugin-sdk/plugin-runtime";
import type {
  RealtimeVoiceBridgeSession,
  RealtimeVoiceToolCallEvent,
  ResolvedRealtimeVoiceProvider,
  TalkEventInput,
} from "openclaw/plugin-sdk/realtime-voice";
import { normalizeOptionalString } from "openclaw/plugin-sdk/string-coerce-runtime";
import { raceWithTimeout } from "openclaw/plugin-sdk/time-runtime";
import type { FaceTimeCharacterVoices } from "./talk-character.js";
import { REALTIME_READY_TIMEOUT_MS } from "./talk-driver-config.js";

/** How a provider session that is not yet the call's reports that it can take over, or cannot. */
export type FaceTimeSessionOpening = { ready: () => void; failed: (error: Error) => void };

/**
 * The voices this call's provider and model offer, and the one a session of it speaks in. The
 * voice is undefined while the provider's own default is in use: providers do not report which
 * voice that is, so the first change away from it cannot be recognized as a change to itself.
 */
export function readFaceTimeVoiceCatalog(resolved: ResolvedRealtimeVoiceProvider) {
  const model = normalizeOptionalString(resolved.providerConfig.model);
  const voices = [
    ...(resolved.capabilities?.voices ??
      (model ? resolved.capabilities?.voicesByModel?.[model] : undefined) ??
      resolved.provider.voices ??
      []),
  ];
  // Providers read a configured speakerVoice before voice.
  const configured =
    normalizeOptionalString(resolved.providerConfig.speakerVoice) ??
    normalizeOptionalString(resolved.providerConfig.voice);
  return {
    // In the catalog's spelling, so asking for the voice in use is recognized as no change.
    voice:
      voices.find((candidate) => candidate.toLowerCase() === configured?.toLowerCase()) ??
      configured,
    voices,
  };
}

const closeQuietly = async (session: RealtimeVoiceBridgeSession | undefined) => {
  try {
    await session?.close();
  } catch {
    // The session is being discarded; the call no longer depends on how it ends.
  }
};

/**
 * Owns one call's speaking voice: the model's voice tool and the change itself. A realtime
 * session cannot change voice once it has spoken, so a change opens a second provider session
 * in the new voice, hands the call to it, and closes the first. A character voice is spoken
 * for the model by a text-to-speech provider, so choosing one keeps the session.
 */
export function createFaceTimeVoice(params: {
  voice: string | undefined;
  voices: readonly string[];
  /** Voices a text-to-speech provider speaks for the model, offered by the same tool. */
  characters?: FaceTimeCharacterVoices;
  logger: RuntimeLogger;
  getBridge: () => RealtimeVoiceBridgeSession | undefined;
  ensureTurn: () => string;
  remember: (input: TalkEventInput) => void;
  trace: (detail: string) => void;
  /** Resolves the call's provider as it would be configured to speak in `voice`. */
  resolve: (voice: string) => Promise<ResolvedRealtimeVoiceProvider>;
  /** Creates a session of that provider that takes the call over in `voice`. Silent until adopted. */
  open: (
    provider: ResolvedRealtimeVoiceProvider,
    opening: FaceTimeSessionOpening,
    voice: string,
  ) => RealtimeVoiceBridgeSession;
  /** Makes an opened session the call's and returns the session it replaces. */
  adopt: (session: RealtimeVoiceBridgeSession) => RealtimeVoiceBridgeSession | undefined;
  /** Rejects when the call's media stops, so a change never outlives its call. */
  callEnded: Promise<never>;
}) {
  // The provider session's own voice. A character, while one is on, is what the caller hears.
  let current = params.voice;
  let changing = false;
  const characters = params.characters;
  // The provider's own voices come first, so a character cannot take the name of one.
  const voices = [
    ...params.voices,
    ...(characters?.names ?? []).filter(
      (name) => !params.voices.some((voice) => voice.toLowerCase() === name.toLowerCase()),
    ),
  ];

  const changeTo = async (voice: string) => {
    const provider = await params.resolve(voice);
    if (readFaceTimeVoiceCatalog(provider).voice !== voice) {
      throw new Error("the provider did not select that voice");
    }
    const ready = createDeferred<void>();
    void ready.promise.catch(() => {});
    const candidate = params.open(
      provider,
      { ready: () => ready.resolve(), failed: (error) => ready.reject(error) },
      voice,
    );
    try {
      await raceWithTimeout(
        // The ended call is listed first, so it wins over a session that became ready too late.
        () => Promise.race([params.callEnded, Promise.all([candidate.connect(), ready.promise])]),
        REALTIME_READY_TIMEOUT_MS,
        () => {
          throw new Error("the new voice was not ready within 15 seconds");
        },
        { ref: false },
      );
    } catch (error) {
      await closeQuietly(candidate);
      throw error;
    }
    // Not awaited: the new session already hears the caller, and its confirmation must not wait
    // behind the old connection closing.
    void closeQuietly(params.adopt(candidate));
  };

  return {
    async handleTool(event: RealtimeVoiceToolCallEvent) {
      const callId = event.callId || event.itemId;
      const turnId = params.ensureTurn();
      params.remember({
        type: "tool.call",
        turnId,
        itemId: event.itemId,
        callId,
        payload: { name: event.name, args: event.args },
      });
      const settle = (result: Record<string, unknown>) =>
        params.remember({
          type: "tool.result",
          turnId,
          callId,
          payload: { name: event.name, result },
          final: true,
        });
      const asked = (event.args as { voice?: unknown } | undefined)?.voice;
      const wanted = typeof asked === "string" ? asked.trim().toLowerCase() : "";
      const voice = voices.find((candidate) => candidate.toLowerCase() === wanted);
      const character = voice !== undefined && !params.voices.includes(voice);
      const heard = characters?.current() ?? current;
      let result: Record<string, unknown>;
      if (!wanted) {
        result = { ok: true, voice: heard, voices };
      } else if (!voice) {
        result = { ok: false, error: `no voice named "${wanted}"`, voices };
      } else if (voice === heard) {
        // Worded so it cannot be read as a change that failed.
        result = {
          ok: true,
          voice,
          message: `You are already speaking in ${voice}. Nothing needs to change.`,
        };
      } else if (changing) {
        result = { ok: false, error: "a voice change is already under way" };
      } else {
        changing = true;
        // Only a provider voice other than the session's own needs a session of its own.
        const moves = !character && voice !== current;
        let failure: string | undefined;
        try {
          if (moves) {
            await changeTo(voice);
          }
          await characters?.select(character ? voice : undefined);
        } catch (error) {
          failure = formatErrorMessage(error);
        } finally {
          changing = false;
        }
        if (failure !== undefined) {
          // The call keeps the session and the voice it had.
          params.logger.warn(`[facetime] voice change to ${voice} failed: ${failure}`);
          params.trace(`voice change to ${voice} failed: ${failure}`);
          result = { ok: false, error: `the voice could not be changed: ${failure}`, voice: heard };
        } else {
          params.trace(`voice changed: ${heard ?? "provider default"} -> ${voice}`);
          if (moves) {
            current = voice;
            settle({ ok: true, voice, changed: true });
            // The session that asked is closed and cannot take a result. The new one has the
            // conversation so far, and its first words tell the caller the change worked.
            params
              .getBridge()
              ?.triggerGreeting(
                `The voice change the caller asked for is complete: you now speak as ${voice}. Do not call any tool. Tell the caller in one short sentence that this is your new voice, ${voice}.`,
              );
            return;
          }
          // The session carries on and reads this itself; its next words are in the new voice.
          result = {
            ok: true,
            voice,
            changed: true,
            message: character
              ? `You now speak as ${voice}. Another voice reads your words aloud, so say everything in plain words. Tell the caller in one short sentence that this is your new voice.`
              : `You speak as ${voice} again. Tell the caller so in one short sentence.`,
          };
        }
      }
      try {
        await params.getBridge()?.submitToolResult(callId, result);
        settle(result);
      } catch (error) {
        // A lost answer costs one request, never the call: the caller can ask again.
        const message = formatErrorMessage(error);
        params.logger.debug?.(`[facetime] voice result was not delivered: ${message}`);
        params.remember({
          type: "tool.error",
          turnId,
          callId,
          payload: { name: event.name, error: message },
          final: true,
        });
      }
    },
  };
}
