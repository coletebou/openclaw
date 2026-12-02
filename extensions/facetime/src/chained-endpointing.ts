// Hears where the caller's turns begin and end, for the chained voice mode.
//
// A realtime provider does this itself. The chained mode has no model listening, so this Mac
// decides: speech starts when the line is loud for long enough to be a voice and not a click,
// and the turn ends when it has been quiet for `silenceMs`.
//
// "Loud" cannot be one fixed level. A caller's phone gates its microphone: the line is digital
// silence, then an open microphone carrying room noise for seconds around each sentence. On a
// recorded call that noise sat between -48 and -36 dBFS and speech between -26 and -17, and a
// fixed -40 dBFS line found no end to a two second question for nine seconds. So the level
// that counts as speech is the higher of a floor setting and a margin above the room. The
// floor is -34 dBFS unless configured: replayed over that call, -36 and lower ran a turn to
// the 30 second limit, and -30 lost ten of its quieter turns. The room's level drops to
// anything quieter at once and rises slowly, so it follows a louder room without following
// the voice: speech dips to the room between words, a room does not dip.

const HOP_BYTES = 480 * 2; // 20 ms of PCM16 mono at 24 kHz
const HOP_MS = 20;
// One loud hop is a click; two in a row are a voice, at the start of a turn and inside it.
const VOICE_AFTER_HOPS = 2;
// Kept ahead of the hops that began the turn, so a soft first consonant is transcribed.
const PREROLL_HOPS = 10;
// Silence kept after the last word. A transcriber reads the end of a word better with some.
const TAIL_HOPS = 10;
// How far above the room speech has to be, and how fast the room's level may rise. It falls
// at once: anything quieter than the estimate is the room.
const NOISE_MARGIN = 3.16; // 10 dB
const ROOM_RISE_PER_HOP = 1.0351; // 15 dB a second
// However loud the room, a voice at this level is heard as one.
const MAX_SPEECH_RMS = 0.1; // -20 dBFS
// Below this the caller's phone has its microphone closed: digital silence, not a quiet room.
const CLOSED_MIC_RMS = 0.001; // -60 dBFS
// Room noise wanders across the speech level for a hop or two at a time, and a transcriber
// given noise alone invents a sentence. So a turn also needs this much sound well above the
// speech level, which the vowels of any sentence are and a room is not.
const CLEAR_VOICE_MARGIN = 2; // 6 dB
const CLEAR_VOICE_HOPS = 5;
// A sound has this long to prove it is a voice. Until then it may be the caller starting to
// speak; after that, unproven, it is the room, and nothing waits for it.
const PROOF_MS = 700;

export type FaceTimeUtterance = {
  /** The turn's audio, PCM16 mono at 24 kHz. Empty when the endpointer does not collect. */
  pcm: Buffer;
  /** How long the caller's voice was heard in it. */
  speechMs: number;
  /** How long ago the caller's last word ended, measured in audio. */
  sinceSpeechMs: number;
  reason: "silence" | "max-length";
};

function hopRms(hop: Buffer): number {
  let squares = 0;
  for (let offset = 0; offset < HOP_BYTES; offset += 2) {
    const sample = hop.readInt16LE(offset) / 32_768;
    squares += sample * sample;
  }
  return Math.sqrt(squares / (HOP_BYTES / 2));
}

/**
 * Follows one call's caller audio (PCM16 mono, 24 kHz). `onSpeechStart` fires once the caller
 * has been speaking for `minSpeechMs`, which is also what interrupts a reply. `onSpeechEnd`
 * delivers the finished turn; a sound shorter than `minSpeechMs` ends with no callback at all.
 */
