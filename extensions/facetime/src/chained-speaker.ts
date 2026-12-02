// Speaks the agent's replies into the call, for the chained voice mode.
//
// A reply arrives as text, a sentence or a few at a time. Each piece is synthesized in order,
// one request at a time, and its audio is handed to the audio pump a little ahead of where the
// caller is listening. Keeping only a short lead queued means an interruption has almost
// nothing to throw away, and a long reply can never overfill the pump's playback buffer.

const CHUNK_BYTES = 4_800; // 100 ms of PCM16 mono at 24 kHz
const LEAD_MS = 500;
const PACE_MS = 40;
// A reply waits this long at most for the caller to finish a sentence before it starts.
const MAX_HOLD_MS = 8_000;

export type FaceTimeReplyOutcome = "played" | "cancelled" | "silent";

export type FaceTimeSpokenReply = {
  /** Adds a piece of the reply. Pieces are spoken in the order they are added. */
  say: (text: string) => void;
  /** No more text is coming. Resolves once the caller has heard the reply, or it was cut off. */
  end: () => Promise<FaceTimeReplyOutcome>;
  cancel: () => void;
};

export function createFaceTimeSpeaker(params: {
  /** Speech for one piece of text, PCM16 mono at 24 kHz. */
  synthesize: (text: string) => Promise<Buffer>;
  output: {
    write: (pcm: Buffer) => void;
    queuedMs: () => number;
    /** Everything for this reply is written; the pump reports back through `drained`. */
    finish: () => void;
    clear: () => void;
    /** The caller is mid-sentence. A reply that has not started waits rather than talk over them. */
    callerSpeaking?: () => boolean;
  };
  onSynthesized?: (info: { chars: number; audioMs: number; tookMs: number }) => void;
  onError: (error: Error, text: string) => void;
  sleep?: (ms: number) => Promise<void>;
}) {
  const sleep =
    params.sleep ??
    ((ms: number) =>
      new Promise<void>((resolve) => {
        setTimeout(resolve, ms).unref();
      }));
  let current: { cancel: () => void; drained: () => void; audible: () => boolean } | undefined;

  const begin = (hooks?: { onFirstAudio?: () => void }): FaceTimeSpokenReply => {
    current?.cancel();
    const segments: Array<Promise<Buffer | undefined>> = [];
    // One object, because the loops below wait on state that other calls change.
    const state = { ended: false, cancelled: false, wrote: false, writing: false };
    let wake: (() => void) | undefined;
    let settleDrained: (() => void) | undefined;
    let synthesis: Promise<unknown> = Promise.resolve();
    const notify = () => {
      wake?.();
      wake = undefined;
    };
    const play = async (): Promise<FaceTimeReplyOutcome> => {
      for (;;) {
        if (state.cancelled) {
          return "cancelled";
        }
        const next = segments.shift();
        if (!next) {
          if (state.ended) {
            break;
          }
          await new Promise<void>((resolve) => {
            wake = resolve;
          });
          continue;
        }
        const pcm = await next;
        if (!pcm) {
          continue;
        }
        // With nothing playing, a piece waits for the caller to finish the sentence.
        if (params.output.queuedMs() <= 0) {
          const holdUntil = Date.now() + MAX_HOLD_MS;
          while (!state.cancelled && Date.now() < holdUntil && params.output.callerSpeaking?.()) {
            await sleep(PACE_MS);
          }
        }
        state.writing = true;
        for (let offset = 0; offset < pcm.byteLength; offset += CHUNK_BYTES) {
          while (!state.cancelled && params.output.queuedMs() > LEAD_MS) {
            await sleep(PACE_MS);
          }
          if (state.cancelled) {
            return "cancelled";
          }
          if (!state.wrote) {
            state.wrote = true;
            hooks?.onFirstAudio?.();
          }
          params.output.write(pcm.subarray(offset, offset + CHUNK_BYTES));
        }
        state.writing = false;
      }
      if (!state.wrote) {
        return "silent";
      }
      const drained = new Promise<void>((resolve) => {
        settleDrained = resolve;
      });
      params.output.finish();
      await drained;
      return state.cancelled ? "cancelled" : "played";
    };
    const self = {
      cancel() {
        if (state.cancelled) {
          return;
        }
        state.cancelled = true;
        if (state.wrote) {
          params.output.clear();
        }
        notify();
        settleDrained?.();
      },
      drained: () => settleDrained?.(),
      // Only while audio is on its way out. A reply that has spoken and is waiting for the
      // agent to write more has nothing to interrupt.
      audible: () =>
        state.wrote && !state.cancelled && (state.writing || params.output.queuedMs() > 0),
    };
    current = self;
    const outcome = play().finally(() => {
      if (current === self) {
        current = undefined;
      }
    });
    // A caller that cancels and never awaits `end` must not leave a rejection unhandled.
    void outcome.catch(() => {});
    return {
      say(text) {
        const spoken = text.trim();
        if (!spoken || state.ended || state.cancelled) {
          return;
        }
        const segment = synthesis.then(async () => {
          if (state.cancelled) {
            return undefined;
          }
          const startedAt = Date.now();
          try {
            const pcm = await params.synthesize(spoken);
            params.onSynthesized?.({
              chars: spoken.length,
              audioMs: Math.round(pcm.byteLength / 48),
              tookMs: Date.now() - startedAt,
            });
            return pcm;
          } catch (error) {
            // One piece that cannot be spoken is skipped; the rest of the reply still plays.
            params.onError(error instanceof Error ? error : new Error(String(error)), spoken);
            return undefined;
          }
        });
        synthesis = segment;
        segments.push(segment);
        notify();
      },
      async end() {
        state.ended = true;
        notify();
        return await outcome;
      },
      cancel: self.cancel,
    };
  };

  return {
    begin,
    /** The pump has played everything a finished reply state.wrote. */
    drained: () => current?.drained(),
    /** A reply has audio on its way to the caller. */
    audible: () => current?.audible() === true,
    /** Stops the reply the caller is hearing. A reply still being made carries on. */
    interrupt() {
      if (current?.audible()) {
        current.cancel();
      }
    },
    /** Stops any reply, heard or still being made, when the call's audio ends. */
    stop: () => current?.cancel(),
  };
}
