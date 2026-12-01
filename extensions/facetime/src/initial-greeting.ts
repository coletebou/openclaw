// The carrier can report active before its newly enabled media route is audible.
// Give that route one short settling window. Only a real caller transcript may
// cancel the greeting because raw VAD can fire on route noise and never report a
// matching stop event, which would otherwise leave an answered call silent.
const FACETIME_INITIAL_GREETING =
  "Say hello to the caller in one short sentence, in your configured voice and under your configured name. Do not describe yourself or list what you can do.";
const FACETIME_GREETING_MEDIA_SETTLE_MS = 100;

/**
 * A call's one greeting. `schedule` asks for it once the media route has settled, and
 * `cancel` gives it up. `greet` runs at most once and decides whether the call can still speak.
 */
export function createFaceTimeInitialGreeting(greet: (instructions: string) => void) {
  let timer: NodeJS.Timeout | undefined;
  let dismissed = false;
  return {
    instructions: FACETIME_INITIAL_GREETING,
    schedule() {
      if (dismissed || timer) {
        return;
      }
      timer = setTimeout(() => {
        timer = undefined;
        dismissed = true;
        greet(FACETIME_INITIAL_GREETING);
      }, FACETIME_GREETING_MEDIA_SETTLE_MS).unref();
    },
    cancel() {
      dismissed = true;
      clearTimeout(timer);
      timer = undefined;
    },
  };
}
