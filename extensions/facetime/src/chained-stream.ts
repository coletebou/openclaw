import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import type { RuntimeLogger } from "openclaw/plugin-sdk/plugin-runtime";
import {
  openFaceTimeTranscriptionStream,
  type FaceTimeTranscriptionStream,
} from "./chained-stt.js";
import type { FaceTimeConfig } from "./config.js";

const RECONNECT_CHECK_MS = 2_000;
const MAX_RECONNECTS = 5;

/**
 * Keeps a call's realtime transcription stream open, for the chained voice mode. Providers
 * reconnect by themselves; this steps in only when the stream has stayed down, reopens it up
 * to five times in a row, and then gives it up through `onGone` so the call can transcribe
 * another way instead of going deaf.
 */
export function createFaceTimeTranscriptionStreamSupervisor(params: {
  config: FaceTimeConfig;
  fullConfig: OpenClawConfig;
  logger: RuntimeLogger;
  trace: (text: string) => void;
  /** False once the call's audio has stopped: nothing is reopened after that. */
  live: () => boolean;
  onSpeechStart: () => void;
  onTranscript: (text: string) => void;
  onGone: () => void | Promise<void>;
}) {
  let stream: FaceTimeTranscriptionStream | undefined;
  let reconnects = 0;
  let gone = false;
  let timer: NodeJS.Timeout | undefined;

  const checkLater = () => {
    clearTimeout(timer);
    timer = setTimeout(() => void reconnect(), RECONNECT_CHECK_MS);
    timer.unref();
  };
  const open = async () =>
    await openFaceTimeTranscriptionStream({
      config: params.config,
      fullConfig: params.fullConfig,
      onSpeechStart: params.onSpeechStart,
      onTranscript(text) {
        // A transcript is the proof that the stream works.
        reconnects = 0;
        params.onTranscript(text);
      },
      onError(error) {
        if (!params.live() || gone) {
          return;
        }
        params.logger.warn(`[facetime] transcription stream error: ${formatErrorMessage(error)}`);
        params.trace("transcription stream error");
        checkLater();
      },
    });
  const reconnect = async () => {
    if (!params.live() || gone || !stream || stream.isConnected()) {
      return;
    }
    if (reconnects >= MAX_RECONNECTS) {
      gone = true;
      const retired = stream;
      stream = undefined;
      try {
        retired.close();
      } catch {
        // It is already down.
      }
      await params.onGone();
      return;
    }
    reconnects += 1;
    params.trace(`transcription stream reconnect ${reconnects} of ${MAX_RECONNECTS}`);
    try {
      const reopened = await open();
      if (!params.live()) {
        reopened.close();
        return;
      }
      const retired = stream;
      stream = reopened;
      retired.close();
      await reopened.connect();
    } catch (error) {
      if (!params.live()) {
        return;
      }
      params.logger.warn(
        `[facetime] transcription stream did not reconnect: ${formatErrorMessage(error)}`,
      );
      checkLater();
    }
  };

  return {
    get label() {
      return stream?.label;
    },
    /** The stream is the call's speech to text. False before it opens and after it is given up. */
    get active() {
      return stream !== undefined;
    },
    async start() {
      const opened = await open();
      if (!params.live()) {
        opened.close();
        throw new Error("FaceTime talk startup aborted");
      }
      stream = opened;
      await opened.connect();
    },
    sendAudio: (pcm: Buffer) => stream?.sendAudio(pcm),
    close() {
      clearTimeout(timer);
      stream?.close();
    },
  };
}
