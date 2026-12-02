import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  transcribe: vi.fn(),
  synthesize: vi.fn(),
  createSynthesizer: vi.fn(),
  agentRun: vi.fn(),
  resolveProvider: vi.fn(),
  stream: { label: "deepgram (mulaw-8k)", connect: vi.fn(), sendAudio: vi.fn(), close: vi.fn() },
  streamParams: undefined as undefined | { onTranscript(text: string): void },
}));

// mock-isolation: The probe's own job is the order and the report; each stage has its own test.
vi.mock("../src/chained-stt.js", () => ({
  createFaceTimeTranscriber: vi.fn(async () => ({
    label: "local:http parakeet",
    transcribe: mocks.transcribe,
  })),
  resolveFaceTimeTranscriptionProvider: mocks.resolveProvider,
  openFaceTimeTranscriptionStream: vi.fn(async (params) => {
    mocks.streamParams = params;
    return mocks.stream;
  }),
}));
vi.mock("../src/chained-tts.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/chained-tts.js")>()),
  createFaceTimeSpeechSynthesizer: mocks.createSynthesizer,
}));
vi.mock("../src/chained-agent.js", () => ({
  createFaceTimeChainedAgent: vi.fn(() => ({
    agentId: "bridge",
    sessionKey: "agent:bridge:facetime:probe",
    run: mocks.agentRun,
  })),
}));

import { describeFaceTimeChainedStages, probeFaceTimeChainedVoice } from "../src/chained-probe.js";
import { resolveFaceTimeConfig } from "../src/config.js";
import { pcm } from "./chained-voice.test-support.js";

const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
const prepareTtsRequest = vi.fn(async ({ override }: { override?: unknown }) => ({
  cfg: { tts: override },
}));
const params = (voice: Record<string, unknown> = {}) => ({
  config: resolveFaceTimeConfig({
    ownerHandles: ["caller@example.com"],
    realtime: { sessionKey: "agent:bridge:main" },
    voice: { mode: "chained", ...voice },
  }),
  fullConfig: {} as never,
  runtime: { tts: { prepareTtsRequest } } as never,
  logger,
});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.streamParams = undefined;
  mocks.transcribe.mockResolvedValue("Testing the call voice. One, two, three.");
  mocks.synthesize.mockResolvedValue({ pcm: pcm(1_500), provider: "elevenlabs" });
  mocks.createSynthesizer.mockResolvedValue({ synthesize: mocks.synthesize });
  mocks.agentRun.mockImplementation(async (turn: { onText(text: string): void }) => {
    turn.onText("Loud and clear.");
    return { text: "Loud and clear.", hangup: false, aborted: false };
  });
  mocks.resolveProvider.mockResolvedValue({ label: "deepgram (mulaw-8k)" });
});

describe("FaceTime chained voice probe", () => {
  it("names the stages a call would use, for preflight", async () => {
    await expect(
      describeFaceTimeChainedStages(params({ tts: { provider: "elevenlabs" } })),
    ).resolves.toBe("stt=local:http parakeet agent=bridge tts=elevenlabs");
    await expect(
      describeFaceTimeChainedStages(params({ stt: { provider: "deepgram" } })),
    ).resolves.toBe("stt=deepgram (mulaw-8k) agent=bridge tts=host default");
  });

  it("fails preflight with the stage's own reason", async () => {
    mocks.resolveProvider.mockRejectedValue(new Error("deepgram is not configured"));

    await expect(
      describeFaceTimeChainedStages(params({ stt: { provider: "deepgram" } })),
    ).rejects.toThrow("deepgram is not configured");
  });

  it("speaks a sentence and transcribes it, without bothering the agent", async () => {
    const result = await probeFaceTimeChainedVoice(params());

    expect(result.ok).toBe(true);
    expect(result.stages.tts).toMatchObject({ ok: true, provider: "elevenlabs", audioMs: 1_500 });
    expect(result.stages.stt).toMatchObject({
      ok: true,
      stage: "local:http parakeet",
      text: "Testing the call voice. One, two, three.",
    });
    expect(mocks.transcribe.mock.calls[0]?.[0].byteLength).toBe(1_500 * 48);
    expect(result.stages.agent).toBeUndefined();
    expect(mocks.agentRun).not.toHaveBeenCalled();
  });

  it("sends the agent a real turn only when asked, and reports the reply and its timing", async () => {
    const result = await probeFaceTimeChainedVoice({
      ...params(),
      agent: true,
      say: "Can you hear me?",
    });

    expect(mocks.agentRun.mock.calls[0]?.[0].text).toBe("Can you hear me?");
    expect(result.stages.agent).toMatchObject({
      ok: true,
      session: "agent:bridge:facetime:probe",
      sent: "Can you hear me?",
      reply: "Loud and clear.",
    });
    expect(result.stages.replyTts).toMatchObject({ ok: true, chars: 15 });
    expect(mocks.synthesize).toHaveBeenLastCalledWith("Loud and clear.");
  });

  it("plays the sentence into a transcription provider and waits for its transcript", async () => {
    mocks.synthesize.mockResolvedValue({ pcm: pcm(100), provider: "openai" });
    const probing = probeFaceTimeChainedVoice(params({ stt: { provider: "deepgram" } }));

    await vi.waitFor(() => expect(mocks.stream.sendAudio).toHaveBeenCalled());
    mocks.streamParams?.onTranscript("Testing the call voice.");
    const result = await probing;

    expect(result.stages.stt).toMatchObject({ ok: true, stage: "deepgram" });
    expect(mocks.stream.close).toHaveBeenCalledOnce();
  });

  it("reports the stage that failed and carries on to none that depend on it", async () => {
    mocks.synthesize.mockRejectedValue(new Error("quota exceeded"));

    const result = await probeFaceTimeChainedVoice(params());

    expect(result.ok).toBe(false);
    expect(result.stages.tts).toMatchObject({ ok: false, error: "quota exceeded" });
    expect(result.stages.stt).toBeUndefined();
  });
});
