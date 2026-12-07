import type { RuntimeLogger } from "openclaw/plugin-sdk/plugin-runtime";
import type {
  RealtimeVoiceBridgeSession,
  RealtimeVoiceToolCallEvent,
  TalkEventInput,
} from "openclaw/plugin-sdk/realtime-voice";
import type { FaceTimeParticipantTracker } from "./call-participants.js";
import type { FaceTimeConfig } from "./config.js";
import { FACETIME_GROUP_MODE_TOOL_NAME } from "./talk-driver-config.js";
import {
  createFaceTimeInterruption,
  FACETIME_INTERRUPTION_STOP_WORDS,
} from "./talk-interruption.js";
import {
  createFaceTimeTalkParticipants,
  FACETIME_PARTICIPANTS_TOOL_NAME,
} from "./talk-participants.js";

// How OpenAI's realtime API refuses to start a reply while another is being generated.
const REPLY_REFUSED_ERROR_PREFIX = "Conversation already has an active response in progress:";

/**
 * Who has the floor on a call: when a caller's sound stops the agent, whether the call is a
 * group call, and who spoke each caller turn. The two parts are optional and independent
 * (interruptions need `realtime.interruption`, people need a helper that reports them), and
 * meet in one place: more than one other person on the call turns group mode on.
 */
export function createFaceTimeCallFloor(params: {
  interruption: FaceTimeConfig["realtime"]["interruption"];
  /** The agent's name, a stop word unless the config lists its own words. */
  agentName?: string;
  participants?: FaceTimeParticipantTracker;
  logger: RuntimeLogger;
  getBridge: () => RealtimeVoiceBridgeSession | undefined;
  /** The caller can hear the agent, or a response of the agent is on its way. */
  agentSpeaking: () => boolean;
  ensureTurn: () => string;
  remember: (input: TalkEventInput) => void;
  /** A line for the Gateway log and the call record. It carries counts, never names. */
  trace: (detail: string) => void;
  /** A line for the call record alone, which may name people. */
  record: (detail: string) => void;
  onGroupModeRequest?: (on: boolean) => void;
}) {
  const { logger, getBridge, ensureTurn, remember, trace } = params;
  const shared = { logger, getBridge, ensureTurn, remember, trace };
  const interruption = params.interruption
    ? createFaceTimeInterruption({
        holdMs: params.interruption.holdMs,
        groupHoldMs: params.interruption.groupHoldMs,
        words: params.interruption.words ?? [
          params.agentName?.trim() || "lux",
          ...FACETIME_INTERRUPTION_STOP_WORDS,
        ],
        agentSpeaking: params.agentSpeaking,
        onGroupModeRequest: params.onGroupModeRequest,
        ...shared,
      })
    : undefined;
  const people = params.participants
    ? createFaceTimeTalkParticipants({
        participants: params.participants,
        record: params.record,
        onGroup: (group) => interruption?.setGroupDetected(group),
        ...shared,
      })
    : undefined;

  return {
    /** Set, the call decides when a caller interrupts the agent; unset, the provider does. */
    ownsInterruption: interruption !== undefined,
    /** The tools a provider session of this call can be given. */
    tools(supportsToolCalls: boolean) {
      return {
        groupMode: interruption !== undefined && supportsToolCalls,
        // Only a helper that reports participants can answer the tool.
        participants: params.participants?.known() === true && supportsToolCalls,
      };
    },
    /** Starts following the people on the call, once the call record can take their names. */
    start: () => people?.start(),
    /** The call's media stopped. */
    stop() {
      people?.stop();
      interruption?.reset();
    },
    /** The provider session changed; a caller sound of the old one no longer counts. */
    reset: () => interruption?.reset(),
    /** A server event of the provider session the call speaks through. */
    providerEvent(type: string) {
      interruption?.providerEvent(type);
      people?.providerEvent(type);
    },
    /** The caller's finished words, with the speaker's name in front on a group call. */
    nameSpeaker: (text: string) => people?.callerSaid(text) ?? text,
    /** The caller's finished words, as said: a stop word in them can end the agent's speech. */
    callerSaid: (text: string) => interruption?.callerSaid(text),
    /**
     * The provider would not start a reply because the agent's was still being generated: a
     * caller sound that did not interrupt it ended meanwhile. Seen on a live session, where the
     * provider sends it as an error. It is what a held-off interruption asks for, not a failure.
     */
    replyRefused(error: Error): boolean {
      if (!interruption || !error.message.startsWith(REPLY_REFUSED_ERROR_PREFIX)) {
        return false;
      }
      trace("reply not started: the agent was still answering");
      return true;
    },
    /** Answers a tool of the floor's own. False when the tool is someone else's. */
    async handleTool(event: RealtimeVoiceToolCallEvent): Promise<boolean> {
      if (interruption && event.name === FACETIME_GROUP_MODE_TOOL_NAME) {
        await interruption.handleGroupModeTool(event);
        return true;
      }
      if (people && event.name === FACETIME_PARTICIPANTS_TOOL_NAME) {
        await people.handleTool(event);
        return true;
      }
      return false;
    },
  };
}
