import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import type { RuntimeLogger } from "openclaw/plugin-sdk/plugin-runtime";
import type {
  RealtimeVoiceBridgeSession,
  RealtimeVoiceToolCallEvent,
  TalkEventInput,
} from "openclaw/plugin-sdk/realtime-voice";

/** With the agent's name, the words that stop the agent when `realtime.interruption.words` is unset. */
export const FACETIME_INTERRUPTION_STOP_WORDS = ["stop", "wait", "hold on"] as const;

const escapeForPattern = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");

/** Matches any of the words as whole words or phrases, whatever their case and spacing. */
function wordMatcher(words: readonly string[]): (text: string) => boolean {
  const patterns = words
    .map((word) => word.trim())
    .filter(Boolean)
    .map((word) => word.split(/\s+/u).map(escapeForPattern).join("\\s+"));
  if (patterns.length === 0) {
    return () => false;
  }
  const pattern = new RegExp(
    `(?<![\\p{L}\\p{N}])(?:${patterns.join("|")})(?![\\p{L}\\p{N}])`,
    "iu",
  );
  return (text) => pattern.test(text);
}

/**
 * Owns one call's interruptions when `realtime.interruption` is set. The provider then no
 * longer cuts the agent off at the first caller sound: this does, once the caller has spoken
 * for the hold time, or has said one of the stop words. A cough or a "thanks" is shorter than
 * the hold, so the agent finishes its sentence.
 *
 * Group mode is per call and starts off; in it the hold is `groupHoldMs` instead of `holdMs`.
 * The call turns it on when the native helper reports more than one other person, and the
 * model turns it on with its tool when it learns that several people share one phone.
 */
export function createFaceTimeInterruption(params: {
  holdMs: number;
  groupHoldMs: number;
  words: readonly string[];
  logger: RuntimeLogger;
  getBridge: () => RealtimeVoiceBridgeSession | undefined;
  /** The caller can hear the agent, or a response of the agent is on its way. */
  agentSpeaking: () => boolean;
  onGroupModeRequest?: (on: boolean) => void;
  ensureTurn: () => string;
  remember: (input: TalkEventInput) => void;
  trace: (detail: string) => void;
}) {
  const saysStopWord = wordMatcher(params.words);
  // Asked for through the model's tool, or seen in the call's own list of participants.
  let groupAsked = false;
  let groupDetected = false;
  const groupMode = () => groupAsked || groupDetected;
  // The caller sound under way: when it began, and the timer that ends its hold.
  let sound: { startedAt: number; holdMs: number; timer: NodeJS.Timeout } | undefined;
  // The caller's latest sound ended inside its hold while the agent spoke. Its words are
  // transcribed after it ends, so only then can a stop word in it be seen.
  let soundIgnored = false;

  const endSound = () => {
    clearTimeout(sound?.timer);
    sound = undefined;
  };
  const interrupt = () => {
    soundIgnored = false;
    try {
      // `force` waives the provider's guard for the first quarter second of a reply. That
      // guard is for echo at the first sound; here the caller has already been heard out.
      params.getBridge()?.handleBargeIn({ audioPlaybackActive: true, force: true });
    } catch (error) {
      params.logger.warn(`[facetime] interruption failed: ${formatErrorMessage(error)}`);
    }
  };

  return {
    /** A server event of the provider session the call speaks through. */
    providerEvent(type: string) {
      if (type === "input_audio_buffer.speech_started") {
        endSound();
        const holdMs = groupMode() ? params.groupHoldMs : params.holdMs;
        if (holdMs <= 0) {
          // No hold: every caller sound interrupts, as the provider's own interruption does.
          interrupt();
          return;
        }
        if (!params.agentSpeaking()) {
          // The caller has the floor. What they say now is a turn, not an interruption.
          soundIgnored = false;
        }
        // The hold runs even while the agent is silent: a reply can start under the caller.
        const timer = setTimeout(() => {
          sound = undefined;
          if (params.agentSpeaking()) {
            params.trace(`interruption after ${holdMs}ms of caller speech`);
            interrupt();
          }
        }, holdMs);
        timer.unref?.();
        sound = { startedAt: Date.now(), holdMs, timer };
      } else if (type === "input_audio_buffer.speech_stopped" && sound) {
        const { startedAt, holdMs } = sound;
        endSound();
        if (params.agentSpeaking()) {
          soundIgnored = true;
          params.trace(
            `interruption ignored: ${Date.now() - startedAt}ms of caller sound, under ${holdMs}ms`,
          );
        }
      }
    },
    /** The caller's finished words, which arrive after the sound that carried them has ended. */
    callerSaid(text: string) {
      if (soundIgnored && params.agentSpeaking() && saysStopWord(text)) {
        params.trace("interruption by a stop word");
        interrupt();
      }
    },
    /** Forgets the caller sound under way: the call ended, or its provider session changed. */
    reset() {
      endSound();
      soundIgnored = false;
    },
    /** The call's participants say that it is a group call, or that it no longer is. */
    setGroupDetected(detected: boolean) {
      if (groupDetected === detected) {
        return;
      }
      groupDetected = detected;
      params.trace(
        `group mode ${groupMode() ? "on" : "off"}: ${detected ? "more than one other person is on the call" : "one other person is left on the call"}`,
      );
    },
    /** The model's group mode tool. Answered here, without the agent. */
    async handleGroupModeTool(event: RealtimeVoiceToolCallEvent) {
      const callId = event.callId || event.itemId;
      const turnId = params.ensureTurn();
      params.remember({
        type: "tool.call",
        turnId,
        itemId: event.itemId,
        callId,
        payload: { name: event.name, args: event.args },
      });
      const asked = (event.args as { on?: unknown } | undefined)?.on;
      let result: Record<string, unknown>;
      if (typeof asked === "boolean") {
        groupAsked = asked;
        params.onGroupModeRequest?.(asked);
        params.trace(`group mode ${groupMode() ? "on" : "off"}`);
        result = {
          ok: true,
          groupMode: groupMode(),
          ...(groupDetected && !asked
            ? { note: "More than one other person is on the call, so group mode stays on." }
            : {}),
        };
      } else {
        result = { ok: false, error: "on must be true or false", groupMode: groupMode() };
      }
      try {
        await params.getBridge()?.submitToolResult(callId, result);
        params.remember({
          type: "tool.result",
          turnId,
          callId,
          payload: { name: event.name, result },
          final: true,
        });
      } catch (error) {
        // A lost answer costs one request, never the call: the mode is already set.
        const message = formatErrorMessage(error);
        params.logger.debug?.(`[facetime] group mode result was not delivered: ${message}`);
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
