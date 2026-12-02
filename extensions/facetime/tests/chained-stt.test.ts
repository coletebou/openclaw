import { existsSync, readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getProvider: vi.fn(),
  session: {
    connect: vi.fn(async () => {}),
    sendAudio: vi.fn(),
    close: vi.fn(),
    isConnected: vi.fn(() => true),
  },
}));

// mock-isolation: The provider registry is the host's; the fixture supplies one provider.
vi.mock("openclaw/plugin-sdk/realtime-transcription", () => ({
  getRealtimeTranscriptionProvider: mocks.getProvider,
}));

import {
  createFaceTimeTranscriber,
  openFaceTimeTranscriptionStream,
  pcm16ToWav,
} from "../src/chained-stt.js";
import { resolveFaceTimeConfig } from "../src/config.js";
import { pcm } from "./chained-voice.test-support.js";

const config = (stt: Record<string, unknown>) =>
  resolveFaceTimeConfig({ ownerHandles: ["caller@example.com"], voice: { mode: "chained", stt } });

function transcriber(stt: Record<string, unknown>, runtime: Record<string, unknown> = {}) {
  return createFaceTimeTranscriber({
    config: config(stt),
    fullConfig: {} as never,
    runtime: runtime as never,
    agentId: "main",
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.session.isConnected.mockReturnValue(true);
});
afterEach(() => vi.unstubAllGlobals());

describe("FaceTime chained local transcriber", () => {
  it("writes a turn as a 16 kHz mono WAV", () => {
    const wav = pcm16ToWav(Buffer.alloc(32_000), 16_000);

    expect(wav.toString("ascii", 0, 4)).toBe("RIFF");
    expect(wav.toString("ascii", 8, 16)).toBe("WAVEfmt ");
    expect(wav.readUInt16LE(22)).toBe(1);
    expect(wav.readUInt32LE(24)).toBe(16_000);
    expect(wav.readUInt16LE(34)).toBe(16);
    expect(wav.readUInt32LE(40)).toBe(32_000);
    expect(wav.byteLength).toBe(44 + 32_000);
  });

  it("runs the configured command on the turn's file and returns what it prints", async () => {
    let seen: { argv: string[]; header: string; samples: number } | undefined;
    const runCommandWithTimeout = vi.fn(async (argv: string[], _options?: unknown) => {
      const file = readFileSync(argv[3] ?? "");
      seen = { argv, header: file.toString("ascii", 0, 4), samples: (file.byteLength - 44) / 2 };
      return { code: 0, stdout: "  Hello\n there.\n", stderr: "" };
    });
    const local = await transcriber(
      { local: { backend: "command", command: ["whisper-cli", "-m", "base.bin", "{input}"] } },
      { system: { runCommandWithTimeout } },
    );

    await expect(local.transcribe(pcm(1_000))).resolves.toBe("Hello there.");

    expect(local.label).toBe("local:command whisper-cli");
    expect(seen?.argv.slice(0, 3)).toEqual(["whisper-cli", "-m", "base.bin"]);
    expect(seen?.header).toBe("RIFF");
    // One second of the call's 24 kHz audio is 16 000 samples for the transcriber.
    expect(seen?.samples).toBe(16_000);
    expect(runCommandWithTimeout.mock.calls[0]?.[1]).toEqual({ timeoutMs: 30_000 });
    // The turn's audio does not outlive the transcription.
    expect(existsSync(seen?.argv[3] ?? "")).toBe(false);
  });

  it("keeps a failed turn on this Mac unless the host's transcription was asked for", async () => {
    // The host's transcription may be a hosted model, and a local backend may be a choice
    // to keep the caller's audio here.
    const transcribeAudioFile = vi.fn();
    const local = await transcriber(
      { local: { backend: "command", command: ["stt", "{input}"] } },
      {
        system: {
          runCommandWithTimeout: vi.fn(async () => ({ code: 3, stdout: "", stderr: "no model" })),
        },
        mediaUnderstanding: { transcribeAudioFile },
      },
    );

    await expect(local.transcribe(pcm(500))).rejects.toThrow("exited 3: no model");
    expect(transcribeAudioFile).not.toHaveBeenCalled();
  });

  it("transcribes the turn with the host when the backend fails and that was asked for", async () => {
    // A model server that is down, or a command that breaks, then does not leave the call deaf.
    const onFallback = vi.fn();
    const transcribeAudioFile = vi.fn(async () => ({ text: "From the host." }));
    const local = await createFaceTimeTranscriber({
      config: config({
        local: { backend: "command", command: ["stt", "{input}"], fallback: "media" },
      }),
      fullConfig: {} as never,
      runtime: {
        system: {
          runCommandWithTimeout: vi.fn(async () => ({ code: 3, stdout: "", stderr: "no model" })),
        },
        mediaUnderstanding: { transcribeAudioFile },
      } as never,
      agentId: "main",
      onFallback,
    });

    await expect(local.transcribe(pcm(500))).resolves.toBe("From the host.");

    expect(onFallback).toHaveBeenCalledOnce();
    expect(onFallback.mock.calls[0]?.[0].message).toContain("exited 3: no model");
  });

  it("fails the turn when the host cannot transcribe it either", async () => {
    const local = await transcriber(
      { local: { backend: "command", command: ["stt", "{input}"], fallback: "media" } },
      {
        system: {
          runCommandWithTimeout: vi.fn(async () => ({ code: 3, stdout: "", stderr: "no model" })),
        },
        mediaUnderstanding: {
          transcribeAudioFile: vi.fn(async () => {
            throw new Error("no audio model is configured");
          }),
        },
      },
    );

    await expect(local.transcribe(pcm(500))).rejects.toThrow("no audio model is configured");
  });

  it("does not fall back for a turn the call no longer wants", async () => {
    const ended = new AbortController();
    const transcribeAudioFile = vi.fn();
    const local = await transcriber(
      { local: { backend: "command", command: ["stt", "{input}"], fallback: "media" } },
      {
        system: {
          runCommandWithTimeout: vi.fn(async () => {
            ended.abort();
            throw new Error("killed");
          }),
        },
        mediaUnderstanding: { transcribeAudioFile },
      },
    );

    await expect(local.transcribe(pcm(500), ended.signal)).rejects.toThrow("killed");
    expect(transcribeAudioFile).not.toHaveBeenCalled();
  });

  it("posts the turn to an OpenAI-compatible endpoint on this Mac", async () => {
    const fetchMock = vi.fn(
      async (_url: string | URL | Request, _init?: RequestInit) =>
        new Response(JSON.stringify({ text: " Turn it up. " }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const local = await transcriber({
      local: {
        backend: "http",
        baseUrl: "http://127.0.0.1:8090/v1/",
        model: "parakeet-tdt-0.6b-v2",
        apiKey: "local-key",
      },
    });

    await expect(local.transcribe(pcm(1_000))).resolves.toBe("Turn it up.");

    expect(local.label).toBe("local:http parakeet-tdt-0.6b-v2");
    expect(fetchMock).toHaveBeenCalledOnce();
    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(String(url)).toBe("http://127.0.0.1:8090/v1/audio/transcriptions");
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer local-key");
    const form = init?.body as FormData;
    expect(form.get("model")).toBe("parakeet-tdt-0.6b-v2");
    expect((form.get("file") as File).size).toBe(44 + 32_000);
  });

  it("uses the host's own audio transcription by default", async () => {
    const transcribeAudioFile = vi.fn(async () => ({ text: " From the host. " }));
    const local = await transcriber({}, { mediaUnderstanding: { transcribeAudioFile } });

    await expect(local.transcribe(pcm(500))).resolves.toBe("From the host.");

    expect(local.label).toBe("local:media");
    expect(transcribeAudioFile).toHaveBeenCalledWith(
      expect.objectContaining({ agentId: "main", mime: "audio/wav" }),
    );
  });
});

describe("FaceTime chained transcription stream", () => {
  const provider = (overrides: Record<string, unknown> = {}) => ({
    id: "deepgram",
    isConfigured: vi.fn(({ providerConfig }) => Boolean(providerConfig.apiKey)),
    createSession: vi.fn(() => mocks.session),
    ...overrides,
  });

  it("opens the named provider and sends it mu-law at 8 kHz", async () => {
    const deepgram = provider();
    mocks.getProvider.mockReturnValue(deepgram);
    const onTranscript = vi.fn();

    const stream = await openFaceTimeTranscriptionStream({
      config: config({
        provider: "deepgram",
        providers: { deepgram: { apiKey: "key", model: "nova" } },
      }),
      fullConfig: {} as never,
      onTranscript,
      onError: vi.fn(),
    });
    await stream.connect();
    stream.sendAudio(pcm(20));

    expect(mocks.getProvider).toHaveBeenCalledWith("deepgram", {});
    expect(deepgram.createSession).toHaveBeenCalledWith(
      expect.objectContaining({ providerConfig: { apiKey: "key", model: "nova" }, onTranscript }),
    );
    expect(stream.label).toBe("deepgram (mulaw-8k)");
    // 20 ms: 480 samples of PCM16 at 24 kHz become 160 bytes of mu-law at 8 kHz.
    expect(mocks.session.sendAudio.mock.calls[0]?.[0].byteLength).toBe(160);

    stream.close();
    expect(mocks.session.close).toHaveBeenCalledOnce();
  });

  it("sends the call's own PCM when asked to, and nothing while disconnected", async () => {
    mocks.getProvider.mockReturnValue(provider());
    const stream = await openFaceTimeTranscriptionStream({
      config: config({
        provider: "deepgram",
        audioFormat: "pcm16-24k",
        providers: { deepgram: { apiKey: "key" } },
      }),
      fullConfig: {} as never,
      onTranscript: vi.fn(),
      onError: vi.fn(),
    });

    stream.sendAudio(pcm(20));
    expect(mocks.session.sendAudio.mock.calls[0]?.[0].byteLength).toBe(960);

    mocks.session.isConnected.mockReturnValue(false);
    stream.sendAudio(pcm(20));
    expect(mocks.session.sendAudio).toHaveBeenCalledOnce();
  });

  it.each([
    ["an unknown provider", undefined, 'neither "local" nor a registered'],
    ["a provider with no key", provider(), "is not configured"],
  ])("refuses %s", async (_name, registered, message) => {
    mocks.getProvider.mockReturnValue(registered);

    await expect(
      openFaceTimeTranscriptionStream({
        config: config({ provider: "deepgram" }),
        fullConfig: {} as never,
        onTranscript: vi.fn(),
        onError: vi.fn(),
      }),
    ).rejects.toThrow(message);
  });
});
