import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  runEmbeddedAgent: vi.fn(),
  getSessionEntryAsync: vi.fn(),
  prepareSessionEntryPatch: vi.fn(),
  runWithWorkAdmission: vi.fn(
    async (_admission: unknown, run: (signal: AbortSignal) => Promise<unknown>) =>
      await run(new AbortController().signal),
  ),
}));

// mock-isolation: Agent and model lookup are the host's; the fixture names them without loading it.
vi.mock("openclaw/plugin-sdk/agent-runtime", () => ({
  resolveDefaultAgentId: vi.fn(() => "main"),
  resolveDefaultModelForAgent: vi.fn(({ agentId }: { agentId: string }) => ({
    provider: `${agentId}-provider`,
    model: "the-model",
  })),
}));

import {
  createFaceTimeChainedAgent,
  createHangupMarkerFilter,
  FACETIME_HANGUP_MARKER,
} from "../src/chained-agent.js";
import { resolveFaceTimeConfig } from "../src/config.js";

function agent(voiceAgent: Record<string, unknown> = {}, realtime: Record<string, unknown> = {}) {
  return createFaceTimeChainedAgent({
    config: resolveFaceTimeConfig({
      ownerHandles: ["caller@example.com"],
      realtime: { sessionKey: "agent:bridge:main", ...realtime },
      voice: { mode: "chained", agent: voiceAgent },
    }),
    fullConfig: {} as never,
    runtime: {
      agent: {
        defaults: { provider: "default-provider", model: "default-model" },
        resolveAgentDir: vi.fn(() => "/agents/bridge"),
        resolveAgentWorkspaceDir: vi.fn(() => "/workspace"),
        ensureAgentWorkspace: vi.fn(async () => {}),
        resolveThinkingDefault: vi.fn(() => "off"),
        resolveAgentTimeoutMs: vi.fn(() => 600_000),
        runEmbeddedAgent: mocks.runEmbeddedAgent,
        session: {
          resolveStorePath: vi.fn(() => "/store"),
          runWithWorkAdmission: mocks.runWithWorkAdmission,
          getSessionEntryAsync: mocks.getSessionEntryAsync,
          prepareSessionEntryPatch: mocks.prepareSessionEntryPatch,
        },
      },
    } as never,
    callUUID: "CALL-1",
    senderId: "caller@example.com",
  });
}

type RunParams = {
  onBlockReply: (payload: { text?: string; isReasoning?: boolean; isError?: boolean }) => void;
  [key: string]: unknown;
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getSessionEntryAsync.mockResolvedValue({ sessionId: "session-1" });
  mocks.runEmbeddedAgent.mockResolvedValue({ payloads: [{ text: "Done." }], meta: {} });
});

