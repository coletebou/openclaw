import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import type { RuntimeLogger } from "openclaw/plugin-sdk/plugin-runtime";
import type {
  RealtimeVoiceBridgeSession,
  RealtimeVoiceTool,
  RealtimeVoiceToolCallEvent,
  TalkEventInput,
} from "openclaw/plugin-sdk/realtime-voice";
import { labelFaceTimeCallerTurn, type FaceTimeParticipantTracker } from "./call-participants.js";

export const FACETIME_PARTICIPANTS_TOOL_NAME = "facetime_participants";
export const FACETIME_PARTICIPANTS_TOOL: RealtimeVoiceTool = {
  type: "function",
  name: FACETIME_PARTICIPANTS_TOOL_NAME,
  description:
    "Says who is on this FaceTime call right now, which of them is your owner, and who spoke last. Use it when several people are on the call and you need to know who you are answering, and when someone asks who is on the call.",
  parameters: { type: "object", properties: {} },
};

// Speech that ended and whose words have not arrived yet. Transcripts come in order, so a
// short queue pairs each with its speech; more than this many waiting means some were dropped.
const MAX_WAITING_TURNS = 8;
// Without a known start for the turn, look at its last few seconds.
const UNTIMED_TURN_MS = 3_000;

/**
 * The realtime voice mode's view of who is on the call: turns group detection into the
 * call's group mode, names the speaker of each caller turn for the transcript and the agent
 * consult, and answers the model's participants tool.
 */
export function createFaceTimeTalkParticipants(params: {
  participants: FaceTimeParticipantTracker;
  logger: RuntimeLogger;
  getBridge: () => RealtimeVoiceBridgeSession | undefined;
  ensureTurn: () => string;
  remember: (input: TalkEventInput) => void;
  /** A line for the Gateway log and the call record. It carries counts, never names. */
  trace: (detail: string) => void;
  /** A line for the call record alone, which may name people. */
  record: (detail: string) => void;
  /** More than one other person joined the call, or the call is back to one. */
  onGroup: (group: boolean) => void;
  now?: () => number;
}) {
  // Looked up on each call, so a clock replaced after the call began is the one read.
  const now = params.now ?? (() => Date.now());
  const tracker = params.participants;
  let group = false;
  let speechStartedAt: number | undefined;
  const waitingTurns: Array<{ startedAtMs: number; endedAtMs: number }> = [];
  let lastSpeaker: string | undefined;
  let unsubscribe: (() => void) | undefined;

  const rosterChanged = () => {
    const people = tracker.joined();
    const nowGroup = tracker.isGroup();
    params.trace(
      `participants: ${people.length} other ${people.length === 1 ? "person" : "people"} on the call`,
    );
    params.record(`participants are ${people.map(tracker.label).join(", ") || "nobody yet"}`);
    if (nowGroup !== group) {
      group = nowGroup;
      params.onGroup(group);
    }
  };

  return {
    /** Starts following the call's participants. Reports the people already on it. */
    start() {
      if (unsubscribe) {
        return;
      }
      unsubscribe = tracker.subscribe(rosterChanged);
      if (tracker.known()) {
        rosterChanged();
      }
    },
    stop() {
      unsubscribe?.();
      unsubscribe = undefined;
    },
    /** A server event of the provider session the call speaks through. */
    providerEvent(type: string) {
      if (type === "input_audio_buffer.speech_started") {
        speechStartedAt = now();
      } else if (type === "input_audio_buffer.speech_stopped") {
        const endedAtMs = now();
        waitingTurns.push({
          startedAtMs: speechStartedAt ?? endedAtMs - UNTIMED_TURN_MS,
          endedAtMs,
        });
        speechStartedAt = undefined;
        if (waitingTurns.length > MAX_WAITING_TURNS) {
          waitingTurns.shift();
        }
      }
    },
    /**
     * The caller's finished words. On a group call the result starts with the speaker's name
     * in square brackets when one person clearly spoke; otherwise it is the words as given.
     */
    callerSaid(text: string): string {
      const endedAtMs = now();
      const turn = waitingTurns.shift() ?? { startedAtMs: endedAtMs - UNTIMED_TURN_MS, endedAtMs };
      if (!text.trim()) {
        return text;
      }
      const labelled = labelFaceTimeCallerTurn({ participants: tracker, text, ...turn });
      if (tracker.isGroup()) {
        lastSpeaker = labelled.speaker?.label;
        // The raw levels show how the choice was made, for tuning it against real calls.
        params.record(
          `speaker ${labelled.speaker ? `${labelled.speaker.label}, ${Math.round(labelled.speaker.share * 100)}% of the audio priority` : "unclear"} over ${turn.endedAtMs - turn.startedAtMs}ms; now ${tracker.levels()}`,
        );
      } else if (labelled.speaker) {
        lastSpeaker = labelled.speaker.label;
      }
      return labelled.text;
    },
    /** The model's participants tool. Answered here, without the agent. */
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
      const people = tracker.joined();
      const result = {
        ok: true,
        groupCall: tracker.isGroup(),
        people: people.map((participant) => ({
          name: tracker.label(participant),
          owner: tracker.isOwner(participant),
          muted: participant.muted,
        })),
        ...(lastSpeaker ? { lastSpeaker } : {}),
        note:
          people.length > 1
            ? "Several people share this call. Answer the person who spoke; lastSpeaker is missing when it was unclear."
            : "One other person is on this call.",
      };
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
        const message = formatErrorMessage(error);
        params.logger.debug?.(`[facetime] participants result was not delivered: ${message}`);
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
