import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import type { PluginRuntime, RuntimeLogger } from "openclaw/plugin-sdk/plugin-runtime";
import {
  createTalkSessionController,
  recordTalkObservabilityEvent,
  type TalkEventInput,
} from "openclaw/plugin-sdk/realtime-voice";
import { raceWithTimeout } from "openclaw/plugin-sdk/time-runtime";
import { startFaceTimeAudioPump } from "./audio-pump.js";
import type { FaceTimeAvatarSink } from "./avatar-feed.js";
import { labelFaceTimeCallerTurn, type FaceTimeParticipantTracker } from "./call-participants.js";
import { createFaceTimeCallTrace, toBoth } from "./call-trace.js";
import { createCallerNoiseGate } from "./caller-noise-gate.js";
import type { FaceTimeCanvasCall, FaceTimeCanvasHub } from "./canvas-hub.js";
import { createFaceTimeChainedAgent } from "./chained-agent.js";
import { createFaceTimeEndpointer, type FaceTimeUtterance } from "./chained-endpointing.js";
import { createFaceTimeSpeaker, type FaceTimeReplyOutcome } from "./chained-speaker.js";
import { createFaceTimeTranscriptionStreamSupervisor } from "./chained-stream.js";
import { createFaceTimeTranscriber, type FaceTimeTranscriber } from "./chained-stt.js";
import {
  createFaceTimeSpeechSynthesizer,
  splitIntoSpokenSentences,
  toSpeakableText,
  type FaceTimeSpeechSynthesizer,
} from "./chained-tts.js";
import { FACETIME_LOCAL_STT_PROVIDER, type FaceTimeConfig } from "./config.js";
import { resolveFaceTimeCallRecordsDir } from "./plugin-paths.js";
import {
  INPUT_AUDIO_STATUS_INTERVAL_MS,
  MAX_TRANSCRIPT_ENTRY_CHARS,
} from "./talk-driver-config.js";

const STAGES_READY_TIMEOUT_MS = 15_000;
const GREETING_MEDIA_SETTLE_MS = 100;
// Said when the agent's turn fails, so a broken turn is not silence.
const AGENT_FAILED_REPLY = "Sorry, I couldn't get an answer just now.";
// Said when a turn could not be transcribed, so the caller knows to say it again.
const NOT_HEARD_REPLY = "Sorry, I didn't catch that.";
// A provider's transcript of what the caller added is waited for this long past its due time.
const STREAM_TRANSCRIPT_WAIT_MS = 1_500;
// However long the caller carries on, what has been heard is answered after this.
const MAX_RESUME_HOLD_MS = 20_000;
const SETTLE_POLL_MS = 40;

/**
 * The chained voice mode of a FaceTime call: speech to text, then a turn of the agent's own
 * session, then text to speech. It stands where the realtime talk driver stands and has the
 * same shape, so the call runtime starts, activates and closes either one the same way.
 *
 * A caller's turn becomes text (a provider's stream, or this Mac's endpointer and a local
 * transcriber), the text is run as an ordinary turn of the agent, and the reply is spoken a
 * sentence at a time while the agent is still writing. Turns are answered in order; what the
 * caller says while one is being answered waits and is sent together as the next. Caller
 * speech over a reply stops that reply.
 */