describe("FaceTime chained agent turn", () => {
  it("runs the caller's words as an ordinary owner turn in the call's own session", async () => {
    const spoken: string[] = [];
    const turn = await agent().run({
      text: "what's on today",
      onText: (text) => spoken.push(text),
    });

    expect(turn).toEqual({ text: "Done.", hangup: false, aborted: false });
    expect(spoken.join("")).toBe("Done.");
    expect(mocks.runEmbeddedAgent).toHaveBeenCalledOnce();
    expect(mocks.runEmbeddedAgent.mock.calls[0]?.[0]).toMatchObject({
      agentId: "bridge",
      sessionId: "session-1",
      sessionKey: "agent:bridge:facetime:call-1",
      sessionPersistence: "durable",
      prompt: "what's on today",
      transcriptPrompt: "what's on today",
      provider: "bridge-provider",
      model: "the-model",
      senderId: "caller@example.com",
      senderIsOwner: true,
      messageProvider: "voice",
    });
    const extraSystemPrompt = mocks.runEmbeddedAgent.mock.calls[0]?.[0].extraSystemPrompt;
    expect(extraSystemPrompt).toContain("FaceTime audio call");
    expect(extraSystemPrompt).toContain(FACETIME_HANGUP_MARKER);
  });

  it("stores nothing here when each turn is sent alone", async () => {
    await agent({ history: "none" }).run({ text: "hello", onText: () => {} });

    expect(mocks.runEmbeddedAgent.mock.calls[0]?.[0].sessionPersistence).toBe("detached");
    // The host runs a detached turn outside the session's queue. Holding the session
    // around it made the turn wait for its own hold, on a real Gateway, for good.
    expect(mocks.runWithWorkAdmission).not.toHaveBeenCalled();
  });

  it("holds the session for a turn that is stored", async () => {
    await agent().run({ text: "hello", onText: () => {} });

    expect(mocks.runWithWorkAdmission).toHaveBeenCalledOnce();
    expect(mocks.runWithWorkAdmission.mock.calls[0]?.[0]).toMatchObject({
      storePath: "/store",
      sessionKey: "agent:bridge:facetime:call-1",
    });
  });

  it("gives up a turn that does not come back when the call ends", async () => {
    mocks.runEmbeddedAgent.mockImplementation(async () => await new Promise(() => {}));
    const ended = new AbortController();
    const running = agent({ history: "none" }).run({
      text: "hello",
      signal: ended.signal,
      onText: () => {},
    });

    ended.abort(new Error("FaceTime call media stopped: call-ended"));

    await expect(running).rejects.toThrow("call media stopped");
  });

  it("caps a turn at five minutes unless the owner sets another limit", async () => {
    await agent().run({ text: "hello", onText: () => {} });
    await agent({ timeoutMs: 45_000 }).run({ text: "hello", onText: () => {} });

    expect(mocks.runEmbeddedAgent.mock.calls[0]?.[0].timeoutMs).toBe(300_000);
    expect(mocks.runEmbeddedAgent.mock.calls[1]?.[0].timeoutMs).toBe(45_000);
  });

  it("uses an explicit session as it is and adds the owner's instructions", async () => {
    const chained = agent({ sessionKey: "agent:main:main", instructions: "Call him Cole." });

    await chained.run({ text: "hello", onText: () => {} });

    expect(chained.sessionKey).toBe("agent:main:main");
    expect(mocks.runEmbeddedAgent.mock.calls[0]?.[0]).toMatchObject({
      agentId: "main",
      sessionKey: "agent:main:main",
    });
    expect(mocks.runEmbeddedAgent.mock.calls[0]?.[0].extraSystemPrompt).toContain("Call him Cole.");
  });

  it("creates the session when the call has none yet", async () => {
    mocks.getSessionEntryAsync.mockResolvedValue(undefined);
    mocks.prepareSessionEntryPatch.mockImplementation(
      async ({ fallbackEntry }: { fallbackEntry: { sessionId: string } }) => fallbackEntry,
    );

    await agent().run({ text: "hello", onText: () => {} });

    expect(mocks.prepareSessionEntryPatch).toHaveBeenCalledOnce();
    expect(mocks.runEmbeddedAgent.mock.calls[0]?.[0].sessionId).toMatch(/^[0-9a-f-]{36}$/u);
  });

  it("hands text over as it is written and does not speak the final reply twice", async () => {
    mocks.runEmbeddedAgent.mockImplementation(async (params: RunParams) => {
      params.onBlockReply({ text: "thinking about it", isReasoning: true });
      params.onBlockReply({ text: "It's sunny." });
      params.onBlockReply({ text: "Seventy degrees." });
      return { payloads: [{ text: "It's sunny.\n\nSeventy degrees. Wear a hat." }], meta: {} };
    });
    const spoken: string[] = [];

    const turn = await agent().run({ text: "weather?", onText: (text) => spoken.push(text) });

    expect(spoken.map((text) => text.trim())).toEqual([
      "It's sunny.",
      "Seventy degrees.",
      "Wear a hat.",
    ]);
    expect(turn.text).toBe("It's sunny. Seventy degrees. Wear a hat.");
  });

  it("fails the turn when the model call failed, which arrives as an error payload", async () => {
    mocks.runEmbeddedAgent.mockResolvedValue({
      payloads: [{ text: "401 from the model provider", isError: true }],
      meta: {},
    });
    const onText = vi.fn();

    await expect(agent().run({ text: "hello", onText })).rejects.toThrow(
      "401 from the model provider",
    );
    expect(onText).not.toHaveBeenCalled();
  });

  it("reports a turn that failed after part of the reply was written", async () => {
    mocks.runEmbeddedAgent.mockImplementation(async (params: RunParams) => {
      params.onBlockReply({ text: "Let me check." });
      return {
        payloads: [{ text: "Let me check." }, { text: "tool backend timed out", isError: true }],
        meta: {},
      };
    });

    await expect(agent().run({ text: "hello", onText: () => {} })).resolves.toEqual({
      text: "Let me check.",
      hangup: false,
      aborted: false,
      error: "tool backend timed out",
    });
  });

  it("never speaks reasoning or a silent reply", async () => {
    mocks.runEmbeddedAgent.mockResolvedValue({
      payloads: [{ text: "internal", isReasoning: true }, { text: "NO_REPLY" }],
      meta: {},
    });
    const onText = vi.fn();

    const turn = await agent().run({ text: "…", onText });

    expect(onText).not.toHaveBeenCalled();
    expect(turn.text).toBe("");
  });

  it("hangs up on the marker without speaking it", async () => {
    mocks.runEmbeddedAgent.mockImplementation(async (params: RunParams) => {
      params.onBlockReply({ text: "Talk soon. [[facetime:" });
      params.onBlockReply({ text: "hangup]]" });
      return { payloads: [{ text: `Talk soon. ${FACETIME_HANGUP_MARKER}` }], meta: {} };
    });
    const spoken: string[] = [];

    const turn = await agent().run({ text: "bye", onText: (text) => spoken.push(text) });

    expect(turn.hangup).toBe(true);
    expect(turn.text).toBe("Talk soon.");
    expect(spoken.join("")).not.toContain("[[");
  });

  it("reports an aborted turn", async () => {
    mocks.runEmbeddedAgent.mockResolvedValue({ payloads: [], meta: { aborted: true } });

    await expect(agent().run({ text: "hello", onText: () => {} })).resolves.toEqual({
      text: "",
      hangup: false,
      aborted: true,
    });
  });
});

describe("FaceTime hangup marker filter", () => {
  it("lets ordinary text through at once, brackets included", () => {
    const out: string[] = [];
    const filter = createHangupMarkerFilter((text) => out.push(text));

    filter.push("The list is [a, b].");

    expect(out).toEqual(["The list is [a, b]."]);
    expect(filter.finish()).toBe(false);
  });

  it("holds back what may be the start of the marker until the next piece settles it", () => {
    const out: string[] = [];
    const filter = createHangupMarkerFilter((text) => out.push(text));

    filter.push("Bye [[face");
    expect(out).toEqual(["Bye "]);
    filter.push("book]] friend");

    expect(out.join("")).toBe("Bye [[facebook]] friend");
    expect(filter.finish()).toBe(false);
  });
});
