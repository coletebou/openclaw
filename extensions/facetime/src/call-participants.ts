import {
  asBoolean,
  asFiniteNumber,
  asRecord,
  normalizeOptionalString,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import { canonicalizeFaceTimeHandle } from "./call-events.js";

/** One remote participant of a FaceTime conversation, as the native helper reports it. */
export type FaceTimeParticipant = {
  /** The conversation's own identifier for this participant. Not stable across calls. */
  id: string;
  handle?: string;
  /** The Contacts name on the Mac that carries the call, when it has one. */
  name?: string;
  /**
   * What the participant's own device reports about its microphone. FaceTime uses it to pick
   * the prominent tile: it rises while that person talks and decays afterwards.
   */
  audioPriority?: number;
  muted: boolean;
  /** Joined without media, for example a watch or a shared-activity device. */
  lightweight: boolean;
  /** Another device signed in to the account that carries the call. */
  localAccount: boolean;
};

export type FaceTimeParticipantsSnapshot = {
  participants: FaceTimeParticipant[];
  oneToOne?: boolean;
};

export type FaceTimeSpeaker = {
  participant: FaceTimeParticipant;
  label: string;
  owner: boolean;
  /** The leader's share of all the audio priority seen in the window, from 0.5 to 1. */
  share: number;
};

const MAX_PARTICIPANTS = 64;
const MAX_LABEL_CHARS = 80;
// Long enough to place a transcript that arrives well after its speech.
const HISTORY_MS = 120_000;
const MAX_SAMPLES = 2_048;
// Priority is measured on the far device, relayed with the media and read four times a second,
// so it trails the sound that this side hears.
const REPORT_LAG_MS = 600;
const LEAD_IN_MS = 250;
// Two people talking over each other is not one speaker.
const LEAD_MARGIN = 1.5;

/**
 * The participants in a helper payload, or undefined when the helper predates them.
 * Both the call status event and the participants event carry the same fields.
 */
export function normalizeFaceTimeParticipants(
  value: unknown,
): FaceTimeParticipantsSnapshot | undefined {
  const data = asRecord(value);
  if (!Array.isArray(data.participants)) {
    return undefined;
  }
  const participants: FaceTimeParticipant[] = [];
  const seen = new Set<string>();
  for (const raw of data.participants.slice(0, MAX_PARTICIPANTS)) {
    const entry = asRecord(raw);
    const id = normalizeOptionalString(entry.id);
    if (!id || seen.has(id)) {
      continue;
    }
    seen.add(id);
    const handle = normalizeOptionalString(entry.handle);
    const name = normalizeOptionalString(entry.name)?.slice(0, MAX_LABEL_CHARS);
    const audioPriority = asFiniteNumber(entry.audio_priority);
    participants.push({
      id,
      ...(handle ? { handle } : {}),
      ...(name ? { name } : {}),
      ...(audioPriority !== undefined ? { audioPriority } : {}),
      muted: asBoolean(entry.muted) === true,
      lightweight: asBoolean(entry.lightweight) === true,
      localAccount: asBoolean(entry.local_account_handle) === true,
    });
  }
  const oneToOne = asBoolean(data.conversation_one_to_one_mode);
  return { participants, ...(oneToOne !== undefined ? { oneToOne } : {}) };
}

/** The helper's change-only participants event, sent between call status events. */
export function normalizeFaceTimeParticipantsEvent(
  value: unknown,
): { callUUID: string; snapshot: FaceTimeParticipantsSnapshot } | undefined {
  const record = asRecord(value);
  if (record.event !== "ft-conversation-participants") {
    return undefined;
  }
  const callUUID = normalizeOptionalString(asRecord(record.data).call_uuid);
  const snapshot = normalizeFaceTimeParticipants(record.data);
  return callUUID && snapshot ? { callUUID, snapshot } : undefined;
}

type Sample = { atMs: number; priorities: Map<string, number> };

export type FaceTimeParticipantTracker = ReturnType<typeof createFaceTimeParticipantTracker>;

/**
 * Keeps who is on one call and a short history of each participant's audio priority, so the
 * call can tell a group from a one-to-one call and name the person who spoke.
 */
export function createFaceTimeParticipantTracker(params: {
  ownerHandles: readonly string[];
  /** Names by handle, which win over the Contacts name the helper found. */
  names?: Readonly<Record<string, string>>;
  now?: () => number;
}) {
  // Looked up on each call, so a clock replaced after the call began is the one read.
  const now = params.now ?? (() => Date.now());
  const owners = new Set(params.ownerHandles.map(canonicalizeFaceTimeHandle).filter(Boolean));
  const configuredNames = new Map(
    Object.entries(params.names ?? {})
      .map(([handle, name]) => [canonicalizeFaceTimeHandle(handle), name.trim()] as const)
      .filter(([handle, name]) => handle && name),
  );
  const listeners = new Set<() => void>();
  let current: FaceTimeParticipant[] = [];
  let known = false;
  let samples: Sample[] = [];

  const isOwner = (participant: FaceTimeParticipant) =>
    participant.handle !== undefined && owners.has(canonicalizeFaceTimeHandle(participant.handle));
  /** A name that is safe to say and to show the model: never a whole phone number or address. */
  const label = (participant: FaceTimeParticipant): string => {
    const handle = participant.handle ? canonicalizeFaceTimeHandle(participant.handle) : "";
    const named = configuredNames.get(handle) ?? participant.name;
    if (named) {
      return named.slice(0, MAX_LABEL_CHARS);
    }
    if (handle.includes("@")) {
      return `someone at ${handle.slice(handle.indexOf("@") + 1)}`;
    }
    const digits = handle.replace(/\D/gu, "");
    return digits.length >= 4 ? `caller ending ${digits.slice(-4)}` : "an unnamed caller";
  };
  const joined = () =>
    current.filter((participant) => !participant.lightweight && !participant.localAccount);
  /** What a listener would have to react to: who is on the call, not how loud each one is. */
  const rosterKey = () =>
    joined()
      .map(
        (participant) =>
          `${participant.id}\u0000${isOwner(participant)}\u0000${label(participant)}`,
      )
      .join("\u0001");

  return {
    /** Takes one helper report. Returns whether the list of people on the call changed. */
    observe(snapshot: FaceTimeParticipantsSnapshot): boolean {
      const before = known ? rosterKey() : undefined;
      current = snapshot.participants;
      known = true;
      const atMs = now();
      samples.push({
        atMs,
        priorities: new Map(
          joined().map((participant) => [participant.id, participant.audioPriority ?? 0]),
        ),
      });
      // Keep the newest sample before the window too: it gives the level at the window's start.
      const firstKept = samples.findLastIndex((sample) => sample.atMs <= atMs - HISTORY_MS);
      samples = samples.slice(Math.max(firstKept, samples.length - MAX_SAMPLES, 0));
      const changed = before !== rosterKey();
      if (changed) {
        for (const listener of listeners) {
          listener();
        }
      }
      return changed;
    },
    /** False until a helper that reports participants has spoken. */
    known: () => known,
    /** The people on the call with media, without this account's other devices. */
    joined,
    /** More than one other person is on the call. */
    isGroup: () => joined().length > 1,
    isOwner,
    label,
    /** Calls `listener` whenever the list of people on the call changes. */
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    /**
     * The participant whose audio priority led between two moments, or undefined when nobody
     * clearly did. On a call with one other person, that person spoke.
     */
    speakerBetween(startMs: number, endMs: number): FaceTimeSpeaker | undefined {
      const people = joined();
      const only = people.length === 1 ? people[0] : undefined;
      if (only) {
        return { participant: only, label: label(only), owner: isOwner(only), share: 1 };
      }
      const from = startMs - LEAD_IN_MS;
      const to = Math.min(now(), endMs + REPORT_LAG_MS);
      const totals = new Map<string, number>();
      for (const [index, sample] of samples.entries()) {
        const until = samples[index + 1]?.atMs ?? to;
        const overlap = Math.min(until, to) - Math.max(sample.atMs, from);
        if (overlap <= 0) {
          continue;
        }
        for (const [id, priority] of sample.priorities) {
          totals.set(id, (totals.get(id) ?? 0) + Math.max(priority, 0) * overlap);
        }
      }
      const ranked = [...totals].toSorted((first, second) => second[1] - first[1]);
      const [leader, runnerUp] = ranked;
      const participant = leader && people.find((candidate) => candidate.id === leader[0]);
      if (!leader || !participant || leader[1] <= 0) {
        return undefined;
      }
      const second = runnerUp?.[1] ?? 0;
      if (leader[1] < second * LEAD_MARGIN) {
        return undefined;
      }
      return {
        participant,
        label: label(participant),
        owner: isOwner(participant),
        share: leader[1] / (leader[1] + second),
      };
    },
    /** Each joined participant's latest audio priority, for the call record. */
    levels: (): string =>
      joined()
        .map((participant) => `${label(participant)}=${participant.audioPriority ?? "?"}`)
        .join(" "),
  };
}

/** Tells an agent that reads caller turns as text how a group call marks its speakers. */
export const FACETIME_GROUP_TURN_NOTE =
  "When more than one other person is on the call, a caller turn starts with the speaker's name in square brackets. Answer that person, and never read the brackets aloud.";

/**
 * Marks who said a caller turn on a group call: "[Ada] what time is it". A one-to-one call,
 * and a turn nobody clearly led, stay as they were.
 */
export function labelFaceTimeCallerTurn(params: {
  participants?: FaceTimeParticipantTracker;
  text: string;
  startedAtMs: number;
  endedAtMs: number;
}): { text: string; speaker?: FaceTimeSpeaker } {
  if (!params.participants?.isGroup()) {
    return { text: params.text };
  }
  const speaker = params.participants.speakerBetween(params.startedAtMs, params.endedAtMs);
  return speaker ? { text: `[${speaker.label}] ${params.text}`, speaker } : { text: params.text };
}
