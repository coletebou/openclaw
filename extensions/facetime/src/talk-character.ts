// Speaks a realtime call in a character voice.
//
// A realtime model has a fixed set of voices. A character voice comes from a text-to-speech
// provider instead: while one is on, the model's own audio is dropped and the words it says,
// which arrive as text beside that audio, are spoken in the character's voice. The model still
// hears the caller and takes turns as it always does; only its sound changes.
//
// This wraps the call's response playback, because the two disagree about time. The model
// writes a reply several times faster than anyone can say it, so the provider reports a reply
// finished long before the caller has heard it, and the next one may already be under way.
// Replies are spoken one after another, in the order the provider made them, and the playback
// underneath learns of each one's start and end when the caller does.

import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import type { PluginRuntime, RuntimeLogger } from "openclaw/plugin-sdk/plugin-runtime";
import type { RealtimeVoiceResponseOutcome } from "openclaw/plugin-sdk/realtime-voice";
import { raceWithTimeout } from "openclaw/plugin-sdk/time-runtime";
import { createFaceTimeSpeaker, type FaceTimeSpokenReply } from "./chained-speaker.js";
import {
  createFaceTimeSpeechSynthesizer,
  splitIntoSpokenSentences,
  toSpeakableText,
  type FaceTimeSpeechSynthesizer,
} from "./chained-tts.js";
import type { createFaceTimeResponsePlayback } from "./talk-response-playback.js";

