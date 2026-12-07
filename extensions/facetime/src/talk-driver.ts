import { resolveAgentIdentity } from "openclaw/plugin-sdk/agent-runtime";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import type { PluginRuntime, RuntimeLogger } from "openclaw/plugin-sdk/plugin-runtime";
import { resolveRealtimeVoiceAgentContextInstructions } from "openclaw/plugin-sdk/realtime-bootstrap-context";
import {
  createRealtimeVoiceBridgeSession,
  createTalkSessionController,
  REALTIME_VOICE_AUDIO_FORMAT_PCM16_24KHZ,
  recordTalkObservabilityEvent,
  type RealtimeVoiceAudioChunkMetadata,
  type RealtimeVoiceBridgeSession,
  type RealtimeVoiceTranscriptEntry,
  type TalkEventInput,
} from "openclaw/plugin-sdk/realtime-voice";
import { raceWithTimeout } from "openclaw/plugin-sdk/time-runtime";
import { startFaceTimeAudioPump } from "./audio-pump.js";
import type { FaceTimeAvatarSink } from "./avatar-feed.js";
import type { FaceTimeParticipantTracker } from "./call-participants.js";
import { createFaceTimeCallTrace, toBoth } from "./call-trace.js";
import { createCallerNoiseGate } from "./caller-noise-gate.js";
import type { FaceTimeCanvasCall, FaceTimeCanvasHub } from "./canvas-hub.js";
import type { FaceTimeConfig } from "./config.js";
import { createFaceTimeInitialGreeting } from "./initial-greeting.js";
import { resolveFaceTimeCallRecordsDir } from "./plugin-paths.js";
import { createFaceTimeCharacterVoices } from "./talk-character.js";
import { createFaceTimeConsultController } from "./talk-consult-controller.js";
import {
  agentIdFromSessionKey,
  appendFaceTimeTranscript,
  buildRealtimeInstructions,
  faceTimeCallTools,
  FACETIME_LOOK_TOOL_NAME,
  FACETIME_VOICE_TOOL_NAME,
  INPUT_AUDIO_STATUS_INTERVAL_MS,
  REALTIME_READY_TIMEOUT_MS,
  resolveFaceTimeRealtimeProvider,
} from "./talk-driver-config.js";
import { createFaceTimeCallFloor } from "./talk-floor.js";
import { createFaceTimeResponsePlayback } from "./talk-response-playback.js";
import { createFaceTimeVision } from "./talk-vision.js";
import {
  createFaceTimeVoice,
  readFaceTimeVoiceCatalog,
  type FaceTimeSessionOpening,
} from "./talk-voice.js";

