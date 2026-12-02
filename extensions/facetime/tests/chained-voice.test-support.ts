const SAMPLE_RATE_HZ = 24_000;

/** A 300 Hz tone whose RMS is `dbfs`, as PCM16 mono at 24 kHz. Whole 20 ms hops hold six cycles. */
export function tone(dbfs: number, ms: number): Buffer {
  const samples = (SAMPLE_RATE_HZ * ms) / 1000;
  const peak = 32_768 * Math.SQRT2 * 10 ** (dbfs / 20);
  const audio = Buffer.alloc(samples * 2);
  for (let index = 0; index < samples; index += 1) {
    audio.writeInt16LE(
      Math.round(peak * Math.sin((2 * Math.PI * 300 * index) / SAMPLE_RATE_HZ)),
      index * 2,
    );
  }
  return audio;
}

/** The line with the caller's microphone closed. */
export const silence = (ms: number) => Buffer.alloc((SAMPLE_RATE_HZ * ms * 2) / 1000);

/**
 * A voice the way one sounds on a call: syllables at `dbfs` with a short dip between them
 * (down to the room, `dipDbfs`), in whole 20 ms hops. A voice is never one steady level, and the endpointer relies on that.
 */
export function speech(ms: number, dbfs = -20, dipDbfs = -55): Buffer {
  const parts: Buffer[] = [];
  for (let at = 0; at < ms; at += 160) {
    const syllable = Math.min(120, ms - at);
    parts.push(tone(dbfs, syllable));
    const dip = Math.min(40, ms - at - syllable);
    if (dip > 0) {
      parts.push(tone(dipDbfs, dip));
    }
  }
  return Buffer.concat(parts);
}

/** PCM16 mono at 24 kHz of the given length, with a recognizable fill. */
export const pcm = (ms: number, fill = 1) => Buffer.alloc(ms * 48, fill);

/** Lets timers and promise chains run for a moment. */
export const wait = (ms = 20) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });
