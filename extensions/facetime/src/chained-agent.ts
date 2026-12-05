import { randomUUID } from "node:crypto";
import { resolveDefaultModelForAgent } from "openclaw/plugin-sdk/agent-runtime";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import type { PluginRuntime } from "openclaw/plugin-sdk/plugin-runtime";
import { resolveRealtimeVoiceAgentConsultToolsAllow } from "openclaw/plugin-sdk/realtime-voice";
import { FACETIME_GROUP_TURN_NOTE } from "./call-participants.js";
import type { FaceTimeConfig } from "./config.js";
import { AGENT_CONSULT_MESSAGE_PROVIDER, agentIdFromSessionKey } from "./talk-driver-config.js";

/** The agent ends its reply with this to hang up once the reply has been heard. */
export const FACETIME_HANGUP_MARKER = "[[facetime:hangup]]";
// Replies an agent gives when it has nothing to say. They are never spoken.
const SILENT_REPLIES = new Set(["NO_REPLY", "HEARTBEAT_OK"]);

const CHAINED_SYSTEM_PROMPT = [
  "You are on a live, private one-to-one FaceTime audio call with your authenticated owner, the user described by your workspace context. Do not ask them to confirm who they are.",
  "Their words reach you as speech-to-text, so read past small transcription slips. Your reply is converted to speech and played to them.",
  FACETIME_GROUP_TURN_NOTE,
  "Write the way you would speak: short plain sentences, no markdown, lists, emoji, code or links read out. Say numbers and times the way a person would. Lead with the answer.",
  "Use your normal tools, memory and workspace when the request needs them. Do not call a text-to-speech tool or attach audio: the call speaks your text.",
  `When the caller clearly asks to hang up or end the call, say a short goodbye and end your reply with ${FACETIME_HANGUP_MARKER}.`,
].join(" ");

// A turn may use tools for minutes, but a caller is waiting in silence. Longer turns are a setting.
const DEFAULT_TURN_TIMEOUT_MS = 300_000;
const TURN_WATCHDOG_SLACK_MS = 5_000;

type ReplyPayload = { text?: unknown; isError?: boolean; isReasoning?: boolean };

function visibleText(payload: ReplyPayload): string {
  if (payload.isError || payload.isReasoning || typeof payload.text !== "string") {
    return "";
  }
  const text = payload.text.trim();
  return SILENT_REPLIES.has(text) ? "" : text;
}

/** Text compared without regard to spacing, to tell what part of a reply was already spoken. */
const squash = (text: string) => text.replace(/\s+/gu, "");

/**
 * Feeds reply text through as it arrives, holding back the hangup marker. The marker can come
 * split over two pieces, so text that may be its beginning waits for the next piece.
 */
export function createHangupMarkerFilter(emit: (text: string) => void) {
  let held = "";
  let hangup = false;
  const release = (final: boolean) => {
    for (;;) {
      const at = held.indexOf(FACETIME_HANGUP_MARKER);
      if (at < 0) {
        break;
      }
      hangup = true;
      held = held.slice(0, at) + held.slice(at + FACETIME_HANGUP_MARKER.length);
    }
    let keep = 0;
    if (!final) {
      for (
        let size = Math.min(held.length, FACETIME_HANGUP_MARKER.length - 1);
        size > 0;
        size -= 1
      ) {
        if (FACETIME_HANGUP_MARKER.startsWith(held.slice(-size))) {
          keep = size;
          break;
        }
      }
    }
    const out = held.slice(0, held.length - keep);
    held = held.slice(held.length - keep);
    if (out.trim()) {
      emit(out);
    }
  };
  return {
    push(text: string) {
      held += text;
      release(false);
    },
    /** Releases what was held back and reports whether the reply asked to hang up. */
    finish() {
      release(true);
      return hangup;
    },
  };
}

export type FaceTimeAgentTurn = {
  /** The whole reply as text, without the hangup marker. Empty when the agent said nothing. */
  text: string;
  hangup: boolean;
  aborted: boolean;
  /** The turn failed after part of the reply had been written. */
  error?: string;
};

