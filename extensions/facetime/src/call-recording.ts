import { open, rename, writeFile, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import type { RuntimeLogger } from "openclaw/plugin-sdk/plugin-runtime";

const SAMPLE_RATE_HZ = 24_000;
const SAMPLES_PER_MS = SAMPLE_RATE_HZ / 1000;
// The caller's audio arrives in real time. A chunk that lands this close to the end of the
// last one continues it; further ahead, the gap is real and stays silent.
const CALLER_JOIN_BYTES = 250 * SAMPLES_PER_MS * 2;

/**
 * One voice as raw 24 kHz mono PCM16, placed by time. Stretches nobody wrote read as zeros,
 * which is silence. Writes and cuts run in the order they were asked for.
 */
function openTrack(path: string, fail: (error: unknown) => void) {
  let tail: Promise<FileHandle | undefined> = open(path, "w", 0o600).catch((error) => {
    fail(error);
    return undefined;
  });
  const then = (work: (file: FileHandle) => Promise<unknown>) => {
    tail = tail.then(async (file) => {
      try {
        await (file && work(file));
        return file;
      } catch (error) {
        fail(error);
        await file?.close().catch(() => undefined);
        return undefined;
      }
    });
  };
  return {
    write: (pcm: Buffer, at: number) => then((file) => file.write(pcm, 0, pcm.byteLength, at)),
    cutAt: (at: number) => then((file) => file.truncate(at)),
    close: async () => {
      const file = await tail;
      tail = Promise.resolve(undefined);
      await file?.close().catch(fail);
    },
  };
}

/**
 * Keeps the sound of one call in its record folder: `caller.pcm` is what the caller said,
 * `agent.pcm` what the caller heard the agent say, both on one clock that starts when this
 * is created. The capture helper adds `video.mov`. `recording.json` is written last, when
 * everything else is closed, and says how the files line up.
 *
 * Nothing here is on the call's audio path: the files are written behind it, and a disk
 * error stops the recording, never the call.
 */
export function createFaceTimeCallRecording(params: {
  dir: string;
  callUUID: string;
  logger: RuntimeLogger;
}) {
  const startedAtMs = Date.now();
  let failed = false;
  const fail = (error: unknown) => {
    if (!failed) {
      failed = true;
      params.logger.warn(`[facetime] call recording stopped: ${formatErrorMessage(error)}`);
    }
  };
  const caller = openTrack(join(params.dir, "caller.pcm"), fail);
  const agent = openTrack(join(params.dir, "agent.pcm"), fail);
  const byteAt = (timeMs: number) =>
    Math.max(0, Math.round((timeMs - startedAtMs) * SAMPLES_PER_MS)) * 2;
  let callerEnd = 0;
  let videoStartedAtMs: number | undefined;
  let stopping: Promise<void> | undefined;
  return {
    /** Where the capture helper writes the movie of the call window. */
    videoPath: join(params.dir, "video.mov"),
    callerAudio(pcm: Buffer) {
      const arrived = byteAt(Date.now()) - pcm.byteLength;
      const at = arrived - callerEnd > CALLER_JOIN_BYTES ? arrived : callerEnd;
      callerEnd = at + pcm.byteLength;
      caller.write(pcm, at);
    },
    /** Agent audio, with the wall-clock time at which the caller hears it. */
    agentAudio(pcm: Buffer, startsAtMs: number) {
      agent.write(pcm, byteAt(startsAtMs));
    },
    /** Queued agent audio was discarded: nothing after this moment was heard. */
    agentCleared() {
      agent.cutAt(byteAt(Date.now()));
    },
    /** The movie's first frame was shown at this wall-clock time. */
    videoStarted(atMs: number) {
      videoStartedAtMs = atMs;
    },
    /** Closes the tracks and writes `recording.json`. Call it after the capture helper has exited. */
    stop: () =>
      (stopping ??= (async () => {
        await Promise.all([caller.close(), agent.close()]);
        if (failed) {
          return;
        }
        const manifest = {
          version: 1,
          call: params.callUUID,
          startedAtMs,
          endedAtMs: Date.now(),
          audio: {
            format: "s16le",
            sampleRateHz: SAMPLE_RATE_HZ,
            channels: 1,
            caller: "caller.pcm",
            agent: "agent.pcm",
          },
          ...(videoStartedAtMs === undefined
            ? {}
            : { video: { file: "video.mov", startedAtMs: videoStartedAtMs } }),
        };
        const path = join(params.dir, "recording.json");
        try {
          // Renamed into place, so whoever archives the call never reads half a file.
          await writeFile(`${path}.tmp`, `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
          await rename(`${path}.tmp`, path);
        } catch (error) {
          fail(error);
        }
      })()),
  };
}