export function createFaceTimeEndpointer(params: {
  silenceMs: number;
  minSpeechMs: number;
  maxUtteranceMs: number;
  /** The quietest level that can be speech, in dBFS. A noisier line raises it by itself. */
  speechThresholdDbfs: number;
  /** Keep each turn's audio. Off when a provider transcribes the stream and only timing is wanted. */
  collect: boolean;
  onSpeechStart: () => void;
  onSpeechEnd: (utterance: FaceTimeUtterance) => void;
}) {
  const silenceHops = Math.max(1, Math.round(params.silenceMs / HOP_MS));
  const minSpeechHops = Math.max(1, Math.round(params.minSpeechMs / HOP_MS));
  const maxHops = Math.max(silenceHops + minSpeechHops, Math.round(params.maxUtteranceMs / HOP_MS));
  const floorRms = 10 ** (params.speechThresholdDbfs / 20);
  let pending: Buffer = Buffer.alloc(0);
  let preroll: Buffer[] = [];
  let loudRun = 0;
  let clearRun = 0;
  // The room's level. Until the line shows otherwise, a room the floor setting clears.
  let room = floorRms / NOISE_MARGIN;
  let turn:
    | {
        hops: Buffer[];
        total: number;
        voiced: number;
        clear: number;
        silent: number;
        announced: boolean;
      }
    | undefined;
  /** 0 for quiet, 1 for a level a voice can have, 2 for one only a voice has. */
  const loudness = (rms: number) => {
    // A closed microphone says nothing about the room, so the estimate waits for it to open.
    if (rms >= CLOSED_MIC_RMS) {
      room = rms < room ? rms : Math.min(rms, room * ROOM_RISE_PER_HOP);
    }
    const threshold = Math.min(MAX_SPEECH_RMS, Math.max(floorRms, room * NOISE_MARGIN));
    // In a room so loud that the speech level is at its ceiling, that level is clear enough.
    const clear = Math.max(threshold, Math.min(threshold * CLEAR_VOICE_MARGIN, MAX_SPEECH_RMS));
    return rms >= clear ? 2 : rms >= threshold ? 1 : 0;
  };
  const isSpeech = (heard: { voiced: number; clear: number }) =>
    heard.voiced >= minSpeechHops && heard.clear >= CLEAR_VOICE_HOPS;

  const finish = (reason: FaceTimeUtterance["reason"]) => {
    const ended = turn;
    turn = undefined;
    loudRun = 0;
    clearRun = 0;
    preroll = [];
    if (!ended || !isSpeech(ended)) {
      return;
    }
    if (!ended.announced) {
      params.onSpeechStart();
    }
    // The hops after the last word are the silence that ended the turn; keep a short tail.
    const kept = ended.hops.slice(0, ended.hops.length - Math.max(0, ended.silent - TAIL_HOPS));
    params.onSpeechEnd({
      pcm: params.collect ? Buffer.concat(kept) : Buffer.alloc(0),
      speechMs: ended.voiced * HOP_MS,
      sinceSpeechMs: ended.silent * HOP_MS,
      reason,
    });
  };

  return {
    /** True from the first loud hops of a turn until it ends. It may still prove to be noise. */
    get hearing() {
      return turn !== undefined;
    },
    /** True once the turn in progress has enough voice in it to be the caller speaking. */
    get speaking() {
      return turn?.announced === true;
    },
    /** The caller is speaking, or a sound has just begun that may yet prove to be them. */
    get mayBeSpeaking() {
      return turn !== undefined && (turn.announced || turn.total * HOP_MS < PROOF_MS);
    },
    push(pcm: Buffer) {
      const audio = pending.byteLength > 0 ? Buffer.concat([pending, pcm]) : pcm;
      const complete = audio.byteLength - (audio.byteLength % HOP_BYTES);
      // Copied, because the caller may reuse the chunk it passed in.
      pending = Buffer.from(audio.subarray(complete));
      for (let offset = 0; offset < complete; offset += HOP_BYTES) {
        const hop = audio.subarray(offset, offset + HOP_BYTES);
        const level = loudness(hopRms(hop));
        loudRun = level > 0 ? loudRun + 1 : 0;
        clearRun = level > 0 ? clearRun + (level > 1 ? 1 : 0) : 0;
        if (!turn) {
          if (params.collect) {
            preroll.push(Buffer.from(hop));
            if (preroll.length > PREROLL_HOPS + VOICE_AFTER_HOPS) {
              preroll.shift();
            }
          }
          if (loudRun >= VOICE_AFTER_HOPS) {
            turn = {
              hops: preroll,
              total: preroll.length,
              voiced: loudRun,
              clear: clearRun,
              silent: 0,
              announced: false,
            };
            preroll = [];
          }
        } else {
          if (params.collect) {
            turn.hops.push(Buffer.from(hop));
          }
          turn.total += 1;
          turn.silent += 1;
          turn.clear += level > 1 ? 1 : 0;
          if (loudRun >= VOICE_AFTER_HOPS) {
            // The first hop of this run was counted as silence until the second confirmed it.
            turn.voiced += loudRun === VOICE_AFTER_HOPS ? VOICE_AFTER_HOPS : 1;
            turn.silent = 0;
          }
        }
        if (!turn) {
          continue;
        }
        if (!turn.announced && isSpeech(turn)) {
          turn.announced = true;
          params.onSpeechStart();
        }
        if (turn.silent >= silenceHops) {
          finish("silence");
        } else if (turn.total >= maxHops) {
          finish("max-length");
        }
      }
    },
    /** Forgets a turn in progress, when the call's audio stops. */
    reset() {
      pending = Buffer.alloc(0);
      preroll = [];
      loudRun = 0;
      clearRun = 0;
      clearRun = 0;
      turn = undefined;
    },
  };
}
