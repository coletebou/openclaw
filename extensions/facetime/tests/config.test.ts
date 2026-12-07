import { describe, expect, it } from "vitest";
import { normalizeCompatibilityConfig } from "../doctor-contract-api.js";
import { resolveFaceTimeConfig, validateFaceTimeConfig } from "../src/config.js";

it("opts into local helper verification only with an exact Apple team ID", () => {
  expect(resolveFaceTimeConfig({}).helper.trustedTeamId).toBeUndefined();
  expect(
    resolveFaceTimeConfig({ helper: { trustedTeamId: "ABCDE12345" } }).helper.trustedTeamId,
  ).toBe("ABCDE12345");
  for (const trustedTeamId of ["", "abcde12345", "ABCDE1234", "ABCDE12345\n", 1234567890, null]) {
    expect(() => resolveFaceTimeConfig({ helper: { trustedTeamId } })).toThrow(
      "helper.trustedTeamId must be 10 uppercase alphanumeric characters",
    );
  }
});

describe("facetime config", () => {
  it("defaults omitted policy to owner without exposing a helper endpoint", () => {
    const config = resolveFaceTimeConfig({ ownerHandles: ["mailto:omar@example.com"] });

    expect(config.ownerHandles).toEqual(["mailto:omar@example.com"]);
    expect(config.realtime.toolPolicy).toBe("owner");
    expect(config.realtime).toMatchObject({
      provider: undefined,
      model: undefined,
      voice: undefined,
    });
    expect("helperHost" in config).toBe(false);
    expect("helperPort" in config).toBe(false);
  });

  it.each(["administrator", null])(
    "rejects explicit invalid tool policy %j instead of upgrading authority",
    (toolPolicy) => {
      expect(() =>
        resolveFaceTimeConfig({ ownerHandles: ["omar@example.com"], realtime: { toolPolicy } }),
      ).toThrow("realtime.toolPolicy must be one of");
    },
  );

  it("leaves interruption to the provider unless realtime.interruption is set", () => {
    const owner = { ownerHandles: ["omar@example.com"] };
    expect(resolveFaceTimeConfig(owner).realtime.interruption).toBeUndefined();
    expect(resolveFaceTimeConfig({ ...owner, realtime: {} }).realtime.interruption).toBeUndefined();
    expect(
      resolveFaceTimeConfig({ ...owner, realtime: { interruption: {} } }).realtime.interruption,
    ).toEqual({ holdMs: 0, groupHoldMs: 1_500, words: undefined });
    expect(
      resolveFaceTimeConfig({
        ...owner,
        realtime: {
          interruption: { holdMs: 250, groupHoldMs: 0, words: [" Lux ", "hold on", ""] },
        },
      }).realtime.interruption,
    ).toEqual({ holdMs: 250, groupHoldMs: 0, words: ["Lux", "hold on"] });
  });

  it("reads character voices by name and refuses one without settings", () => {
    const owner = { ownerHandles: ["omar@example.com"] };
    expect(resolveFaceTimeConfig(owner).realtime.characterVoices).toEqual({});
    expect(
      resolveFaceTimeConfig({
        ...owner,
        realtime: {
          characterVoices: { " mouse ": { provider: "elevenlabs" }, " ": { provider: "openai" } },
        },
      }).realtime.characterVoices,
    ).toEqual({ mouse: { provider: "elevenlabs" } });
    expect(() =>
      resolveFaceTimeConfig({ ...owner, realtime: { characterVoices: { mouse: {} } } }),
    ).toThrow("realtime.characterVoices.mouse must be text-to-speech settings");
  });

  it.each([
    [
      { holdMs: -1 },
      "realtime.interruption.holdMs must be a whole number of milliseconds from 0 to 60000",
    ],
    [
      { holdMs: 1.5 },
      "realtime.interruption.holdMs must be a whole number of milliseconds from 0 to 60000",
    ],
    [
      { groupHoldMs: "1500" },
      "realtime.interruption.groupHoldMs must be a whole number of milliseconds from 0 to 60000",
    ],
    [
      { groupHoldMs: 60_001 },
      "realtime.interruption.groupHoldMs must be a whole number of milliseconds from 0 to 60000",
    ],
    [{ words: "stop" }, "realtime.interruption.words must be a list of words or phrases"],
    [true, "realtime.interruption must be an object"],
    [["stop"], "realtime.interruption must be an object"],
  ])("rejects the interruption setting %j", (interruption, message) => {
    expect(() =>
      resolveFaceTimeConfig({ ownerHandles: ["omar@example.com"], realtime: { interruption } }),
    ).toThrow(message);
  });

  it("keeps participant names by handle and drops empty ones", () => {
    expect(resolveFaceTimeConfig({ ownerHandles: ["omar@example.com"] }).participants).toEqual({
      names: {},
    });
    expect(
      resolveFaceTimeConfig({
        ownerHandles: ["omar@example.com"],
        participants: { names: { " +15550100 ": " Omar ", "+15550101": "", "+15550102": 7 } },
      }).participants,
    ).toEqual({ names: { "+15550100": "Omar" } });
  });

  it("leaves vision and the avatar off unless each is enabled", () => {
    const defaults = resolveFaceTimeConfig({ ownerHandles: ["omar@example.com"] });
    expect(defaults.vision).toEqual({ enabled: false });
    expect(defaults.avatar).toEqual({ enabled: false });
    expect(defaults.callRecords).toEqual({ enabled: false, media: false });

    const enabled = resolveFaceTimeConfig({
      ownerHandles: ["omar@example.com"],
      vision: { enabled: true },
      avatar: { enabled: true },
      callRecords: { enabled: true, media: true },
    });
    expect(enabled.vision.enabled).toBe(true);
    expect(enabled.avatar.enabled).toBe(true);
    expect(enabled.callRecords).toEqual({ enabled: true, media: true });
  });

  it("leaves canvas network endpoints unset by default", () => {
    const { canvas } = resolveFaceTimeConfig({ canvas: { enabled: true } });
    expect(canvas.gateway).toMatchObject({ enabled: false, url: undefined });
    expect(canvas.ingress).toMatchObject({
      enabled: false,
      host: undefined,
      allowPeers: undefined,
    });
  });

  it.each([
    [
      { gateway: { enabled: true } },
      "canvas.gateway.url is required when canvas.gateway.enabled is true",
    ],
    [
      { ingress: { enabled: true, allowPeers: ["192.0.2.10"] } },
      "canvas.ingress.host is required when canvas.ingress.enabled is true",
    ],
    [
      { ingress: { enabled: true, host: "192.0.2.20" } },
      "canvas.ingress.allowPeers must contain at least one IP address when canvas.ingress.enabled is true",
    ],
    [
      { ingress: { enabled: true, host: "192.0.2.20", allowPeers: [] } },
      "canvas.ingress.allowPeers must contain at least one IP address when canvas.ingress.enabled is true",
    ],
  ])("rejects enabled canvas networking without the required settings in %j", (canvas, error) => {
    expect(() => resolveFaceTimeConfig({ canvas })).toThrow(error);
  });

  it("keeps realtime as the voice mode and gives the chained stages working defaults", () => {
    const { voice } = resolveFaceTimeConfig({ ownerHandles: ["omar@example.com"] });

    expect(voice.mode).toBe("realtime");
    expect(voice.bargeIn).toBe(true);
    expect(voice.greeting).toBe("Hey, I'm here.");
    expect(voice.stt).toMatchObject({
      provider: "local",
      audioFormat: "mulaw-8k",
      providers: {},
      silenceMs: 900,
      minSpeechMs: 250,
      maxUtteranceMs: 30_000,
      resumeMs: 600,
      speechThresholdDbfs: -34,
    });
    expect(voice.stt.local).toMatchObject({
      backend: "media",
      fallback: "none",
      command: [],
      timeoutMs: 30_000,
    });
    expect(voice.agent).toEqual({
      sessionKey: undefined,
      history: "call",
      instructions: undefined,
      timeoutMs: undefined,
    });
    expect(voice.tts).toEqual({});
  });

  it("reads each chained stage's settings", () => {
    const { voice } = resolveFaceTimeConfig({
      ownerHandles: ["omar@example.com"],
      voice: {
        mode: "chained",
        bargeIn: false,
        greeting: "",
        stt: {
          provider: "local",
          silenceMs: 1_200,
          speechThresholdDbfs: -26,
          local: { backend: "http", baseUrl: "http://127.0.0.1:8090/v1", model: "parakeet" },
        },
        agent: { sessionKey: "agent:main:main", history: "none", instructions: "Be brief." },
        tts: { provider: "elevenlabs", providers: { elevenlabs: { voiceId: "abc" } } },
      },
    });

    expect(voice).toMatchObject({ mode: "chained", bargeIn: false, greeting: "" });
    expect(voice.stt).toMatchObject({ silenceMs: 1_200, speechThresholdDbfs: -26 });
    expect(voice.stt.local).toMatchObject({
      backend: "http",
      baseUrl: "http://127.0.0.1:8090/v1",
      model: "parakeet",
    });
    expect(voice.agent).toMatchObject({
      sessionKey: "agent:main:main",
      history: "none",
      instructions: "Be brief.",
    });
    expect(voice.tts).toEqual({
      provider: "elevenlabs",
      providers: { elevenlabs: { voiceId: "abc" } },
    });
  });

  it.each([
    [{ mode: "duplex" }, "voice.mode must be one of realtime, chained"],
    [{ stt: { audioFormat: "opus" } }, "voice.stt.audioFormat must be one of"],
    [{ stt: { silenceMs: 50 } }, "voice.stt.silenceMs must be a number from 200 to 5000"],
    [{ stt: { speechThresholdDbfs: 3 } }, "voice.stt.speechThresholdDbfs must be a number"],
    [{ stt: { local: { backend: "http" } } }, "voice.stt.local.baseUrl is required"],
    [
      { stt: { local: { fallback: "cloud" } } },
      "voice.stt.local.fallback must be one of none, media",
    ],
    [
      { stt: { local: { backend: "command", command: ["whisper-cli"] } } },
      "must be a command line that contains {input}",
    ],
    [{ agent: { history: "all" } }, "voice.agent.history must be one of call, none"],
    [{ agent: { instructions: "x".repeat(4_001) } }, "must not exceed 4000 characters"],
  ])("rejects the invalid voice setting %j", (voice, message) => {
    expect(() => resolveFaceTimeConfig({ ownerHandles: ["omar@example.com"], voice })).toThrow(
      message,
    );
  });

  it("requires at least one owner handle", () => {
    const validation = validateFaceTimeConfig(resolveFaceTimeConfig({}));
    expect(validation.valid).toBe(false);
    expect(validation.errors.join("\n")).toContain("ownerHandles");
  });

  it("bounds custom model-visible instructions", () => {
    expect(() =>
      resolveFaceTimeConfig({
        ownerHandles: ["omar@example.com"],
        realtime: { instructions: "x".repeat(4_001) },
      }),
    ).toThrow("must not exceed 4000 characters");
  });
});

