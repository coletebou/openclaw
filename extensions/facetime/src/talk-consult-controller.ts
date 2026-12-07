import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import type { PluginRuntime, RuntimeLogger } from "openclaw/plugin-sdk/plugin-runtime";
import {
  buildRealtimeVoiceAgentCancelProviderResult,
  buildRealtimeVoiceAgentConsultWorkingResponse,
  consultRealtimeVoiceAgent,
  REALTIME_VOICE_AGENT_CONSULT_TOOL_NAME,
  resolveRealtimeVoiceAgentConsultToolsAllow,
  type RealtimeVoiceBridgeSession,
  type RealtimeVoiceTranscriptEntry,
  type RealtimeVoiceToolCallEvent,
  type TalkEventInput,
} from "openclaw/plugin-sdk/realtime-voice";
import type { FaceTimeAvatarSink } from "./avatar-feed.js";
import type { FaceTimeCanvasCall } from "./canvas-hub.js";
import type { FaceTimeConfig } from "./config.js";
import {
  controlFaceTimeCanvas,
  FACETIME_CANVAS_TOOL_NAME,
  FACETIME_PROGRESS_TOOL_NAME,
} from "./talk-canvas.js";
import {
  AGENT_CONSULT_MESSAGE_PROVIDER,
  CONSULT_SYSTEM_PROMPT,
  FACETIME_AVATAR_TOOL_NAME,
  FACETIME_END_CALL_TOOL_NAME,
  FACETIME_GROUP_MODE_TOOL_NAME,
} from "./talk-driver-config.js";

type PendingAgentConsult = {
  callId: string;
  turnId: string;
  name: string;
  cancelRequested: boolean;
  terminalSubmitted: boolean;
  generation: number;
  abortController: AbortController;
  startedAt: number;
  progressTimer?: NodeJS.Timeout;
};

const PROGRESS_INTERVAL_MS = 20_000;