// Said once, unheard, when a voice is chosen: it proves the voice can speak before the caller
// is promised it.
const PROBE_TEXT = "Okay.";
const PROBE_TIMEOUT_MS = 8_000;
// A change of voice waits this long for what the caller is still owed in the old one.
const SETTLE_MS = 3_000;
const SETTLE_POLL_MS = 40;
// Text is spoken a sentence at a time while the model is still writing. Shorter openings wait
// for the next sentence: each piece is a request, and a voice sounds better over a thought.
const MIN_STREAMED_CHARS = 24;
const SENTENCE_END = /[.!?…]["')\]]*\s+/gu;

type Reply = {
  id?: string;
  synthesizer: FaceTimeSpeechSynthesizer;
  /** Words the model has said that do not yet end a sentence. */
  pending: string;
  heardDelta: boolean;
  /** Sentences that wait for this reply's turn to be spoken. */
  sentences: string[];
  saidChars: number;
  outcome?: RealtimeVoiceResponseOutcome;
  typed: boolean;
  cancelled: boolean;
  /** Set while this reply is the one being spoken. */
  voice?: FaceTimeSpokenReply;
  /** Wakes the reply's turn when the provider ends it or the call clears it. */
  settle?: () => void;
};

export function createFaceTimeCharacterVoices(params: {
  /** Each character's text-to-speech settings by name, from `realtime.characterVoices`. */
  voices: Record<string, Record<string, unknown>>;
  playback: ReturnType<typeof createFaceTimeResponsePlayback>;
  runtime: Pick<PluginRuntime, "tts">;
  fullConfig: OpenClawConfig;
  logger: RuntimeLogger;
  /** Puts speech into the call the way the model's own audio gets there. */
  write: (pcm: Buffer) => void;
  queuedMs: () => number;
  /** The call decides its own interruptions, so at most one reply waits behind the one heard. */
  queueReplies: boolean;
  trace: (detail: string) => void;
}) {
  const names = Object.keys(params.voices);
  const ready = new Map<string, FaceTimeSpeechSynthesizer>();
  let active: { name: string; synthesizer: FaceTimeSpeechSynthesizer } | undefined;
  // In the order the provider made them. The first is the one being spoken.
  const replies: Reply[] = [];
  // The response the provider is writing now: a reply, or one that is not spoken.
  let receiving: Reply | "dropped" | undefined;
  const droppedIds = new Set<string>();
  // Words of a response the call has cleared are not spoken, although they may still arrive.
  let muted = false;
  // Providers that announce each response say so before its first word.
  let announced = false;
  let suppressUnkeyedUntyped = false;
  let running = false;

  const speaker = createFaceTimeSpeaker({
    synthesize: async (text) => {
      const reply = replies[0];
      if (!reply) {
        throw new Error("no reply is being spoken");
      }
      return (await reply.synthesizer.synthesize(text)).pcm;
    },
    output: {
      write: params.write,
      queuedMs: params.queuedMs,
      // Everything of the reply is on its way to the caller: now the playback may end it.
      finish() {
        const reply = replies[0];
        if (reply?.outcome) {
          params.playback.finish(reply.outcome, reply.typed);
        }
        // The speaker only needs to know the reply is handed over, not that it has played.
        speaker.drained();
      },
      // Whoever cancels a reply here has cleared the call's audio already.
      clear() {},
    },
    onSynthesized: ({ chars, audioMs, tookMs }) =>
      params.trace(`character voice: ${chars} chars to ${audioMs}ms of audio in ${tookMs}ms`),
    onError: (error) =>
      params.logger.warn(`[facetime] character voice failed: ${formatErrorMessage(error)}`),
  });

  const ended = (reply: Reply) =>
    new Promise<void>((resolve) => {
      if (reply.outcome || reply.cancelled) {
        resolve();
      } else {
        reply.settle = resolve;
      }
    });

  const speak = async (reply: Reply) => {
    params.playback.start(reply.id);
    if (params.playback.dropping()) {
      // The playback already has a reply waiting to be heard and will not play another.
      await ended(reply);
      if (!reply.cancelled && reply.outcome) {
        params.playback.finish(reply.outcome, reply.typed);
      }
      return;
    }
    const voice = speaker.begin();
    reply.voice = voice;
    for (const sentence of reply.sentences.splice(0)) {
      voice.say(sentence);
    }
    await ended(reply);
    if (reply.cancelled || !reply.outcome) {
      return;
    }
    if (reply.outcome.status !== "completed") {
      voice.cancel();
      params.playback.finish(reply.outcome, reply.typed);
      return;
    }
    if ((await voice.end()) !== "silent" || reply.cancelled) {
      return;
    }
    // Nothing was heard: a tool call with no words, or speech that could not be made.
    params.playback.finish(reply.outcome, reply.typed);
    if (reply.saidChars > 0 && active?.synthesizer === reply.synthesizer) {
      // A voice that cannot speak must not leave the caller in silence for the rest of the call.
      params.logger.warn(
        `[facetime] character voice ${active.name} could not speak; the call returns to the model's own voice`,
      );
      params.trace(`character voice off: ${active.name} could not speak`);
      active = undefined;
    }
  };

  const run = async () => {
    if (running) {
      return;
    }
    running = true;
    try {
      for (let reply = replies[0]; reply; reply = replies[0]) {
        try {
          await speak(reply);
        } catch (error) {
          params.logger.warn(`[facetime] character voice failed: ${formatErrorMessage(error)}`);
        }
        if (replies[0] === reply) {
          replies.shift();
        }
      }
    } finally {
      running = false;
    }
  };

  const give = (reply: Reply, text: string) => {
    for (const sentence of splitIntoSpokenSentences(toSpeakableText(text))) {
      reply.saidChars += sentence.length;
      if (reply.voice) {
        reply.voice.say(sentence);
      } else {
        reply.sentences.push(sentence);
      }
    }
  };
  const flush = (reply: Reply) => {
    give(reply, reply.pending);
    reply.pending = "";
  };

  const close = (reply: Reply, outcome: RealtimeVoiceResponseOutcome, typed: boolean) => {
    // A provider ends a response twice. The typed ending says how; the other only that it did.
    if (reply.outcome && (reply.typed || !typed)) {
      return;
    }
    reply.outcome = outcome;
    reply.typed = typed;
    if (receiving === reply) {
      receiving = undefined;
    }
    if (outcome.status === "completed") {
      flush(reply);
    } else if (reply !== replies[0]) {
      // It never reached the caller, so there is nothing of it to end.
      replies.splice(replies.indexOf(reply), 1);
      params.trace(`reply not spoken: response ${outcome.status}`);
    }
    reply.settle?.();
  };

  const begin = (responseId?: string) => {
    muted = false;
    // A provider writes one response at a time, so a new one means the last has ended,
    // whether or not the provider said so.
    for (const reply of replies.filter((candidate) => !candidate.outcome)) {
      close(reply, { status: "completed", ...(reply.id ? { responseId: reply.id } : {}) }, false);
    }
    if (!active) {
      receiving = undefined;
      params.playback.start(responseId);
      return;
    }
    if (params.queueReplies && replies.length >= 2) {
      receiving = "dropped";
      if (responseId) {
        droppedIds.add(responseId);
        if (droppedIds.size > 16) {
          droppedIds.delete(droppedIds.values().next().value as string);
        }
      }
      params.trace("reply dropped: one already queued");
      return;
    }
    const reply: Reply = {
      id: responseId,
      synthesizer: active.synthesizer,
      pending: "",
      heardDelta: false,
      sentences: [],
      saidChars: 0,
      typed: false,
      cancelled: false,
    };
    replies.push(reply);
    receiving = reply;
    void run();
  };

  /** The reply or unspoken response a provider's terminal event is about, if it is one of ours. */
  const owner = (responseId: string | undefined): Reply | "dropped" | undefined => {
    if (responseId) {
      return (
        replies.find((reply) => reply.id === responseId) ??
        (droppedIds.has(responseId) ? "dropped" : undefined)
      );
    }
    return (
      replies.find((reply) => !reply.outcome) ?? (receiving === "dropped" ? "dropped" : undefined)
    );
  };
  /** True when the terminal event was about one of ours and needs no other handling. */
  const end = (outcome: RealtimeVoiceResponseOutcome, typed: boolean) => {
    const mine = owner(outcome.responseId);
    if (!mine) {
      return false;
    }
    if (!outcome.responseId && typed) {
      suppressUnkeyedUntyped = true;
    }
    if (mine === "dropped") {
      if (!outcome.responseId) {
        receiving = undefined;
      }
    } else {
      close(mine, outcome, typed);
    }
    return true;
  };

  const cancelAll = () => {
    for (const reply of replies.splice(0)) {
      reply.cancelled = true;
      reply.voice?.cancel();
      reply.settle?.();
    }
    receiving = undefined;
    muted = true;
  };

  const settle = async () => {
    const deadline = Date.now() + SETTLE_MS;
    while (replies.length > 0 && Date.now() < deadline) {
      await new Promise<void>((resolve) => {
        setTimeout(resolve, SETTLE_POLL_MS).unref();
      });
    }
    cancelAll();
    muted = false;
  };

  return {
    ...params.playback,
    start(responseId?: string) {
      announced = true;
      const known = replies.find((reply) => reply.id !== undefined && reply.id === responseId);
      if (known || (responseId && droppedIds.has(responseId))) {
        return;
      }
      if (typeof receiving === "object" && !receiving.id && !receiving.outcome && responseId) {
        receiving.id = responseId;
        return;
      }
      begin(responseId);
    },
    finish(outcome: RealtimeVoiceResponseOutcome, typed: boolean) {
      if (!end(outcome, typed)) {
        params.playback.finish(outcome, typed);
      }
    },
    finishUntyped(responseId: string | undefined) {
      if (!responseId && suppressUnkeyedUntyped) {
        suppressUnkeyedUntyped = false;
        return;
      }
      if (!end({ status: "completed", ...(responseId ? { responseId } : {}) }, false)) {
        params.playback.finishUntyped(responseId);
      }
    },
    reset() {
      cancelAll();
      params.playback.reset();
    },
    resetSession() {
      cancelAll();
      params.playback.resetSession();
    },
    /** A reply is being spoken or waits to be, as well as one the playback itself follows. */
    active: () => replies.length > 0 || params.playback.active(),
    /** The model's own audio is not played while a character speaks for it. */
    dropping: () => active !== undefined || params.playback.dropping(),
    /** Words the model said. In a character voice they are what the caller will hear. */
    said(text: string, final: boolean) {
      if (receiving === undefined && active && !announced && !muted) {
        begin();
      }
      const reply = receiving;
      if (typeof reply !== "object") {
        return;
      }
      if (!final) {
        reply.pending += text;
        reply.heardDelta = true;
        let cut = 0;
        for (const match of reply.pending.matchAll(SENTENCE_END)) {
          cut = match.index + match[0].length;
        }
        if (cut >= MIN_STREAMED_CHARS) {
          give(reply, reply.pending.slice(0, cut));
          reply.pending = reply.pending.slice(cut);
        }
        return;
      }
      // A provider that sends no pieces gives the whole of what was said here.
      if (!reply.heardDelta) {
        reply.pending += text;
      }
      reply.heardDelta = false;
      flush(reply);
    },
    characters: {
      names,
      current: () => active?.name,
      /**
       * Speaks the call's replies as `name` from the next one on, or in the model's own voice
       * again when it is undefined. Rejects, and changes nothing, when the voice cannot speak.
       */
      async select(name: string | undefined) {
        if (name === undefined) {
          if (active) {
            await settle();
            active = undefined;
          }
          return;
        }
        let synthesizer = ready.get(name);
        if (!synthesizer) {
          const created = await createFaceTimeSpeechSynthesizer({
            runtime: params.runtime,
            fullConfig: params.fullConfig,
            override: params.voices[name] ?? {},
            logger: params.logger,
          });
          await raceWithTimeout(
            () => created.synthesize(PROBE_TEXT),
            PROBE_TIMEOUT_MS,
            () => {
              throw new Error("the voice did not answer within 8 seconds");
            },
            { ref: false },
          );
          ready.set(name, created);
          synthesizer = created;
        }
        await settle();
        active = { name, synthesizer };
      },
    },
  };
}

export type FaceTimeCharacterVoices = ReturnType<
  typeof createFaceTimeCharacterVoices
>["characters"];
