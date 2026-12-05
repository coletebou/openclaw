import { describe, expect, it } from "vitest";
import {
  createFaceTimeParticipantTracker,
  normalizeFaceTimeParticipants,
  normalizeFaceTimeParticipantsEvent,
} from "../src/call-participants.js";

const person = (id: string, audioPriority: number, extra: Record<string, unknown> = {}) => ({
  id,
  audio_priority: audioPriority,
  muted: false,
  lightweight: false,
  ...extra,
});

describe("FaceTime participants", () => {
  it("reads the helper's participant list and drops entries it cannot identify", () => {
    expect(
      normalizeFaceTimeParticipants({
        participants: [
          person("42", 7, { handle: "+15550100", name: "Ada Lovelace", muted: true }),
          person("42", 9),
          { handle: "+15550101" },
          person("7", 0, { lightweight: true, local_account_handle: true }),
        ],
        conversation_one_to_one_mode: false,
      }),
    ).toEqual({
      participants: [
        {
          id: "42",
          handle: "+15550100",
          name: "Ada Lovelace",
          audioPriority: 7,
          muted: true,
          lightweight: false,
          localAccount: false,
        },
        { id: "7", audioPriority: 0, muted: false, lightweight: true, localAccount: true },
      ],
      oneToOne: false,
    });
  });

  it("treats a payload without participants as a helper that predates them", () => {
    expect(normalizeFaceTimeParticipants({ call_uuid: "call-1" })).toBeUndefined();
    expect(
      normalizeFaceTimeParticipantsEvent({
        event: "ft-conversation-participants",
        data: { call_uuid: "call-1" },
      }),
    ).toBeUndefined();
    expect(
      normalizeFaceTimeParticipantsEvent({
        event: "ft-call-status-changed",
        data: { call_uuid: "call-1", participants: [] },
      }),
    ).toBeUndefined();
  });

  it("reads the change-only participants event", () => {
    expect(
      normalizeFaceTimeParticipantsEvent({
        event: "ft-conversation-participants",
        data: { call_uuid: "call-1", participants: [person("42", 3)] },
      }),
    ).toEqual({
      callUUID: "call-1",
      snapshot: {
        participants: [
          { id: "42", audioPriority: 3, muted: false, lightweight: false, localAccount: false },
        ],
      },
    });
  });

  it("calls it a group only when more than one other person has joined with media", () => {
    const tracker = createFaceTimeParticipantTracker({ ownerHandles: ["+15550100"] });
    expect(tracker.known()).toBe(false);
    expect(tracker.isGroup()).toBe(false);
    const changes: number[] = [];
    tracker.subscribe(() => changes.push(tracker.joined().length));

    const snapshot = (...participants: unknown[]) =>
      normalizeFaceTimeParticipants({ participants })!;
    expect(tracker.observe(snapshot(person("1", 0, { handle: "+1 (555) 010-0" })))).toBe(true);
    expect(tracker.known()).toBe(true);
    expect(tracker.isGroup()).toBe(false);
    // A watch and the account's own second device are not more people.
    expect(
      tracker.observe(
        snapshot(
          person("1", 4, { handle: "+15550100" }),
          person("2", 0, { lightweight: true }),
          person("3", 0, { local_account_handle: true }),
        ),
      ),
    ).toBe(false);
    expect(tracker.isGroup()).toBe(false);
    expect(tracker.observe(snapshot(person("1", 4, { handle: "+15550100" }), person("4", 0)))).toBe(
      true,
    );
    expect(tracker.isGroup()).toBe(true);
    expect(tracker.observe(snapshot(person("1", 9, { handle: "+15550100" }), person("4", 2)))).toBe(
      false,
    );
    expect(tracker.observe(snapshot(person("1", 0, { handle: "+15550100" })))).toBe(true);
    expect(tracker.isGroup()).toBe(false);
    expect(changes).toEqual([1, 2, 1]);
  });

  it("labels a participant without ever giving out a whole handle", () => {
    const tracker = createFaceTimeParticipantTracker({
      ownerHandles: ["+15550100"],
      names: { "+1 555 0100": "Cole" },
    });
    const [owner, contact, phone, email, nobody] = normalizeFaceTimeParticipants({
      participants: [
        person("1", 0, { handle: "tel:+15550100", name: "Card Name" }),
        person("2", 0, { handle: "+15550101", name: "Ada Lovelace" }),
        person("3", 0, { handle: "+15550102" }),
        person("4", 0, { handle: "Grace@Example.com" }),
        person("5", 0),
      ],
    })!.participants;
    expect(tracker.label(owner!)).toBe("Cole");
    expect(tracker.isOwner(owner!)).toBe(true);
    expect(tracker.label(contact!)).toBe("Ada Lovelace");
    expect(tracker.isOwner(contact!)).toBe(false);
    expect(tracker.label(phone!)).toBe("caller ending 0102");
    expect(tracker.label(email!)).toBe("someone at example.com");
    expect(tracker.label(nobody!)).toBe("an unnamed caller");
  });

  it("names the participant whose audio priority led while the caller spoke", () => {
    let nowMs = 0;
    const tracker = createFaceTimeParticipantTracker({
      ownerHandles: ["+15550100"],
      now: () => nowMs,
    });
    const report = (atMs: number, ada: number, grace: number) => {
      nowMs = atMs;
      tracker.observe(
        normalizeFaceTimeParticipants({
          participants: [
            person("1", ada, { handle: "+15550100", name: "Ada" }),
            person("2", grace, { handle: "+15550101", name: "Grace" }),
          ],
        })!,
      );
    };
    report(0, 0, 0);
    report(1_000, 8, 0);
    report(3_000, 0, 0);
    report(5_000, 0, 6);
    report(7_000, 0, 0);
    report(9_000, 5, 5);
    report(11_000, 0, 0);
    nowMs = 20_000;

    expect(tracker.speakerBetween(1_000, 3_000)).toMatchObject({
      label: "Ada",
      owner: true,
      share: 1,
    });
    expect(tracker.speakerBetween(5_000, 7_000)).toMatchObject({ label: "Grace", owner: false });
    // Both at once, and nobody at all, are not one speaker.
    expect(tracker.speakerBetween(9_200, 10_000)).toBeUndefined();
    expect(tracker.speakerBetween(12_000, 13_000)).toBeUndefined();
    // Ada for two seconds and Grace for half of one is still Ada.
    expect(tracker.speakerBetween(1_000, 4_900)?.label).toBe("Ada");
  });

  it("credits the only other person on a one-to-one call without any priority", () => {
    const tracker = createFaceTimeParticipantTracker({ ownerHandles: ["+15550100"] });
    tracker.observe(
      normalizeFaceTimeParticipants({ participants: [{ id: "1", handle: "+15550100" }] })!,
    );
    expect(tracker.speakerBetween(0, 1_000)).toMatchObject({
      label: "caller ending 0100",
      owner: true,
      share: 1,
    });
  });

  it("forgets priority older than the history it keeps", () => {
    let nowMs = 0;
    const tracker = createFaceTimeParticipantTracker({ ownerHandles: [], now: () => nowMs });
    const report = (atMs: number, first: number, second: number) => {
      nowMs = atMs;
      tracker.observe(
        normalizeFaceTimeParticipants({ participants: [person("1", first), person("2", second)] })!,
      );
    };
    report(0, 9, 0);
    report(1_000, 0, 0);
    report(200_000, 0, 0);
    report(200_250, 0, 0);
    expect(tracker.speakerBetween(0, 1_000)).toBeUndefined();
  });
});