export function createFaceTimeConsultController(params: {
  config: FaceTimeConfig;
  fullConfig: OpenClawConfig;
  runtime: PluginRuntime;
  logger: RuntimeLogger;
  consultAgentId: string;
  consultSessionKey: string;
  requesterSessionKey: string;
  normalizedCallUUID: string;
  senderId: string;
  transcript: RealtimeVoiceTranscriptEntry[];
  getBridge: () => RealtimeVoiceBridgeSession | undefined;
  getGeneration: () => number;
  isUnavailable: () => boolean;
  canSpeakProgress: () => boolean;
  ensureTurn: () => string;
  remember: (input: TalkEventInput) => void;
  suspendMedia: (reason: string) => Promise<void>;
  reportFailure: (error: Error) => Promise<boolean>;
  close: (reason: string) => Promise<void>;
  onHangupRequested: () => Promise<void>;
  avatar?: FaceTimeAvatarSink;
  getCanvasCall?: () => FaceTimeCanvasCall | undefined;
}) {
  const pending = new Map<string, PendingAgentConsult>();
  let hangupRequested = false;

  const ownsConsult = (consult: PendingAgentConsult) =>
    pending.get(consult.callId) === consult &&
    consult.generation === params.getGeneration() &&
    !params.isUnavailable();
  const activeConsult = () =>
    [...pending.values()].find(
      (consult) => !consult.cancelRequested && !consult.terminalSubmitted && ownsConsult(consult),
    );
  const elapsedSec = (consult: PendingAgentConsult, now: number) =>
    Math.max(0, Math.floor((now - consult.startedAt) / 1000));

  const submitProgress = async (consult: PendingAgentConsult, result: unknown) => {
    const bridge = params.getBridge();
    if (bridge?.bridge.supportsToolResultContinuation) {
      try {
        await bridge.submitToolResult(consult.callId, result, { willContinue: true });
      } catch {
        params.logger.debug?.("[facetime] consult continuation could not be delivered");
      }
    }
  };
  let speech:
    | {
        canvas: FaceTimeCanvasCall;
        cue: string;
        audioWritten: boolean;
        transcriptMatched: boolean;
      }
    | undefined;
  const countProgressSpeech = () => {
    if (speech?.audioWritten && speech.transcriptMatched) {
      speech.canvas.recordProgressSent();
      speech = undefined;
    }
  };
  const startProgress = (consult: PendingAgentConsult, canvas: FaceTimeCanvasCall) => {
    let nextAt = consult.startedAt + PROGRESS_INTERVAL_MS;
    consult.progressTimer = setInterval(() => {
      const now = Date.now();
      if (
        now < nextAt ||
        activeConsult() !== consult ||
        canvas.isPrivate() ||
        !params.canSpeakProgress()
      ) {
        return;
      }
      const bridge = params.getBridge();
      if (!bridge?.bridge.sendUserMessage || !bridge.bridge.isConnected()) {
        return;
      }
      nextAt = now + PROGRESS_INTERVAL_MS;
      const activity = canvas.latestActivity(true);
      const tool =
        activity && (activity.source === "remote" || activity.tool !== consult.name)
          ? activity
          : undefined;
      const cue = tool
        ? `Still checking on the ${tool.source} tool`
        : "Still checking with the main agent";
      const elapsed = elapsedSec(consult, now);
      const line = `${cue}${tool ? ` ${tool.tool}` : ""}, ${elapsed} seconds.`;
      void submitProgress(consult, { status: "working", progress: line, elapsedSec: elapsed });
      speech = { canvas, cue: cue.toLowerCase(), audioWritten: false, transcriptMatched: false };
      try {
        // While a tool call is pending, OpenAI speaks this through a standalone
        // audio response. A continuation result alone only supplies model context.
        bridge.sendUserMessage(`Say this status aloud exactly once. Do not call tools. "${line}"`);
      } catch {
        speech = undefined;
        params.logger.debug?.("[facetime] spoken consult progress could not be requested");
      }
    }, 1_000).unref();
  };
  const failDelivery = async (
    event: { callId: string; name: string; turnId?: string },
    error: unknown,
    reason: string,
  ) => {
    const normalized = error instanceof Error ? error : new Error(String(error));
    params.remember({
      type: "tool.error",
      turnId: event.turnId,
      callId: event.callId,
      payload: { name: event.name, error: formatErrorMessage(normalized) },
      final: true,
    });
    try {
      await params.suspendMedia(reason);
      if (await params.reportFailure(normalized)) {
        await params.close(reason);
      }
    } catch (failure) {
      params.logger.warn?.(
        `[facetime] tool delivery recovery failed: ${formatErrorMessage(failure)}`,
      );
    }
  };

  const abortConsult = (consult: PendingAgentConsult, reason: string) => {
    clearInterval(consult.progressTimer);
    consult.abortController.abort(new Error(`FaceTime agent consult ${reason}`));
  };
  const abortForClose = () => {
    speech = undefined;
    for (const consult of pending.values()) {
      consult.cancelRequested = true;
      pending.delete(consult.callId);
      abortConsult(consult, "closed or reset");
    }
  };
  const cancelPending = () => {
    for (const consult of pending.values()) {
      if (consult.cancelRequested) {
        continue;
      }
      consult.cancelRequested = true;
      abortConsult(consult, "superseded");
      // A terminal write may already have reached the provider. Never submit a
      // second terminal result while its acknowledgement is pending.
      if (consult.terminalSubmitted) {
        continue;
      }
      consult.terminalSubmitted = true;
      const result = buildRealtimeVoiceAgentCancelProviderResult(
        "A new agent consult replaced this request before it completed.",
      );
      void (async () => {
        try {
          const bridge = params.getBridge();
          if (!bridge) {
            throw new Error("Realtime bridge unavailable during agent consult cancellation");
          }
          const options =
            bridge.bridge.supportsToolResultSuppression === false
              ? undefined
              : { suppressResponse: true };
          await bridge.submitToolResult(consult.callId, result, options);
          if (!ownsConsult(consult)) {
            return;
          }
          pending.delete(consult.callId);
          params.remember({
            type: "tool.result",
            turnId: consult.turnId,
            callId: consult.callId,
            payload: { name: consult.name, result },
            final: true,
          });
        } catch (error) {
          if (!ownsConsult(consult)) {
            return;
          }
          pending.delete(consult.callId);
          await failDelivery(consult, error, "consult-cancel-failed");
        }
      })();
    }
  };
  /** Answers a tool the call serves itself. A silent answer asks the model not to speak. */
  const answerDirectly = async (
    event: RealtimeVoiceToolCallEvent,
    result: unknown,
    silent: boolean,
  ) => {
    const bridge = params.getBridge();
    const callId = event.callId || event.itemId;
    const turnId = params.ensureTurn();
    params.remember({
      type: "tool.call",
      turnId,
      itemId: event.itemId,
      callId,
      payload: { name: event.name, args: event.args },
    });
    try {
      const options =
        !silent || bridge?.bridge.supportsToolResultSuppression === false
          ? undefined
          : { suppressResponse: true };
      await bridge?.submitToolResult(callId, result, options);
      params.remember({
        type: "tool.result",
        turnId,
        callId,
        payload: { name: event.name, result },
        final: true,
      });
    } catch (error) {
      const message = formatErrorMessage(error);
      params.logger.debug?.(`[facetime] ${event.name} result was not delivered: ${message}`);
      params.remember({
        type: "tool.error",
        turnId,
        callId,
        payload: { name: event.name, error: message },
        final: true,
      });
    }
  };
  const submitToolError = async (event: RealtimeVoiceToolCallEvent, error: string) => {
    const callId = event.callId || event.itemId;
    const generation = params.getGeneration();
    params.remember({
      type: "tool.error",
      callId,
      payload: { name: event.name, error },
      final: true,
    });
    try {
      const bridge = params.getBridge();
      if (!bridge) {
        throw new Error("Realtime bridge unavailable during tool error delivery");
      }
      await bridge.submitToolResult(callId, { error });
    } catch (failure) {
      if (generation === params.getGeneration() && !params.isUnavailable()) {
        await failDelivery({ callId, name: event.name }, failure, "tool-error-delivery-failed");
      }
    }
  };
  const handleToolCall = async (event: RealtimeVoiceToolCallEvent) => {
    if (params.isUnavailable()) {
      return;
    }
    const callId = event.callId || event.itemId;
    if (event.name === FACETIME_END_CALL_TOOL_NAME) {
      const shouldRequestHangup = !hangupRequested;
      hangupRequested = true;
      await answerDirectly(
        event,
        {
          status: "ending",
          message: "The current FaceTime call is ending. Do not speak another response.",
        },
        true,
      );
      if (shouldRequestHangup) {
        try {
          await params.onHangupRequested();
        } catch (error) {
          params.logger.warn?.(
            `[facetime] caller-requested hangup remains pending: ${formatErrorMessage(error)}`,
          );
        }
      }
      return;
    }
    if (event.name === FACETIME_AVATAR_TOOL_NAME && params.avatar) {
      const wanted = (event.args as { avatar?: unknown } | undefined)?.avatar;
      await answerDirectly(
        event,
        params.avatar.chooseAvatar(
          typeof wanted === "string" && wanted.trim() ? wanted : undefined,
        ),
        false,
      );
      return;
    }
    const canvas = params.getCanvasCall?.();
    if (canvas && event.name === FACETIME_PROGRESS_TOOL_NAME) {
      const consult = activeConsult();
      const activity = canvas.latestActivity();
      const phase =
        activity?.phase === "running"
          ? "Running"
          : activity?.phase === "ok"
            ? "Finished"
            : "Failed";
      const result = canvas.isPrivate()
        ? { status: "working" }
        : consult
          ? {
              status: "working",
              progress: activity ? `${phase} ${activity.tool}` : "Checking with the main agent",
              elapsedSec: elapsedSec(consult, Date.now()),
            }
          : { status: "idle" };
      await answerDirectly(event, result, false);
      return;
    }
    if (canvas && event.name === FACETIME_CANVAS_TOOL_NAME) {
      await answerDirectly(event, controlFaceTimeCanvas(canvas, event.args), false);
      return;
    }
    if (canvas && event.name === FACETIME_GROUP_MODE_TOOL_NAME) {
      const on = (event.args as { on?: unknown } | undefined)?.on;
      if (typeof on === "boolean") {
        canvas.setGroupMode(on);
      }
      await answerDirectly(
        event,
        typeof on === "boolean"
          ? { ok: true, groupMode: canvas.isGroup() }
          : { ok: false, error: "on must be true or false" },
        false,
      );
      return;
    }
    if (event.name !== REALTIME_VOICE_AGENT_CONSULT_TOOL_NAME) {
      await submitToolError(event, `Tool "${event.name}" not available`);
      return;
    }
    // Caller speech can be a clarification or a request for progress. Keep the
    // current task alive until the realtime model actually requests a new
    // agent consult, which is the unambiguous replacement boundary.
    cancelPending();
    const turnId = params.ensureTurn();
    const consult: PendingAgentConsult = {
      callId,
      turnId,
      name: event.name,
      cancelRequested: false,
      terminalSubmitted: false,
      generation: params.getGeneration(),
      abortController: new AbortController(),
      startedAt: Date.now(),
    };
    pending.set(callId, consult);
    params.remember({
      type: "tool.call",
      turnId,
      itemId: event.itemId,
      callId,
      payload: { name: event.name, args: event.args },
    });
    params.remember({
      type: "tool.progress",
      turnId,
      callId,
      payload: { name: event.name, status: "working" },
    });
    const bridge = params.getBridge();
    if (bridge?.bridge.supportsToolResultContinuation && !canvas?.isPrivate()) {
      try {
        await bridge.submitToolResult(
          callId,
          buildRealtimeVoiceAgentConsultWorkingResponse("caller"),
          {
            willContinue: true,
          },
        );
      } catch (error) {
        if (ownsConsult(consult) && !consult.cancelRequested) {
          pending.delete(callId);
          await failDelivery(consult, error, "consult-working-delivery-failed");
        }
        return;
      }
      if (!ownsConsult(consult) || consult.cancelRequested) {
        return;
      }
    }
    if (canvas) {
      startProgress(consult, canvas);
    }
    const deliverResult = async (result: unknown, backendError?: string) => {
      if (!ownsConsult(consult) || consult.cancelRequested) {
        return;
      }
      clearInterval(consult.progressTimer);
      consult.terminalSubmitted = true;
      try {
        const currentBridge = params.getBridge();
        if (!currentBridge) {
          throw new Error("Realtime bridge unavailable during agent consult delivery");
        }
        await currentBridge.submitToolResult(callId, result);
      } catch (error) {
        if (ownsConsult(consult)) {
          pending.delete(callId);
          await failDelivery(consult, error, "consult-result-delivery-failed");
        }
        return;
      }
      if (!ownsConsult(consult)) {
        return;
      }
      pending.delete(callId);
      params.remember({
        type: backendError === undefined ? "tool.result" : "tool.error",
        turnId,
        callId,
        payload:
          backendError === undefined
            ? { name: event.name, result }
            : { name: event.name, error: backendError },
        final: true,
      });
    };
    void consultRealtimeVoiceAgent({
      cfg: params.fullConfig,
      agentRuntime: params.runtime.agent,
      logger: params.logger,
      agentId: params.consultAgentId,
      sessionKey: params.consultSessionKey,
      spawnedBy: params.requesterSessionKey,
      senderId: params.senderId,
      senderIsOwner: true,
      contextMode: "fork",
      messageProvider: AGENT_CONSULT_MESSAGE_PROVIDER,
      lane: `facetime:${params.normalizedCallUUID}`,
      runIdPrefix: `facetime:${params.normalizedCallUUID}`,
      args: event.args,
      transcript: params.transcript,
      surface: "a private FaceTime call",
      userLabel: "Caller",
      assistantLabel: "Assistant",
      questionSourceLabel: "caller",
      toolsAllow: resolveRealtimeVoiceAgentConsultToolsAllow(params.config.realtime.toolPolicy),
      extraSystemPrompt: CONSULT_SYSTEM_PROMPT,
      thinkLevel: "off",
      abortSignal: consult.abortController.signal,
    }).then(
      (result) => deliverResult(result),
      async (error: unknown) => {
        if (!ownsConsult(consult) || consult.cancelRequested) {
          return;
        }
        const message = formatErrorMessage(error);
        params.logger.warn?.(`[facetime] agent consult failed: ${message}`);
        await deliverResult({ error: message }, message);
      },
    );
  };
  return {
    abortForClose,
    handleToolCall,
    progressResponseStarted() {
      if (speech) {
        speech.audioWritten = false;
        speech.transcriptMatched = false;
      }
    },
    progressAudio(this: void) {
      if (speech) {
        speech.audioWritten = true;
        countProgressSpeech();
      }
    },
    progressTranscript(text: string) {
      if (speech) {
        const words = text.toLowerCase().replace(/\s+/gu, " ").trim();
        speech.transcriptMatched = words.startsWith(speech.cue) && /\bseconds\b/u.test(words);
        countProgressSpeech();
      }
    },
  };
}