describe("FaceTime doctor config compatibility", () => {
  const wrap = (config: Record<string, unknown>) => ({
    plugins: { entries: { facetime: { enabled: true, config } } },
  });

  it("migrates the deployed legacy config without mutating the input", () => {
    const realtime = {
      provider: "openai",
      model: "gpt-realtime-2.1",
      sessionKey: "main",
      toolPolicy: "owner",
      voice: "marin",
    };
    const cfg = wrap({
      enabled: true,
      helperHost: "127.0.0.1",
      helperPort: 45670,
      whitelistHandles: ["owner@example.com", "+12065550123"],
      realtime: { ...realtime, brain: "agent-consult" },
    });
    const result = normalizeCompatibilityConfig({ cfg });
    expect(result.config).not.toBe(cfg);
    expect(cfg.plugins.entries.facetime.config).toHaveProperty("helperHost");
    expect(result.config.plugins?.entries?.facetime?.config).toEqual({
      enabled: true,
      ownerHandles: ["owner@example.com", "+12065550123"],
      realtime,
    });
    expect(result.changes).toEqual([
      "Moved plugins.entries.facetime.config.whitelistHandles to plugins.entries.facetime.config.ownerHandles.",
      "Removed retired plugins.entries.facetime.config.helperHost.",
      "Removed retired plugins.entries.facetime.config.helperPort.",
      "Removed retired plugins.entries.facetime.config.realtime.brain.",
    ]);
  });

  it("keeps canonical owner handles authoritative and is idempotent", () => {
    const first = normalizeCompatibilityConfig({
      cfg: wrap({
        ownerHandles: ["current@example.com"],
        whitelistHandles: ["retired@example.com"],
      }),
    });
    expect(first.config.plugins?.entries?.facetime?.config).toEqual({
      ownerHandles: ["current@example.com"],
    });
    expect(first.changes).toEqual([
      "Removed plugins.entries.facetime.config.whitelistHandles; plugins.entries.facetime.config.ownerHandles is authoritative.",
    ]);
    expect(normalizeCompatibilityConfig({ cfg: first.config })).toEqual({
      config: first.config,
      changes: [],
    });
  });
});