/**
 * Runs the caller's turns as ordinary turns of the configured agent, for the chained voice
 * mode. The agent answers with its own model, tools and memory; nothing here consults it on
 * behalf of another model.
 *
 * With `voice.agent.history` "call" the turns share one session for the call, so the agent
 * remembers the conversation. With "none" each turn is sent alone and nothing is stored on
 * this Gateway: that is for an agent whose model is itself a remembering session, such as a
 * bridge to an agent on another Gateway, where a stored history would be sent again and again.
 */
export function createFaceTimeChainedAgent(params: {
  config: FaceTimeConfig;
  fullConfig: OpenClawConfig;
  runtime: PluginRuntime;
  callUUID: string;
  senderId: string;
}) {
  const cfg = params.fullConfig;
  const agentRuntime = params.runtime.agent;
  const voiceAgent = params.config.voice.agent;
  const agentId = agentIdFromSessionKey(
    voiceAgent.sessionKey ?? params.config.realtime.sessionKey,
    cfg,
  );
  const call = params.callUUID.trim().toLowerCase();
  // An explicit session is used as it is; otherwise the call gets its own, as consults do.
  const sessionKey = voiceAgent.sessionKey
    ? voiceAgent.sessionKey.startsWith("agent:")
      ? voiceAgent.sessionKey
      : `agent:${agentId}:${voiceAgent.sessionKey}`
    : `agent:${agentId}:facetime:${call}`;
  const extraSystemPrompt = [CHAINED_SYSTEM_PROMPT, voiceAgent.instructions]
    .filter(Boolean)
    .join("\n\n");
  let turns = 0;

  const run = async (turn: {
    text: string;
    signal?: AbortSignal;
    /** Reply text as the agent produces it, in order, ready to be spoken. */
    onText: (text: string) => void;
  }): Promise<FaceTimeAgentTurn> => {
    const storePath = agentRuntime.session.resolveStorePath(cfg.session?.store, { agentId });
    const timeoutMs =
      voiceAgent.timeoutMs ??
      Math.min(agentRuntime.resolveAgentTimeoutMs({ cfg }), DEFAULT_TURN_TIMEOUT_MS);
    // The run has its own timeout. This one also covers a turn that never starts running.
    const watchdog = AbortSignal.timeout(timeoutMs + TURN_WATCHDOG_SLACK_MS);
    const signal = turn.signal ? AbortSignal.any([turn.signal, watchdog]) : watchdog;
    const runTurn = async (abortSignal: AbortSignal): Promise<FaceTimeAgentTurn> => {
      const agentDir = agentRuntime.resolveAgentDir(cfg, agentId);
      const workspaceDir = agentRuntime.resolveAgentWorkspaceDir(cfg, agentId);
      await agentRuntime.ensureAgentWorkspace({ dir: workspaceDir });
      const now = Date.now();
      let sessionEntry = await agentRuntime.session.getSessionEntryAsync({
        storePath,
        sessionKey,
      });
      if (!sessionEntry?.sessionId) {
        sessionEntry =
          (await agentRuntime.session.prepareSessionEntryPatch({
            storePath,
            sessionKey,
            replaceEntry: true,
            fallbackEntry: sessionEntry ?? { sessionId: randomUUID(), updatedAt: now },
            prepare: (entry) =>
              entry.sessionId
                ? { ...entry }
                : { ...entry, sessionId: randomUUID(), updatedAt: now },
          })) ?? undefined;
      }
      if (!sessionEntry?.sessionId) {
        throw new Error(`FaceTime agent session "${sessionKey}" could not be initialized`);
      }
      const sessionId = sessionEntry.sessionId;
      // Newer hosts answer with nothing for an agent that has no model of its own.
      const configured: { provider: string; model: string } | undefined =
        resolveDefaultModelForAgent({ cfg, agentId });
      const provider = configured?.provider ?? agentRuntime.defaults.provider;
      const model = configured?.model ?? agentRuntime.defaults.model;
      const spoken: string[] = [];
      const filter = createHangupMarkerFilter((text) => {
        spoken.push(text);
        turn.onText(text);
      });
      turns += 1;
      const result = await agentRuntime.runEmbeddedAgent({
        sessionId,
        sessionKey,
        sessionTarget: { agentId, sessionId, sessionKey, storePath },
        sessionPersistence: voiceAgent.history === "none" ? "detached" : "durable",
        sandboxSessionKey: sessionKey,
        agentId,
        messageProvider: AGENT_CONSULT_MESSAGE_PROVIDER,
        workspaceDir,
        agentDir,
        config: cfg,
        prompt: turn.text,
        transcriptPrompt: turn.text,
        inputProvenance: { kind: "external_user", sourceChannel: AGENT_CONSULT_MESSAGE_PROVIDER },
        provider,
        model,
        thinkLevel: agentRuntime.resolveThinkingDefault({ cfg, provider, model }),
        verboseLevel: "off",
        timeoutMs,
        runId: `facetime:${call}:${turns}:${randomUUID()}`,
        lane: `facetime:${call}`,
        extraSystemPrompt,
        senderId: params.senderId,
        senderIsOwner: true,
        toolsAllow: resolveRealtimeVoiceAgentConsultToolsAllow(params.config.realtime.toolPolicy),
        abortSignal,
        // Text is handed over as each stretch of it ends, so speech starts before the turn does.
        blockReplyBreak: "text_end",
        blockReplyChunking: { minChars: 24, maxChars: 320, breakPreference: "sentence" },
        onBlockReply: (payload: ReplyPayload) => {
          const text = visibleText(payload);
          if (text) {
            filter.push(text);
          }
        },
      });
      const payloads: ReplyPayload[] = result.payloads ?? [];
      const final = payloads.map(visibleText).filter(Boolean).join(" ");
      // A failed model call comes back as an error payload, not as a rejection.
      const failure = payloads.find((payload) => payload.isError);
      const error = failure
        ? typeof failure.text === "string" && failure.text.trim()
          ? failure.text.trim().slice(0, 300)
          : "the agent's turn ended with an error"
        : undefined;
      if (error && !final && spoken.length === 0) {
        throw new Error(error);
      }
      // The final reply repeats what the blocks delivered. Speak only what they did not.
      const alreadySpoken = squash(spoken.join(""));
      if (!alreadySpoken) {
        filter.push(final);
      } else if (squash(final).startsWith(alreadySpoken)) {
        let consumed = 0;
        let at = 0;
        while (at < final.length && consumed < alreadySpoken.length) {
          consumed += /\s/u.test(final[at] ?? "") ? 0 : 1;
          at += 1;
        }
        filter.push(final.slice(at).trimStart());
      }
      const hangup = filter.finish();
      return {
        text: spoken.join(" ").replace(/\s+/gu, " ").trim(),
        hangup,
        aborted: result.meta?.aborted === true,
        ...(error ? { error } : {}),
      };
    };
    // A turn that stores nothing takes no hold on the session. The host runs such a turn
    // outside the session's queue, where it would wait for a hold taken here to be released.
    const work =
      voiceAgent.history === "none"
        ? runTurn(signal)
        : agentRuntime.session.runWithWorkAdmission({ storePath, sessionKey, signal }, runTurn);
    void work.catch(() => {});
    let onAbort: (() => void) | undefined;
    const aborted = new Promise<never>((_resolve, reject) => {
      onAbort = () =>
        reject(
          watchdog.aborted
            ? new Error(`the agent did not answer within ${Math.round(timeoutMs / 1000)} seconds`)
            : (signal.reason ?? new Error("the agent's turn was aborted")),
        );
      if (signal.aborted) {
        onAbort();
      } else {
        signal.addEventListener("abort", onAbort, { once: true });
      }
    });
    try {
      return await Promise.race([work, aborted]);
    } finally {
      if (onAbort) {
        signal.removeEventListener("abort", onAbort);
      }
    }
  };

  return { agentId, sessionKey, run };
}