export async function startFaceTimeChainedDriver(params: {
  config: FaceTimeConfig;
  fullConfig: OpenClawConfig;
  runtime: PluginRuntime;
  logger: RuntimeLogger;
  callUUID: string;
  senderId: string;
  /** Who is on the call, when the native helper reports it. Names the speaker of each turn. */
  participants?: FaceTimeParticipantTracker;
  captureBinary: string;
  /** Present when vision is enabled. This mode has no model to show the video to. */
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
  const voice = params.config.voice;
  if (params.videoCaptureBinary) {
    params.logger.warn(
      "[facetime] vision is enabled, but the chained voice mode sends the agent text only; continuing without it",
    );
  }
  const localStt = voice.stt.provider === FACETIME_LOCAL_STT_PROVIDER;
  const agent = createFaceTimeChainedAgent(params);
  const talk = createTalkSessionController(
    {
      sessionId: `facetime:${params.callUUID}`,
      mode: "stt-tts",
      transport: "gateway-relay",
      brain: "agent-consult",
      provider: voice.stt.provider,
      maxRecentEvents: 40,
      turnIdPrefix: `facetime:${params.callUUID}:turn`,
    },
    { onEvent: recordTalkObservabilityEvent },
  );
  const trace = createFaceTimeCallTrace({
    callUUID: params.callUUID,
    logger: params.logger,
    recordsDir: params.config.callRecords.enabled ? resolveFaceTimeCallRecordsDir() : undefined,
    media: params.config.callRecords.media,
  });
  let canvasCall: FaceTimeCanvasCall | undefined;
  const remember = (input: TalkEventInput) => {
    canvasCall?.recordTool(input);
    return talk.emit(trace.talkEvent(input));
  };
  const ensureTurn = () => talk.ensureTurn({ payload: { callUUID: params.callUUID } }).turnId;

  let stopped = false;
  let mediaSuspended = false;
  let activated = false;
  let stagesReady = false;
  let lastInputAudioStatusAt = 0;
  let failurePromise: Promise<boolean> | undefined;
  let audioReadyPromise: Promise<void> | undefined;
  let suspendMediaPromise: Promise<void> | undefined;
  let closePromise: Promise<void> | undefined;
  let mediaSuspensionError: Error | undefined;
  const mediaSuspendedDeferred = createDeferred<never>();
  const mediaSuspendedPromise = mediaSuspendedDeferred.promise;
  void mediaSuspendedPromise.catch(() => {});
  let startupSettled = false;
  let startupFailure: Error | undefined;
  const startupFailureDeferred = createDeferred<never>();
  const startupFailurePromise = startupFailureDeferred.promise;
  void startupFailurePromise.catch(() => {});
  const signalStartupFailure = (error: Error) => {
    if (!startupSettled && !startupFailure) {
      startupFailure = error;
      startupFailureDeferred.reject(error);
    }
  };
  const live = () => !stopped && !mediaSuspended;

  let transcriber: FaceTimeTranscriber | undefined;
  let stream: ReturnType<typeof createFaceTimeTranscriptionStreamSupervisor> | undefined;
  let synthesizer: FaceTimeSpeechSynthesizer | undefined;
  let greetingTimer: NodeJS.Timeout | undefined;
  const turnAbort = new AbortController();
  // Caller turns that arrived while a turn was being answered, and when their speech ended.
  const waiting: Array<{ text: string; endedAt: number; sttMs: number }> = [];
  let answering = false;
  let replyHeardMs = () => 0;
  // When the caller's current turn stopped, for a provider that reports no such moment.
  let lastSpeechEndedAt = 0;
  let transcriptions: Promise<void> = Promise.resolve();
  let transcribing = 0;
  // The provider's stream stayed down, and turns are transcribed on this Mac for the rest of the call.
  let streamFailed = false;

  const reportFailure = (error: Error): Promise<boolean> => {
    failurePromise ??= Promise.resolve(params.onFailure?.(error)).then(
      (safeToClose) => safeToClose !== false,
    );
    return failurePromise;
  };

  const suspendMedia = async (reason = "suspended") => {
    if (suspendMediaPromise) {
      return await suspendMediaPromise;
    }
    mediaSuspended = true;
    activated = false;
    stagesReady = false;
    trace.stop(`call media stopped: ${reason}`);
    clearTimeout(greetingTimer);
    mediaSuspensionError ??= new Error(`FaceTime model media suspended: ${reason}`);
    mediaSuspendedDeferred.reject(mediaSuspensionError);
    turnAbort.abort(new Error(`FaceTime call media stopped: ${reason}`));
    waiting.length = 0;
    endpointer.reset();
    canvasCall?.close();
    canvasCall = undefined;
    params.avatar?.setCallActive(false);
    suspendMediaPromise = (async () => {
      try {
        stream?.close();
      } catch (error) {
        params.logger.debug?.(
          `[facetime] transcription stream close ignored: ${formatErrorMessage(error)}`,
        );
      }
      speaker.stop();
      try {
        await pump?.suspendMedia();
      } catch (error) {
        // The logical media gates above are already terminal. Native cleanup
        // failure must not prevent carrier safety reporting or final teardown.
        params.logger.warn?.(
          `[facetime] native media suspension failed: ${formatErrorMessage(error)}`,
        );
      }
      talk.finishOutputAudio({ payload: { reason } });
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

  /** Speaks one reply and reports how it ended. `text` pieces arrive through the returned `say`. */
  const speakReply = (onFirstAudio?: () => void) => {
    const turnId = ensureTurn();
    const startFrame = pump.playedAudioFrames();
    replyHeardMs = () => Math.max(0, (pump.playedAudioFrames() - startFrame) / 24);
    const reply = speaker.begin({
      onFirstAudio() {
        talk.startOutputAudio({ turnId, payload: { callUUID: params.callUUID } });
        onFirstAudio?.();
      },
    });
    return {
      say(text: string) {
        for (const sentence of splitIntoSpokenSentences(toSpeakableText(text))) {
          reply.say(sentence);
        }
      },
      async end(): Promise<FaceTimeReplyOutcome> {
        const outcome = await reply.end();
        if (outcome === "played") {
          trace.speechEnded("agent finished speaking");
        }
        if (live()) {
          talk.finishOutputAudio({ payload: { reason: outcome } });
        }
        return outcome;
      },
    };
  };

  const answer = async (turn: { text: string; endedAt: number; sttMs: number }) => {
    const turnId = ensureTurn();
    const sentAt = Date.now();
    let firstTextAt: number | undefined;
    let firstAudioAt: number | undefined;
    const reply = speakReply(() => {
      firstAudioAt = Date.now();
    });
    let replyText = "";
    let hangup = false;
    let failed: string | undefined;
    try {
      const result = await agent.run({
        text: turn.text,
        signal: turnAbort.signal,
        onText(text) {
          if (!live()) {
            return;
          }
          firstTextAt ??= Date.now();
          remember({ type: "output.text.delta", turnId, payload: { text } });
          reply.say(text);
        },
      });
      replyText = result.text;
      hangup = result.hangup;
      if (result.error) {
        failed = result.error;
      } else if (result.aborted && !replyText) {
        failed = "the agent's turn was aborted";
      }
    } catch (error) {
      failed = formatErrorMessage(error);
    }
    if (!live()) {
      return;
    }
    const agentDoneAt = Date.now();
    if (replyText) {
      remember({ type: "output.text.done", turnId, payload: { text: replyText }, final: true });
      trace.said("assistant", replyText.slice(0, MAX_TRANSCRIPT_ENTRY_CHARS));
    }
    if (failed !== undefined) {
      params.logger.warn(`[facetime] agent turn failed: ${failed}`);
      remember({ type: "session.error", payload: { message: failed }, final: true });
      trace.event(`agent turn failed after ${agentDoneAt - sentAt}ms`);
      reply.say(AGENT_FAILED_REPLY);
    }
    const outcome = await reply.end();
    if (!live()) {
      return;
    }
    const since = (at: number | undefined, from: number) =>
      at === undefined ? "none" : `${at - from}ms`;
    // One line per turn with every stage, so a slow call shows where the time went.
    trace.event(
      [
        "turn timing:",
        `stt=${turn.sttMs}ms`,
        `agent_first_text=${since(firstTextAt, sentAt)}`,
        `agent_total=${agentDoneAt - sentAt}ms`,
        `tts_first_audio=${firstTextAt === undefined ? "none" : since(firstAudioAt, firstTextAt)}`,
        `caller_stopped_to_first_audio=${since(firstAudioAt, turn.endedAt)}`,
        `reply=${replyText.length}chars`,
        `outcome=${failed === undefined ? outcome : "agent-failed"}`,
      ].join(" "),
    );
    talk.endTurn({ payload: { reason: failed === undefined ? outcome : "failed" } });
    if (hangup && outcome !== "cancelled") {
      trace.event("agent asked to end the call");
      try {
        await params.onHangupRequested();
      } catch (error) {
        params.logger.warn?.(
          `[facetime] agent-requested hangup remains pending: ${formatErrorMessage(error)}`,
        );
      }
    }
  };

  /**
   * Waits out the moment after a turn in which the caller may carry on. People pause mid
   * thought for longer than the silence that ends a turn, and half a thought sent alone gets
   * an answer to half a question. Whatever arrives meanwhile joins the same message.
   */
  const callerSettled = async () => {
    for (;;) {
      const last = waiting.at(-1);
      if (!live() || !last) {
        return;
      }
      const now = Date.now();
      const wait = voice.stt.silenceMs + voice.stt.resumeMs;
      // A provider reports a turn some time after the caller stops. Speech that ended after
      // the last transcript's turn has a transcript still on its way.
      const transcriptDueAt =
        stream?.active && lastSpeechEndedAt > last.endedAt
          ? lastSpeechEndedAt + wait + STREAM_TRANSCRIPT_WAIT_MS
          : 0;
      const readyAt = Math.max(last.endedAt + wait, transcriptDueAt);
      if (transcribing > 0 || endpointer.speaking) {
        if (now >= readyAt + MAX_RESUME_HOLD_MS) {
          return;
        }
      } else if (now >= readyAt && !endpointer.mayBeSpeaking) {
        return;
      }
      await new Promise<void>((resolve) => {
        setTimeout(resolve, SETTLE_POLL_MS).unref();
      });
    }
  };

  const drainWaiting = async () => {
    if (answering) {
      return;
    }
    answering = true;
    try {
      while (live() && waiting.length > 0) {
        await callerSettled();
        if (!live()) {
          return;
        }
        // Everything said while the last turn was answered is one message to the agent.
        const batch = waiting.splice(0);
        const last = batch.at(-1);
        await answer({
          text: batch.map((turn) => turn.text).join(" "),
          endedAt: last?.endedAt ?? Date.now(),
          sttMs: last?.sttMs ?? 0,
        });
      }
    } finally {
      answering = false;
    }
  };

  let callerSpeechStartedAt = 0;
  const heardTurn = (rawText: string, endedAt: number, sttMs: number) => {
    const heard = rawText.replace(/\s+/gu, " ").trim();
    if (!live() || !activated || !heard) {
      return;
    }
    // Without a start for this turn, look at its last few seconds.
    const startedAtMs =
      callerSpeechStartedAt > 0 && callerSpeechStartedAt < endedAt
        ? callerSpeechStartedAt
        : endedAt - 3_000;
    callerSpeechStartedAt = 0;
    const { text } = labelFaceTimeCallerTurn({
      participants: params.participants,
      text: heard,
      startedAtMs,
      endedAtMs: endedAt,
    });
    clearTimeout(greetingTimer);
    const turnId = ensureTurn();
    remember({ type: "transcript.done", turnId, payload: { role: "user", text }, final: true });
    remember({
      type: "input.audio.committed",
      turnId,
      payload: { callUUID: params.callUUID },
      final: true,
    });
    trace.said("user", text.slice(0, MAX_TRANSCRIPT_ENTRY_CHARS));
    waiting.push({ text, endedAt, sttMs });
    void drainWaiting();
  };

  const callerStartedSpeaking = (source: string) => {
    if (!live() || !activated) {
      return;
    }
    callerSpeechStartedAt ||= Date.now();
    params.avatar?.providerEvent("input_audio_buffer.speech_started");
    if (!voice.bargeIn) {
      return;
    }
    if (speaker.audible()) {
      // Before the audio is cleared, so the line says how much was heard and how much was lost.
      trace.speechEnded(`caller interrupted (${source})`);
      speaker.interrupt();
    }
  };

  /** A short line from the call itself, when no reply is being spoken or made. */
  const sayNotice = (text: string) => {
    if (live() && activated && !answering && waiting.length === 0) {
      const notice = speakReply();
      notice.say(text);
      void notice.end();
    }
  };

  const transcribeLocally = (utterance: FaceTimeUtterance, endedAt: number) => {
    const active = transcriber;
    if (!active) {
      return;
    }
    transcribing += 1;
    // In order, so two quick turns reach the agent the way they were said.
    transcriptions = transcriptions.then(async () => {
      if (!live()) {
        transcribing -= 1;
        return;
      }
      const startedAt = Date.now();
      try {
        const text = await active.transcribe(utterance.pcm, turnAbort.signal);
        const sttMs = Date.now() - startedAt;
        trace.event(
          `speech to text: ${Math.round(utterance.pcm.byteLength / 48)}ms of audio in ${sttMs}ms, ${text.length} chars`,
        );
        transcribing -= 1;
        heardTurn(text, endedAt, sttMs);
      } catch (error) {
        transcribing -= 1;
        if (live()) {
          params.logger.warn(`[facetime] speech to text failed: ${formatErrorMessage(error)}`);
          trace.event(`speech to text failed after ${Date.now() - startedAt}ms`);
          sayNotice(NOT_HEARD_REPLY);
        }
      }
    });
  };

  /** The provider's stream is gone for good: the rest of the call is transcribed on this Mac. */
  const transcribeHereInstead = async () => {
    if (streamFailed) {
      return;
    }
    streamFailed = true;
    params.logger.warn(
      "[facetime] transcription stream stayed down; transcribing the rest of the call here",
    );
    trace.event("transcription stream stayed down: transcribing here");
    try {
      transcriber = await createTranscriber();
    } catch (error) {
      params.logger.warn(
        `[facetime] no speech to text is left for this call: ${formatErrorMessage(error)}`,
      );
      sayNotice(NOT_HEARD_REPLY);
    }
  };
  const createTranscriber = async () =>
    await createFaceTimeTranscriber({
      config: params.config,
      fullConfig: params.fullConfig,
      runtime: params.runtime,
      agentId: agent.agentId,
      onFallback(error) {
        params.logger.warn(
          `[facetime] speech to text backend failed, using the host's transcription: ${formatErrorMessage(error)}`,
        );
        trace.event("speech to text fell back to the host's transcription");
      },
    });

  const endpointer = createFaceTimeEndpointer({
    silenceMs: voice.stt.silenceMs,
    minSpeechMs: voice.stt.minSpeechMs,
    maxUtteranceMs: voice.stt.maxUtteranceMs,
    speechThresholdDbfs: voice.stt.speechThresholdDbfs,
    // Kept even when a provider transcribes, so the call can carry on here if its stream dies.
    collect: true,
    onSpeechStart: () => {
      trace.event("caller started speaking");
      callerStartedSpeaking("heard here");
    },
    onSpeechEnd(utterance) {
      const endedAt = Date.now() - utterance.sinceSpeechMs;
      lastSpeechEndedAt = endedAt;
      trace.event(
        `caller stopped speaking: ${utterance.speechMs}ms of speech${utterance.reason === "max-length" ? ", cut at the length limit" : ""}`,
      );
      params.avatar?.providerEvent("input_audio_buffer.speech_stopped");
      if ((localStt || streamFailed) && live() && activated) {
        transcribeLocally(utterance, endedAt);
      }
    },
  });
  const speaker = createFaceTimeSpeaker({
    synthesize: async (text) => {
      if (!synthesizer) {
        throw new Error("text to speech is not ready");
      }
      return (await synthesizer.synthesize(text)).pcm;
    },
    output: {
      write(pcm) {
        if (live()) {
          trace.outputAudio(pcm);
          remember({
            type: "output.audio.delta",
            turnId: ensureTurn(),
            payload: { byteLength: pcm.byteLength },
          });
          pump.writeOutputAudio(pcm);
        }
      },
      queuedMs: () => pump.queuedAudioFrames() / 24,
      finish: () => pump.finishOutputAudio(),
      clear: () => pump.clearOutputAudio(),
      callerSpeaking: () => voice.bargeIn && endpointer.mayBeSpeaking,
    },
    onSynthesized: ({ chars, audioMs, tookMs }) =>
      trace.event(`text to speech: ${chars} chars to ${audioMs}ms of audio in ${tookMs}ms`),
    onError: (error) =>
      params.logger.warn(`[facetime] text to speech failed: ${formatErrorMessage(error)}`),
  });

  remember({ type: "session.started", payload: { callUUID: params.callUUID } });
  const callerVoice = createCallerNoiseGate();
  const pump = startFaceTimeAudioPump({
    captureBinary: params.captureBinary,
    logger: params.logger,
    onInputAudio(audio) {
      if (!live() || !activated) {
        return;
      }
      trace.inputAudio(audio);
      params.avatar?.hear(audio);
      const now = Date.now();
      if (now - lastInputAudioStatusAt >= INPUT_AUDIO_STATUS_INTERVAL_MS) {
        lastInputAudioStatusAt = now;
        remember({
          type: "input.audio.delta",
          turnId: ensureTurn(),
          payload: { byteLength: audio.byteLength },
        });
      }
      endpointer.push(audio);
      // A provider finds the turns itself and, like a realtime one, hears the voice only.
      stream?.sendAudio(callerVoice(audio));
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
    onPlaybackDrained: () => speaker.drained(),
    onOutputAudio: toBoth(params.avatar?.speak, trace.heardAudio),
    onOutputCleared: toBoth(params.avatar?.clear, trace.heardAudioCleared),
  });
  trace.start({
    heardMs: () => replyHeardMs(),
    queuedMs: () => pump.queuedAudioFrames() / 24,
    queuedSpeechMs: () => pump.queuedSpeechFrames() / 24,
  });

  const stagesConnect = (async () => {
    let removeAbortListener: (() => void) | undefined;
    const interrupted = new Promise<never>((_resolve, reject) => {
      const interrupt = () => reject(new Error("FaceTime talk startup aborted"));
      params.signal?.addEventListener("abort", interrupt, { once: true });
      removeAbortListener = () => params.signal?.removeEventListener("abort", interrupt);
      if (params.signal?.aborted) {
        interrupt();
      }
    });
    void interrupted.catch(() => {});
    const prepare = async () => {
      const [speech] = await Promise.all([
        createFaceTimeSpeechSynthesizer({
          runtime: params.runtime,
          fullConfig: params.fullConfig,
          override: voice.tts,
          logger: params.logger,
        }),
        (async () => {
          if (localStt) {
            transcriber = await createTranscriber();
            return;
          }
          stream = createFaceTimeTranscriptionStreamSupervisor({
            config: params.config,
            fullConfig: params.fullConfig,
            logger: params.logger,
            trace: trace.event,
            live,
            onSpeechStart: () => callerStartedSpeaking("provider"),
            onTranscript(text) {
              // A provider reports the transcript, not when the caller stopped. The endpointer
              // heard that moment unless the provider was quicker than its silence window.
              const now = Date.now();
              const endedAt = endpointer.hearing || !lastSpeechEndedAt ? now : lastSpeechEndedAt;
              heardTurn(text, endedAt, Math.max(0, now - endedAt));
            },
            onGone: transcribeHereInstead,
          });
          await stream.start();
        })(),
      ]);
      synthesizer = speech;
    };
    try {
      await raceWithTimeout(
        () => Promise.race([prepare(), startupFailurePromise, mediaSuspendedPromise, interrupted]),
        STAGES_READY_TIMEOUT_MS,
        () => {
          throw new Error("Speech to text and text to speech were not ready within 15 seconds");
        },
        { ref: false },
      );
      if (startupFailure) {
        throw startupFailure;
      }
      if (params.signal?.aborted || !live()) {
        throw new Error("FaceTime talk startup aborted");
      }
      startupSettled = true;
      stagesReady = true;
      trace.event(
        `chained voice ready: stt=${transcriber?.label ?? stream?.label ?? "none"} agent=${agent.sessionKey} history=${voice.agent.history}`,
      );
      remember({ type: "session.ready", payload: { callUUID: params.callUUID } });
    } catch (error) {
      const normalized = error instanceof Error ? error : new Error(String(error));
      params.logger.warn(`[facetime] chained voice failed to start: ${normalized.message}`);
      await suspendMedia(params.signal?.aborted || stopped ? "startup-aborted" : "connect-failed");
      // Lifecycle cancellation starts carrier shutdown; it does not confirm
      // closure. Retain process-tap suppression until its owner confirms safety.
      const safeToClose = stopped || (await reportFailure(normalized));
      if (safeToClose) {
        await close(params.signal?.aborted || stopped ? "startup-aborted" : "connect-failed");
      }
      throw normalized;
    } finally {
      removeAbortListener?.();
    }
  })();
  void stagesConnect.catch(() => {});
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
      audioReadyPromise ??= stagesConnect.then(async () => {
        await Promise.race([pump.routeReady(), mediaSuspendedPromise]);
        // A route-ready callback can race with safety suspension. Never let an
        // already-waiting runtime resume carrier transmission afterward.
        if (!live()) {
          throw mediaSuspensionError ?? new Error("FaceTime model media is unavailable");
        }
      });
      await audioReadyPromise;
    },
    processOutputSuppressed: pump.processOutputSuppressed,
    realtimeActive() {
      return stagesReady && live();
    },
    activate() {
      if (!live() || !stagesReady || activated) {
        return;
      }
      activated = true;
      trace.event("call audio active: the caller can hear the agent");
      params.avatar?.setCallActive(true);
      canvasCall = params.canvas?.startCall(params.participants);
      if (voice.greeting) {
        // The carrier can report active before its newly enabled media route is audible.
        greetingTimer = setTimeout(() => {
          if (live() && !answering) {
            const greeting = speakReply();
            greeting.say(voice.greeting);
            trace.said("assistant", voice.greeting);
            void greeting.end();
          }
        }, GREETING_MEDIA_SETTLE_MS).unref();
      }
    },
    suspendMedia,
    close,
  };
}
