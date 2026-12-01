// Keeps room noise away from the provider's voice detector.
//
// A caller's phone gates its own microphone, so between sentences the line flips between
// digital silence and a steady bed of room noise near -49 dBFS. A bed that starts out of
// silence looks like the start of speech to the provider: it cuts the agent off and answers a
// turn in which nobody spoke. On real calls that happened about a second after the agent's
// first sentence, and the agent greeted the caller a second time.
//
// The gate sends silence in place of anything that quiet. Measured on a recorded call, 20 ms
// hops of speech sit at -39 dBFS and above and hops of room noise at -44 dBFS and below. A
// room louder than the threshold keeps the gate open, which is the behavior without a gate.

const HOP_BYTES = 480 * 2; // 20 ms of PCM16 mono at 24 kHz
const OPEN_RMS = 0.01; // -40 dBFS
// One loud hop is a click, and opening on it would pass 400 ms of the noise around it.
const OPEN_AFTER_HOPS = 2;
// Pauses between words are shorter than this, so a sentence passes whole.
const HOLD_HOPS = 20;
// Sent ahead of the hops that opened the gate, so a soft first consonant is not cut off.
const PREROLL_HOPS = 6;

function hopRms(hop: Buffer): number {
  let squares = 0;
  for (let offset = 0; offset < HOP_BYTES; offset += 2) {
    const sample = hop.readInt16LE(offset) / 32_768;
    squares += sample * sample;
  }
  return Math.sqrt(squares / (HOP_BYTES / 2));
}

/**
 * Returns a filter for one call's caller audio (PCM16 mono, 24 kHz). Each call takes the next
 * chunk and returns what the provider should hear: the caller's voice, or silence of the same
 * length. Audio is released in whole 20 ms hops, so up to one hop waits for the next chunk.
 * When the gate opens, the hops just before it are sent again as they were.
 */
export function createCallerNoiseGate(onChange?: (open: boolean) => void): (pcm: Buffer) => Buffer {
  let pending: Buffer = Buffer.alloc(0);
  let open = false;
  let loudHops = 0;
  let holdHops = 0;
  let preroll: Buffer[] = [];
  return (pcm) => {
    const audio = pending.byteLength > 0 ? Buffer.concat([pending, pcm]) : pcm;
    const complete = audio.byteLength - (audio.byteLength % HOP_BYTES);
    // Copied, because the caller may reuse the chunk it passed in.
    pending = Buffer.from(audio.subarray(complete));
    const heard: Buffer[] = [];
    for (let offset = 0; offset < complete; offset += HOP_BYTES) {
      const hop = audio.subarray(offset, offset + HOP_BYTES);
      const loud = hopRms(hop) >= OPEN_RMS;
      if (open) {
        heard.push(hop);
        holdHops = loud ? HOLD_HOPS : holdHops - 1;
        if (holdHops <= 0) {
          open = false;
          loudHops = 0;
          onChange?.(false);
        }
        continue;
      }
      loudHops = loud ? loudHops + 1 : 0;
      if (loudHops >= OPEN_AFTER_HOPS) {
        open = true;
        holdHops = HOLD_HOPS;
        heard.push(...preroll, hop);
        preroll = [];
        onChange?.(true);
        continue;
      }
      heard.push(Buffer.alloc(HOP_BYTES));
      preroll.push(Buffer.from(hop));
      if (preroll.length > PREROLL_HOPS) {
        preroll.shift();
      }
    }
    return heard.length === 1 ? (heard[0] ?? Buffer.alloc(0)) : Buffer.concat(heard);
  };
}