export async function startFaceTimeTalkDriver(params: {
  config: FaceTimeConfig;
  fullConfig: OpenClawConfig;
  runtime: PluginRuntime;
  logger: RuntimeLogger;
  callUUID: string;
  senderId: string;
  /** Who is on the call, when the native helper reports it. */
  participants?: FaceTimeParticipantTracker;
  captureBinary: string;
  /** Present only when vision is enabled and the native video helper is installed. */
  videoCaptureBinary?: string;
  avatar?: FaceTimeAvatarSink;
  canvas?: FaceTimeCanvasHub;
  signal?: AbortSignal;
  onHangupRequested: () => Promise<void>;
  onFailure?: (error: Error) => boolean | Promise<boolean>;
}) {
  if (params.signal?.aborted) {
    throw new Error("FaceTime talk startup aborted");
  }
  const consultAgentId = agentIdFromSessionKey(
    params.config.realtime.sessionKey,
    params.fullConfig,
  );
  const normalizedCallUUID = params.callUUID.trim().toLowerCase();
  const consultSessionKey = `agent:${consultAgentId}:facetime:${normalizedCallUUID}`;
  const requesterSessionKey = params.config.realtime.sessionKey.startsWith("agent:")
    ? params.config.realtime.sessionKey
    : `agent:${consultAgentId}:${params.config.realtime.sessionKey}`;
  const talk = createTalkSessionController(
    {
      sessionId: `facetime:${params.callUUID}`,
      mode: "realtime",
      transport: "gateway-relay",
      brain: "agent-consult",
      provider: params.config.realtime.provider,
      maxRecentEvents: 40,
      turnIdPrefix: `facetime:${params.callUUID}:turn`,
    },
    { onEvent: recordTalkObservabilityEvent },
  );
  const transcript: RealtimeVoiceTranscriptEntry[] = [];
  let stopped = false;
  let mediaSuspended = false;
  let bridge: RealtimeVoiceBridgeSession | undefined;
  let vision: ReturnType<typeof createFaceTimeVision> | undefined;
  let voiceSwitch: ReturnType<typeof createFaceTimeVoice> | undefined;
  const trace = createFaceTimeCallTrace({
    callUUID: params.callUUID,
    logger: params.logger,
    recordsDir: params.config.callRecords.enabled ? resolveFaceTimeCallRecordsDir() : undefined,
    media: params.config.callRecords.media,
  });
  let lastInputAudioStatusAt = 0;
  let modelMediaGeneration = 1;
  let failurePromise: Promise<boolean> | undefined;
  let activated = false;
  let providerReady = false;
  const providerReadyDeferred = createDeferred<void>();
  let audioReadyPromise: Promise<void> | undefined;
  let interruptProviderConnect: (() => void) | undefined;
  let mediaSuspensionError: Error | undefined;
  const mediaSuspendedDeferred = createDeferred<never>();
  const mediaSuspendedPromise = mediaSuspendedDeferred.promise;
  void mediaSuspendedPromise.catch(() => {});
  let suspendMediaPromise: Promise<void> | undefined;
  let closePromise: Promise<void> | undefined;
  let startupSettled = false;
  let startupFailure: Error | undefined;
  const startupFailureDeferred = createDeferred<never>();
  const startupFailurePromise = startupFailureDeferred.promise;
  // A provider or audio callback can fail while connect() is still pending.
  // Keep that failure observable until startup either rejects or returns a live driver.
  void startupFailurePromise.catch(() => {});

  const signalStartupFailure = (error: Error) => {
    if (startupSettled || startupFailure) {
      return;
    }
    startupFailure = error;
    startupFailureDeferred.reject(error);
  };

  const initialGreeting = createFaceTimeInitialGreeting((instructions) => {
    if (!stopped && !mediaSuspended && activated && providerReady) {
      bridge?.triggerGreeting(instructions);
    }
  });

  const reportFailure = (error: Error): Promise<boolean> => {
    failurePromise ??= Promise.resolve(params.onFailure?.(error)).then(
      (safeToClose) => safeToClose !== false,
    );
    return failurePromise;
  };

  let canvasCall: FaceTimeCanvasCall | undefined;

  const suspendMedia = async (reason = "suspended") => {
    if (suspendMediaPromise) {
      return await suspendMediaPromise;
    }
    // Set the terminal media state before touching the provider. Its close
    // callback must not report a second failure or restart any media path.
    mediaSuspended = true;
    activated = false;
    // Every way a call's media ends passes here, so the meter can never outlive the call.
    trace.stop(`call media stopped: ${reason}`);
    initialGreeting.cancel();
    providerReady = false;
    floor.stop();
    mediaSuspensionError ??= new Error(`FaceTime model media suspended: ${reason}`);
    mediaSuspendedDeferred.reject(mediaSuspensionError);
    interruptProviderConnect?.();
    consultController.abortForClose();
    canvasCall?.close();
    canvasCall = undefined;
    params.avatar?.setCallActive(false);
    // Capture stops reading frames now; its child exit joins after the audio path is safe.
    const visionStopped = vision?.stop();
    suspendMediaPromise = (async () => {
      try {
        await bridge?.close();
      } catch (error) {
        params.logger.debug?.(
          `[facetime] realtime bridge close ignored: ${formatErrorMessage(error)}`,
        );
      }
      try {
        await pump?.suspendMedia();
      } catch (error) {
        // The logical media gates above are already terminal. Native cleanup
        // failure must not prevent carrier safety reporting or final teardown.
        params.logger.warn?.(
          `[facetime] native media suspension failed: ${formatErrorMessage(error)}`,
        );
      }
      playback.resetSession();
      finishOutputAudio(reason);
      await visionStopped;
      // After the helper has closed its movie, so the manifest describes finished files.
      await trace.closeMedia();
    })();
    return await suspendMediaPromise;
  };

  const close = async (reason = "closed") => {
    if (closePromise) {
      return await closePromise;
    }
    closePromise = (async () => {
      trace.event(`call session closed: ${reason}`);
      const mediaStop = suspendMedia(reason);
      stopped = true;
      try {
        await mediaStop;
      } finally {
        try {
          await pump?.stop();
        } finally {
          remember({ type: "session.closed", payload: { reason }, final: true });
        }
      }
    })();
    return await closePromise;
  };

  const remember = (input: TalkEventInput) => {
    canvasCall?.recordTool(input);
    return talk.emit(trace.talkEvent(input));
  };
  const ensureTurn = () => talk.ensureTurn({ payload: { callUUID: params.callUUID } }).turnId;
  const finishOutputAudio = (reason: string) => talk.finishOutputAudio({ payload: { reason } });
  const endTurn = (reason: string) => talk.endTurn({ payload: { reason } }).ok;
  const queueReplies = params.config.realtime.interruption !== undefined;
  /** Puts the agent's speech into the call: the model's own audio, or a character's. */
  const hear = (audio: Buffer, metadata?: RealtimeVoiceAudioChunkMetadata) => {
    if (stopped || mediaSuspended) {
      return;
    }
    const turnId = ensureTurn();
    playback.startIfIdle();
    trace.outputAudio(audio);
    talk.startOutputAudio({ turnId, payload: { callUUID: params.callUUID } });
    remember({ type: "output.audio.delta", turnId, payload: { byteLength: audio.byteLength } });
    pump?.writeOutputAudio(audio, metadata);
  };
  // The call's response playback, which a character voice speaks through when one is on.
  const playback = createFaceTimeCharacterVoices({
    voices: params.config.realtime.characterVoices,
    runtime: params.runtime,
    fullConfig: params.fullConfig,
    logger: params.logger,
    write: hear,
    queuedMs: () => (pump?.queuedAudioFrames() ?? 0) / 24,
    queueReplies,
    trace: (detail) => trace.event(detail),
    playback: createFaceTimeResponsePlayback({
      getPump: () => pump,
      getBridge: () => bridge,
      speechEnded: (reason) => trace.speechEnded(reason),
      remember,
      finishOutputAudio,
      endTurn,
      queueReplies,
      trace: (detail) => trace.event(detail),
    }),
  });
  const floor = createFaceTimeCallFloor({
    interruption: params.config.realtime.interruption,
    agentName: resolveAgentIdentity(params.fullConfig, consultAgentId)?.name,
    participants: params.participants,
    logger: params.logger,
    getBridge: () => bridge,
    agentSpeaking: () => playback.active() || (pump?.queuedSpeechFrames() ?? 0) > 0,
    ensureTurn,
    remember,
    trace: (detail) => trace.event(detail),
    record: (detail) => trace.record(detail),
    onGroupModeRequest: (on) => canvasCall?.setGroupMode(on),
  });
  const resetProviderContinuity = () => {
    modelMediaGeneration += 1;
    consultController.abortForClose();
    floor.reset();
    trace.speechEnded("provider continuity reset");
    pump?.clearOutputAudio();
    playback.resetSession();
    finishOutputAudio("continuity-reset");
    endTurn("continuity-reset");
  };
  const consultController = createFaceTimeConsultController({
    config: params.config,
    fullConfig: params.fullConfig,
    runtime: params.runtime,
    logger: params.logger,
    consultAgentId,
    consultSessionKey,
    requesterSessionKey,
    normalizedCallUUID,
    senderId: params.senderId,
    transcript,
    getBridge: () => bridge,
    getGeneration: () => modelMediaGeneration,
    isUnavailable: () => stopped || mediaSuspended,
    ensureTurn,
    remember,
    suspendMedia,
    reportFailure,
    close,
    onHangupRequested: params.onHangupRequested,
    avatar: params.avatar,
    getCanvasCall: () => canvasCall,
  });

  remember({ type: "session.started", payload: { callUUID: params.callUUID } });
  const callerVoice = createCallerNoiseGate((open) =>
    trace.event(open ? "caller voice gate opened" : "caller voice gate closed"),
  );
  const pump = startFaceTimeAudioPump({
    captureBinary: params.captureBinary,
    logger: params.logger,
    onInputAudio(audio) {
      if (stopped || mediaSuspended || !activated) {
        return;
      }
      trace.inputAudio(audio);
      params.avatar?.hear(audio);
      const mediaTimestampMs = playback.advanceMedia(audio.byteLength / 2 / 24);
      if (!talk.outputAudioActive) {
        bridge?.setMediaTimestamp(Math.floor(mediaTimestampMs));
      }
      const now = Date.now();
      if (now - lastInputAudioStatusAt >= INPUT_AUDIO_STATUS_INTERVAL_MS) {
        lastInputAudioStatusAt = now;
        remember({
          type: "input.audio.delta",
          turnId: ensureTurn(),
          payload: { byteLength: audio.byteLength },
        });
      }
      // The recording and the meter keep the line as it was; the model hears the voice only.
      const voice = callerVoice(audio);
      if (voice.byteLength > 0) {
        bridge?.sendAudio(voice);
      }
    },
    onSuppressionLost(error) {
      void reportFailure(error);
    },
    async onError(error) {
      signalStartupFailure(error);
      remember({
        type: "session.error",
        payload: { message: formatErrorMessage(error) },
        final: true,
      });
      await suspendMedia("audio-error");
      const safeToClose = await reportFailure(error);
      if (safeToClose) {
        await close("audio-error");
      }
      return safeToClose;
    },
    onPlaybackDrained: playback.finishDrained,
    onOutputAudio: toBoth(params.avatar?.speak, trace.heardAudio),
    onOutputCleared: toBoth(params.avatar?.clear, trace.heardAudioCleared),
  });
  trace.start({
    heardMs: playback.playedMs,
    queuedMs: () => pump.queuedAudioFrames() / 24,
    queuedSpeechMs: () => pump.queuedSpeechFrames() / 24,
  });
  // After the trace has its record, so the people already on the call are written to it.
  floor.start();
  const providerConnect = (async () => {
    let removeAbortListener: (() => void) | undefined;
    const interrupted = new Promise<never>((_resolve, reject) => {
      const interrupt = () => reject(new Error("FaceTime talk startup aborted"));
      interruptProviderConnect = interrupt;
      params.signal?.addEventListener("abort", interrupt, { once: true });
      removeAbortListener = () => params.signal?.removeEventListener("abort", interrupt);
      if (params.signal?.aborted || stopped || mediaSuspended) {
        interrupt();
      }
    });
    const prepareAndConnect = async () => {
      const providerResolution = resolveFaceTimeRealtimeProvider({
        config: params.config,
        fullConfig: params.fullConfig,
        agentId: consultAgentId,
      });
      const agentContextResolution = resolveRealtimeVoiceAgentContextInstructions({
        config: params.fullConfig,
        agentId: consultAgentId,
        sessionKey: requesterSessionKey,
        warn: (message) => params.logger.warn?.(`[facetime] realtime agent context: ${message}`),
      });
      const [resolved, bootstrapContext] = await Promise.all([
        providerResolution,
        agentContextResolution,
      ]);
      if (params.signal?.aborted || stopped || mediaSuspended) {
        throw new Error("FaceTime talk startup aborted");
      }
      if (params.videoCaptureBinary) {
        if (resolved.capabilities?.supportsVideoFrames === true) {
          vision = createFaceTimeVision({
            captureBinary: params.videoCaptureBinary,
            logger: params.logger,
            getBridge: () => bridge,
            ensureTurn,
            remember,
            trace: trace.looked,
            onLook: params.avatar?.glance,
            // The movie comes from the helper that gives the agent sight, so it needs vision.
            record: trace.movie(),
          });
        } else {
          params.logger.warn(
            `[facetime] vision is enabled, but the ${resolved.provider.id} realtime model for this call cannot receive images; continuing without it`,
          );
        }
      }
      const catalog = readFaceTimeVoiceCatalog(resolved);
      const can = {
        vision: vision !== undefined,
        avatar: params.avatar !== undefined,
        // A model that cannot call tools, such as GPT-Live, could never use the voice tool.
        voice: catalog.voices.length > 0 && resolved.capabilities?.supportsToolCalls !== false,
        characterVoices: playback.characters.names,
        ...floor.tools(resolved.capabilities?.supportsToolCalls !== false),
        canvas: params.canvas !== undefined && resolved.capabilities?.supportsToolCalls !== false,
      };
      can.groupMode ||= can.canvas;
      // A voice change opens a second provider session and retires the first, so a session's
      // callbacks act only while it is the one the call speaks through. Until it is adopted, a
      // session reports to whoever opened it.
      const openSession = (
        provider: typeof resolved,
        opening: FaceTimeSessionOpening,
        handoverVoice?: string,
      ) => {
        // Unset while the provider creates the session: the call's first session is its own from
        // the first callback on, and a later one is not until it is adopted.
        const own: { session?: RealtimeVoiceBridgeSession } = {};
        const mine = () => bridge === own.session;
        const live = () => !stopped && !mediaSuspended && mine();
        own.session = createRealtimeVoiceBridgeSession({
          provider: provider.provider,
          capabilities: provider.capabilities,
          cfg: params.fullConfig,
          agentId: consultAgentId,
          providerConfig: provider.providerConfig,
          audioFormat: REALTIME_VOICE_AUDIO_FORMAT_PCM16_24KHZ,
          // Configured voice/personality instructions remain customizable, but the
          // authoritative-agent boundary must not disappear when they are replaced.
          instructions: buildRealtimeInstructions({
            instructions: params.config.realtime.instructions,
            bootstrapContext,
            toolPolicy: params.config.realtime.toolPolicy,
            ...can,
            handover: handoverVoice ? { voice: handoverVoice, history: transcript } : undefined,
          }),
          autoRespondToAudio: true,
          // The provider would stop the agent at the first caller sound; the call decides instead.
          ...(floor.ownsInterruption ? { interruptResponseOnInputAudio: false } : {}),
          triggerGreetingOnReady: false,
          initialGreetingInstructions: initialGreeting.instructions,
          markStrategy: "ack-immediately",
          tools: faceTimeCallTools(params.config.realtime.toolPolicy, can),
          audioSink: {
            isOpen: live,
            sendAudio(audio, metadata) {
              if (live() && !playback.dropping()) {
                hear(audio, metadata);
              }
            },
            getPlaybackState: () => pump.getPlaybackState(),
            clearAudio() {
              if (!live()) {
                return;
              }
              trace.speechEnded("model audio cleared");
              pump?.clearOutputAudio();
              playback.reset();
              finishOutputAudio("clear");
            },
          },
          onTranscript(role, text, final) {
            if (!live()) {
              return;
            }
            if (role === "assistant") {
              playback.said(text, final);
            }
            const turnId = ensureTurn();
            remember({
              type:
                role === "assistant"
                  ? final
                    ? "output.text.done"
                    : "output.text.delta"
                  : final
                    ? "transcript.done"
                    : "transcript.delta",
              turnId,
              payload: role === "assistant" ? { text } : { role, text },
              final,
            });
            if (role === "user" && final) {
              if (text.trim()) {
                initialGreeting.cancel();
              } else {
                initialGreeting.schedule();
              }
              remember({
                type: "input.audio.committed",
                turnId,
                payload: { callUUID: params.callUUID },
                final: true,
              });
            }
            if (final) {
              // On a group call the caller's words carry the speaker's name, for the call
              // record and for the agent that a consult asks.
              const said = role === "user" ? floor.nameSpeaker(text) : text;
              trace.said(role, said);
              appendFaceTimeTranscript(transcript, role, said);
              if (role === "user") {
                floor.callerSaid(text);
              }
            }
          },
          onEvent(event) {
            if (!live()) {
              return;
            }
            trace.providerEvent(event);
            params.avatar?.providerEvent(event.type);
            if (event.direction === "server") {
              floor.providerEvent(event.type);
            }
            if (!(event.direction === "client" && event.type === "input_audio_buffer.append")) {
              remember({
                type: "health.changed",
                payload: {
                  name: `${event.direction}:${event.type}`,
                  message: event.detail,
                },
              });
            }
            if (event.type === "response.created") {
              playback.start(event.responseId);
            } else if (event.type === "session.continuity.reset") {
              resetProviderContinuity();
            } else if (event.type === "response.done") {
              playback.finishUntyped(event.responseId);
            } else if (event.type === "error") {
              remember({
                type: "session.error",
                payload: { message: event.detail ?? "Realtime provider error" },
                final: true,
              });
            }
          },
          onResponseDone(outcome) {
            if (mine()) {
              playback.finish(outcome, true);
            }
          },
          async onToolCall(event) {
            if (!live()) {
              return;
            }
            if (vision && event.name === FACETIME_LOOK_TOOL_NAME) {
              await vision.handleLook(event);
            } else if (voiceSwitch && event.name === FACETIME_VOICE_TOOL_NAME) {
              await voiceSwitch.handleTool(event);
            } else if (!(await floor.handleTool(event))) {
              await consultController.handleToolCall(event);
            }
          },
          onReady() {
            trace.event("provider session ready");
            if (!stopped && !mediaSuspended) {
              remember({ type: "session.ready", payload: { callUUID: params.callUUID } });
              opening.ready();
            }
          },
          onError(error) {
            if (stopped || mediaSuspended || (mine() && floor.replyRefused(error))) {
              return;
            }
            if (mine()) {
              remember({
                type: "session.error",
                payload: { message: formatErrorMessage(error) },
                final: true,
              });
              params.logger.warn(`[facetime] realtime bridge failed: ${formatErrorMessage(error)}`);
            }
            opening.failed(error);
          },
          onClose(reason) {
            if (stopped || mediaSuspended) {
              return;
            }
            const error = new Error(`Realtime bridge closed unexpectedly: ${reason}`);
            if (!mine()) {
              // A session that lost the call, or never got it, ends without ending the call.
              opening.failed(error);
              return;
            }
            finishOutputAudio(reason);
            remember({ type: "session.closed", payload: { reason }, final: true });
            signalStartupFailure(error);
            void (async () => {
              await suspendMedia("provider-closed");
              const safeToClose = await reportFailure(error);
              if (safeToClose) {
                await close("provider-closed");
              }
            })();
          },
        });
        return own.session;
      };
      if (can.voice) {
        voiceSwitch = createFaceTimeVoice({
          ...catalog,
          characters: playback.characters,
          logger: params.logger,
          getBridge: () => bridge,
          ensureTurn,
          remember,
          trace: trace.event,
          callEnded: mediaSuspendedPromise,
          resolve: (name) =>
            resolveFaceTimeRealtimeProvider({
              config: params.config,
              fullConfig: params.fullConfig,
              agentId: consultAgentId,
              voice: name,
            }),
          open: openSession,
          adopt(session) {
            const retired = bridge;
            // What the retiring session was saying or waiting for ends with it.
            resetProviderContinuity();
            initialGreeting.cancel();
            bridge = session;
            return retired;
          },
        });
      }
      bridge = openSession(resolved, {
        ready: () => providerReadyDeferred.resolve(),
        failed(error) {
          if (!providerReady && !startupSettled) {
            signalStartupFailure(error);
          }
        },
      });
      if (vision && !bridge.bridge.sendImage) {
        // The model family can see, but this provider's Gateway bridge has no image input.
        // The look tool then answers that it cannot see; the caller hears that, not silence.
        params.logger.warn(
          `[facetime] vision is enabled, but the ${resolved.provider.id} realtime bridge cannot send images; looks will report no view`,
        );
      }
      await bridge.connect();
    };
    try {
      // Provider connect() may return before the server's setup-complete
      // event. onReady is the contract that the session can accept audio.
      await raceWithTimeout(
        () =>
          Promise.race([
            Promise.all([prepareAndConnect(), providerReadyDeferred.promise]),
            startupFailurePromise,
            interrupted,
          ]),
        REALTIME_READY_TIMEOUT_MS,
        () => {
          throw new Error("Realtime provider was not ready within 15 seconds");
        },
        { ref: false },
      );
      if (startupFailure) {
        throw startupFailure;
      }
      if (params.signal?.aborted || stopped || mediaSuspended) {
        throw new Error("FaceTime talk startup aborted");
      }
      startupSettled = true;
      providerReady = true;
    } catch (error) {
      const normalized = error instanceof Error ? error : new Error(String(error));
      await suspendMedia(params.signal?.aborted || stopped ? "startup-aborted" : "connect-failed");
      // Lifecycle cancellation starts carrier shutdown; it does not confirm
      // closure. Retain process-tap suppression until its owner confirms safety.
      const safeToClose = stopped || (await reportFailure(normalized));
      if (safeToClose) {
        await close(params.signal?.aborted || stopped ? "startup-aborted" : "connect-failed");
      }
      throw normalized;
    } finally {
      interruptProviderConnect = undefined;
      removeAbortListener?.();
    }
  })();
  void providerConnect.catch(() => {});
  try {
    await Promise.race([pump.suppressionReady(), startupFailurePromise]);
  } catch (error) {
    const normalized = error instanceof Error ? error : new Error(String(error));
    await suspendMedia("capture-start-failed");
    const safeToClose = startupFailure === normalized ? await reportFailure(normalized) : true;
    if (safeToClose) {
      await close("capture-start-failed");
    }
    throw error;
  }
  return {
    get recentTalkEvents() {
      return talk.recentEvents;
    },
    async readyForAudio() {
      audioReadyPromise ??= providerConnect.then(async () => {
        await Promise.race([pump?.routeReady(), mediaSuspendedPromise]);
        // A route-ready callback can race with safety suspension. Never let an
        // already-waiting runtime resume carrier transmission afterward.
        if (mediaSuspended || stopped) {
          throw mediaSuspensionError ?? new Error("FaceTime model media is unavailable");
        }
      });
      await audioReadyPromise;
    },
    processOutputSuppressed: pump.processOutputSuppressed,
    realtimeActive() {
      return providerReady && !mediaSuspended && !stopped;
    },
    activate() {
      if (stopped || mediaSuspended || !providerReady || activated) {
        return;
      }
      activated = true;
      trace.event("call audio active: the caller can hear the agent");
      params.avatar?.setCallActive(true);
      canvasCall = params.canvas?.startCall(params.participants, consultController.pushProgress);
      initialGreeting.schedule();
    },
    suspendMedia,
    close,
  };
}
