import { describe, expect, it } from "vitest";
import { normalizeCompatibilityConfig } from "../doctor-contract-api.js";
import { resolveFaceTimeConfig, validateFaceTimeConfig } from "../src/config.js";

describe("facetime config", () => {
  it("defaults omitted policy to owner without exposing a helper endpoint", () => {
    const config = resolveFaceTimeConfig({ allowedCallers: ["mailto:omar@example.com"] });

    expect(config.allowedCallers).toEqual(["mailto:omar@example.com"]);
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
        resolveFaceTimeConfig({ allowedCallers: ["omar@example.com"], realtime: { toolPolicy } }),
      ).toThrow("realtime.toolPolicy must be one of");
    },
  );

  it("leaves vision and the avatar off unless each is enabled", () => {
    const defaults = resolveFaceTimeConfig({ allowedCallers: ["omar@example.com"] });
    expect(defaults.vision).toEqual({ enabled: false });
    expect(defaults.avatar).toEqual({ enabled: false });
    expect(defaults.callRecords).toEqual({ enabled: false, media: false });

    const enabled = resolveFaceTimeConfig({
      allowedCallers: ["omar@example.com"],
      vision: { enabled: true },
      avatar: { enabled: true },
      callRecords: { enabled: true, media: true },
    });
    expect(enabled.vision.enabled).toBe(true);
    expect(enabled.avatar.enabled).toBe(true);
    expect(enabled.callRecords).toEqual({ enabled: true, media: true });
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

  it("requires at least one allowed caller", () => {
    const validation = validateFaceTimeConfig(resolveFaceTimeConfig({}));
    expect(validation.valid).toBe(false);
    expect(validation.errors.join("\n")).toContain("allowedCallers");
  });

  it("bounds custom model-visible instructions", () => {
    expect(() =>
      resolveFaceTimeConfig({
        allowedCallers: ["omar@example.com"],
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
      allowedCallers: ["owner@example.com", "+12065550123"],
      realtime,
    });
    expect(result.config.commands).toEqual({
      ownerAllowFrom: ["facetime:owner@example.com", "facetime:+12065550123"],
    });
    expect(result.changes).toEqual([
      "Moved plugins.entries.facetime.config.whitelistHandles to plugins.entries.facetime.config.allowedCallers.",
      expect.stringContaining("Added FaceTime callers to commands.ownerAllowFrom"),
      "Removed retired plugins.entries.facetime.config.helperHost.",
      "Removed retired plugins.entries.facetime.config.helperPort.",
      "Removed retired plugins.entries.facetime.config.realtime.brain.",
    ]);
  });

  it("moves ownerHandles and promotes its callers to owners once", () => {
    const first = normalizeCompatibilityConfig({
      cfg: {
        ...wrap({
          ownerHandles: ["MAILTO:Owner@Example.com", "tel:+1 (206) 555-0123", "a@b.c"],
          whitelistHandles: ["retired@example.com"],
        }),
        commands: { ownerAllowFrom: ["discord:123", 456, "facetime:a@b.c"] },
      },
    });
    expect(first.config.plugins?.entries?.facetime?.config).toEqual({
      allowedCallers: ["MAILTO:Owner@Example.com", "tel:+1 (206) 555-0123", "a@b.c"],
    });
    expect(first.config.commands?.ownerAllowFrom).toEqual([
      "discord:123",
      456,
      "facetime:a@b.c",
      "facetime:owner@example.com",
      "facetime:+12065550123",
    ]);
    expect(first.changes).toEqual([
      "Moved plugins.entries.facetime.config.ownerHandles to plugins.entries.facetime.config.allowedCallers.",
      expect.stringContaining("(facetime:owner@example.com, facetime:+12065550123)"),
      "Removed plugins.entries.facetime.config.whitelistHandles; plugins.entries.facetime.config.allowedCallers is authoritative.",
    ]);
    expect(normalizeCompatibilityConfig({ cfg: first.config })).toEqual({
      config: first.config,
      changes: [],
    });

    // The operator then takes owner tools away from every FaceTime caller; Doctor keeps that.
    const edited = structuredClone(first.config);
    edited.commands = { ownerAllowFrom: ["discord:123"] };
    expect(normalizeCompatibilityConfig({ cfg: edited })).toEqual({ config: edited, changes: [] });
  });

  it("never promotes allowedCallers to owners", () => {
    const fresh = wrap({ allowedCallers: ["guest@example.com"] });
    expect(normalizeCompatibilityConfig({ cfg: fresh })).toEqual({ config: fresh, changes: [] });

    const both = normalizeCompatibilityConfig({
      cfg: wrap({ allowedCallers: ["guest@example.com"], ownerHandles: ["old@example.com"] }),
    });
    expect(both.config).toEqual(wrap({ allowedCallers: ["guest@example.com"] }));
    expect(both.changes).toEqual([
      "Removed plugins.entries.facetime.config.ownerHandles; plugins.entries.facetime.config.allowedCallers is authoritative.",
    ]);
  });
});
