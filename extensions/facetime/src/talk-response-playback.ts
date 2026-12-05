import type {
  RealtimeVoiceBridgeSession,
  RealtimeVoiceResponseOutcome,
  TalkEventInput,
} from "openclaw/plugin-sdk/realtime-voice";
import type { startFaceTimeAudioPump } from "./audio-pump.js";

// A response the model has finished generating keeps playing when the next one starts, if
// this little of it is left: the filler said before a tool call ("let me check that") ends
// on its last word instead of being cut mid-sentence by the answer that follows it.
const FINISHED_RESPONSE_PLAY_OUT_MAX_MS = 8_000;

/**
 * Follows the model response the caller is hearing on the call's media clock: when it began,
 * how much of it has played, and how it ended. It belongs to the call, not to a provider
 * session, so it carries on when a voice change replaces the session.
 */
export function createFaceTimeResponsePlayback(params: {
  getPump: () => ReturnType<typeof startFaceTimeAudioPump> | undefined;
  getBridge: () => RealtimeVoiceBridgeSession | undefined;
  speechEnded: (reason: string) => void;
  remember: (input: TalkEventInput) => void;
  finishOutputAudio: (reason: string) => void;
  endTurn: (reason: string) => boolean;
  /**
   * The call decides its own interruptions (`realtime.interruption`). A reply that starts
   * while a finished one is still playing then waits for it, however much is left, and only
   * one reply waits at a time: the provider answers every sound that did not interrupt.
   */
  queueReplies?: boolean;
  trace?: (detail: string) => void;
}) {
  let mediaTimestampMs = 0;
  let response:
    | {
        id?: string;
        startTimestampMs: number;
        playbackStartFrame: number;
        /** It has speech, not only a tool call. */
        hasAudio?: boolean;
        outcome?: RealtimeVoiceResponseOutcome;
      }
    | undefined;
  const settledResponseIds = new Set<string>();
  let suppressNextUnkeyedLegacyTerminal = false;
  // A reply that is not played, because one already waits behind the reply being heard.
  let dropped: { id?: string } | undefined;

  const playedMs = () =>
    response === undefined
      ? 0
      : Math.max(
          0,
          ((params.getPump()?.playedAudioFrames() ?? 0) - response.playbackStartFrame) / 24,
        );
  const reset = () => {
    response = undefined;
  };
  const rememberSettledResponse = (responseId: string | undefined) => {
    if (!responseId) {
      return;
    }
    settledResponseIds.add(responseId);
    if (settledResponseIds.size > 64) {
      const oldest = settledResponseIds.values().next().value;
      if (oldest) {
        settledResponseIds.delete(oldest);
      }
    }
  };
  const finishDrained = () => {
    const current = response;
    if (!current || current.outcome?.status !== "completed") {
      return;
    }
    mediaTimestampMs = Math.max(mediaTimestampMs, current.startTimestampMs + playedMs());
    params.getBridge()?.setMediaTimestamp(Math.floor(mediaTimestampMs));
    rememberSettledResponse(current.id);
    params.speechEnded("model finished speaking");
    reset();
    params.finishOutputAudio("playback-drained");
    params.endTurn("completed");
  };
  const start = (responseId?: string) => {
    if (response && responseId && response.id === responseId) {
      return;
    }
    if (response && responseId && !response.id) {
      response.id = responseId;
      return;
    }
    if (dropped) {
      if (dropped.id === responseId) {
        return;
      }
      dropped = undefined;
    }
    const pump = params.getPump();
    if (response) {
      const remainingMs = (pump?.queuedAudioFrames() ?? 0) / 24;
      const finished = response.outcome?.status === "completed";
      if (
        params.queueReplies &&
        finished &&
        response.hasAudio &&
        (pump?.playedAudioFrames() ?? 0) < response.playbackStartFrame
      ) {
        // The current reply has speech that has not begun to play: it is the one waiting.
        dropped = { id: responseId };
        params.trace?.("reply dropped: one already queued");
        return;
      }
      if (finished && (params.queueReplies || remainingMs <= FINISHED_RESPONSE_PLAY_OUT_MAX_MS)) {
        // The new response's audio queues behind what is left of this one.
        mediaTimestampMs = Math.max(
          mediaTimestampMs,
          response.startTimestampMs + playedMs() + remainingMs,
        );
        rememberSettledResponse(response.id);
        params.finishOutputAudio("response-followed");
        params.endTurn("completed");
      } else {
        params.speechEnded("response superseded");
        pump?.clearOutputAudio();
        params.finishOutputAudio("response-superseded");
        params.endTurn("response-superseded");
      }
    }
    response = {
      id: responseId,
      startTimestampMs: mediaTimestampMs,
      // After anything still queued, including the silence that flushes SoX.
      playbackStartFrame: (pump?.playedAudioFrames() ?? 0) + (pump?.queuedAudioFrames() ?? 0),
    };
    params.getBridge()?.setMediaTimestamp(Math.floor(mediaTimestampMs));
  };
  const finish = (outcome: RealtimeVoiceResponseOutcome, typed: boolean) => {
    if (outcome.responseId && settledResponseIds.has(outcome.responseId)) {
      return;
    }
    if (dropped && dropped.id === outcome.responseId) {
      dropped = undefined;
      rememberSettledResponse(outcome.responseId);
      if (!outcome.responseId && typed) {
        suppressNextUnkeyedLegacyTerminal = true;
      }
      return;
    }
    if (outcome.responseId && response?.id && outcome.responseId !== response.id) {
      return;
    }
    if (!response) {
      start(outcome.responseId);
    }
    if (!response) {
      return;
    }
    response.outcome = outcome;
    if (!outcome.responseId && typed) {
      suppressNextUnkeyedLegacyTerminal = true;
    }
    if (outcome.status === "completed") {
      params.getPump()?.finishOutputAudio();
      if ((params.getPump()?.queuedAudioFrames() ?? 0) <= 0) {
        finishDrained();
      }
      return;
    }
    params.speechEnded(`response ${outcome.status}`);
    params.getPump()?.clearOutputAudio();
    if (outcome.status === "failed" || outcome.status === "incomplete") {
      params.remember({ type: "session.error", payload: outcome, final: true });
    }
    rememberSettledResponse(outcome.responseId);
    params.finishOutputAudio(outcome.status);
    params.endTurn(outcome.status);
    reset();
  };

  return {
    playedMs,
    reset,
    /** Also forgets a reply that is not being played: its provider session is gone. */
    resetSession() {
      reset();
      dropped = undefined;
    },
    /** A response has started and has not yet been heard out, cut off or failed. */
    active: () => response !== undefined,
    /** Audio arriving now belongs to a reply that is not played. */
    dropping: () => dropped !== undefined,
    start,
    finish,
    finishDrained,
    /** Audio of the current response arrived, perhaps before the provider announced one. */
    startIfIdle() {
      if (!response) {
        start();
      }
      if (response) {
        response.hasAudio = true;
      }
    },
    /** Moves the call's media clock on by the caller audio just heard. */
    advanceMedia(ms: number) {
      mediaTimestampMs += ms;
      return mediaTimestampMs;
    },
    /** A provider's untyped response.done, which the typed outcome may already have settled. */
    finishUntyped(responseId: string | undefined) {
      if (!responseId && suppressNextUnkeyedLegacyTerminal) {
        suppressNextUnkeyedLegacyTerminal = false;
        return;
      }
      finish({ status: "completed", ...(responseId ? { responseId } : {}) }, false);
    },
  };
}
