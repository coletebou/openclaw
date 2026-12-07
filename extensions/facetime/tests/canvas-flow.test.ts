import { EventEmitter, once } from "node:events";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { useAutoCleanupTempDirTracker } from "openclaw/plugin-sdk/test-env";
import { rawDataToString } from "openclaw/plugin-sdk/webhook-ingress";
import { WebSocket, WebSocketServer } from "openclaw/plugin-sdk/websocket-runtime";
import { afterEach, expect, it, vi } from "vitest";
import { createFaceTimeAvatarFeed } from "../src/avatar-feed.js";
import { createFaceTimeParticipantTracker } from "../src/call-participants.js";
import { createFaceTimeCanvasHub } from "../src/canvas-hub.js";
import { FACETIME_CANVAS_WS } from "../src/canvas-stage.js";
import { resolveFaceTimeConfig } from "../src/config.js";
import {
  mocks,
  resetTalkDriverMocks,
  startParams,
  startReadyFaceTimeTalkDriver,
} from "./talk-driver.test-support.js";

const spawnRenderer = vi.hoisted(() => ({ start: vi.fn() }));
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, spawn: spawnRenderer.start };
});
const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const pluginRoot = fileURLToPath(new URL("../", import.meta.url));
const owner = "owner@example.test";
const viewerSockets = new Set<WebSocket>();
const servers = new Set<Server>();
const closeFixtures: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  try {
    for (const close of closeFixtures.splice(0).toReversed()) {
      await close();
    }
  } finally {
    for (const socket of viewerSockets) {
      socket.terminate();
    }
    viewerSockets.clear();
    await Promise.all(
      [...servers].map(
        (server) =>
          new Promise<void>((done) => {
            server.close(() => done());
            server.closeAllConnections();
          }),
      ),
    );
    servers.clear();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  }
});

async function listen(server: Server) {
  servers.add(server);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return (server.address() as AddressInfo).port;
}

function watch(url: URL) {
  const socket = new WebSocket(url);
  viewerSockets.add(socket);
  const frames: Record<string, unknown>[] = [];
  socket.on("message", (data) => frames.push(JSON.parse(rawDataToString(data))));
  const next = async (type: string, match: Record<string, unknown> = {}) => {
    const cursor = frames.length;
    await vi.waitFor(
      () =>
        expect(frames.slice(cursor)).toEqual(
          expect.arrayContaining([expect.objectContaining({ type, ...match })]),
        ),
      { interval: 5 },
    );
  };
  return { socket, frames, next };
}

function participant(handle: string) {
  return { id: handle, handle, muted: false, lightweight: false, localAccount: false };
}

it("shares redacted canvas and progress with unknown and group rosters, and pauses on request", async () => {
  resetTalkDriverMocks();
  vi.stubEnv("OPENCLAW_STATE_DIR", tempDirs.make("canvas-device-"));
  vi.stubEnv("FACETIME_CANVAS_GATEWAY_TOKEN", "fixture-device-token");
  vi.stubEnv("FACETIME_CANVAS_TOKEN", "fixture-ingress-token");
  const clock = vi.spyOn(Date, "now");
  const start = 1_800_000_000_000;
  clock.mockReturnValue(start);

  const gatewayServer = createServer();
  const gatewayPort = await listen(gatewayServer);
  const gateway = new WebSocketServer({ server: gatewayServer });
  closeFixtures.push(() => {
    for (const socket of gateway.clients) {
      socket.terminate();
    }
    gateway.close();
  });
  let gatewaySocket: WebSocket | undefined;
  let subscriptionCount = 0;
  const requests: Record<string, unknown>[] = [];
  gateway.on("connection", (ws) => {
    gatewaySocket = ws;
    ws.send(
      JSON.stringify({
        type: "event",
        event: "connect.challenge",
        payload: { nonce: "test-challenge", ts: Date.now() },
      }),
    );
    ws.on("message", (bytes) => {
      const request = JSON.parse(rawDataToString(bytes));
      requests.push(request);
      if (request.method === "connect") {
        ws.send(
          JSON.stringify({
            type: "res",
            id: request.id,
            ok: true,
            payload: {
              type: "hello-ok",
              protocol: 4,
              policy: { maxPayload: 1048576, maxBufferedBytes: 1048576, tickIntervalMs: 30000 },
            },
          }),
        );
      } else if (request.method === "sessions.messages.subscribe") {
        ws.send(
          JSON.stringify({
            type: "res",
            id: request.id,
            ok: true,
            payload: { subscribed: true, key: "agent:main:main" },
          }),
        );
        subscriptionCount++;
      }
    });
  });
  const push = (
    toolCallId: string,
    data: Record<string, unknown>,
    sessionKey = "agent:main:main",
  ) => {
    gatewaySocket?.send(
      JSON.stringify({
        type: "event",
        event: "agent",
        payload: { sessionKey, runId: "raw-run-id", stream: "tool", data: { toolCallId, ...data } },
      }),
    );
  };
  // The fake emits both a real narration-shaped frame and hostile extra fields to prove the
  // plugin's projection remains safe even when the upstream source sends unexpected data.
  const remoteStart = (toolCallId: string, name: string) =>
    push(toolCallId, { phase: "start", name });

  const feed = createFaceTimeAvatarFeed({ pluginRoot });
  const shellServer = createServer((req, res) => void hub.handleRequest(req, res));
  shellServer.on("upgrade", (req, socket, head) => {
    if (req.url === "/facetime/avatar") {
      feed.handleUpgrade(req, socket, head);
    } else {
      hub.handleUpgrade(req, socket, head);
    }
  });
  const shellPort = await listen(shellServer);
  const ingressReservation = createServer();
  const ingressPort = await listen(ingressReservation);
  await new Promise<void>((done) => {
    ingressReservation.close(() => done());
  });
  servers.delete(ingressReservation);
  const config = resolveFaceTimeConfig({
    ownerHandles: [owner],
    realtime: { interruption: { holdMs: 900 } },
    canvas: {
      enabled: true,
      rendererBinary: process.execPath,
      gateway: { enabled: true, url: `ws://127.0.0.1:${gatewayPort}/ws` },
      ingress: { enabled: true, host: "127.0.0.1", port: ingressPort, allowPeers: ["127.0.0.1"] },
    },
  });
  const logger = { ...console, info: vi.fn() };
  const hub = createFaceTimeCanvasHub({
    pluginRoot,
    gatewayPort: shellPort,
    config: config.canvas,
    logger,
    broadcastView: feed.setCanvas,
  });
  hub.start();
  closeFixtures.push(() => {
    hub.close();
    feed.close();
  });

  const child = new EventEmitter();
  const kill = vi.fn(() => {
    queueMicrotask(() => child.emit("close", 0, null));
    return true;
  });
  Object.assign(child, { kill });
  spawnRenderer.start.mockReset().mockReturnValue(child);
  const tracker = createFaceTimeParticipantTracker({ ownerHandles: [owner] });
  mocks.bridge.bridge.supportsToolResultContinuation = true;
  const finish = Promise.withResolvers<{ text: string }>();
  mocks.consult.mockReturnValueOnce(finish.promise);
  const driver = await startReadyFaceTimeTalkDriver(
    startParams({ canvas: hub, config, participants: tracker }),
  );
  closeFixtures.push(() => driver.close());
  const platform = vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
  try {
    driver.activate();
  } finally {
    platform.mockRestore();
  }
  child.emit("spawn");
  expect(logger.info).toHaveBeenCalledWith("[facetime] canvas renderer started");
  expect(logger.info).toHaveBeenCalledWith(
    "[facetime] canvas roster group=unknown participants=unknown reason=roster",
  );
  const rendererArgs = spawnRenderer.start.mock.calls[0]?.[1];
  expect(rendererArgs).toEqual(["canvas", "--url", expect.any(String), "--size", "828x1792"]);
  const shell = new URL(rendererArgs[2]);
  expect((await fetch(new URL(shell.pathname, shell))).status).toBe(403);
  expect((await fetch(shell, { headers: { "x-forwarded-for": "203.0.113.8" } })).status).toBe(403);
  const shellResponse = await fetch(shell);
  expect(shellResponse.status).toBe(200);
  expect(shellResponse.headers.get("content-security-policy")).toContain(
    `connect-src ws://127.0.0.1:${shellPort}/facetime/canvas/ws;`,
  );
  expect(await shellResponse.text()).toContain('id="activity-rail"');
  const viewerUrl = new URL(FACETIME_CANVAS_WS + shell.search, shell);
  viewerUrl.protocol = "ws:";
  const rejected = new WebSocket(new URL(FACETIME_CANVAS_WS, viewerUrl));
  viewerSockets.add(rejected);
  rejected.on("error", () => {});
  const [, rejection] = await once(rejected, "unexpected-response");
  expect(rejection.statusCode).toBe(403);
  rejection.resume();
  rejected.terminate();
  const viewer = watch(viewerUrl);
  await viewer.next("privacy", { mode: "shared" });
  await vi.waitFor(() => expect(subscriptionCount).toBe(1));
  expect(requests[0]).toMatchObject({
    method: "connect",
    params: {
      minProtocol: 4,
      maxProtocol: 4,
      role: "operator",
      scopes: ["operator.sessions.read"],
      auth: { deviceToken: "fixture-device-token" },
    },
  });
  expect(requests[1]).toMatchObject({
    method: "sessions.messages.subscribe",
    params: { key: "agent:main:main", mode: "narration" },
  });
  const avatar = watch(new URL(`ws://127.0.0.1:${shellPort}/facetime/avatar`));
  await avatar.next("hello");

  const tool = async (name: string, callId: string, args: unknown = {}) => {
    await mocks.sessionParams!.onToolCall({ name, itemId: callId, callId, args });
  };
  const voice = mocks.bridge.submitToolResult;
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  expect(mocks.sessionParams?.tools?.map(({ name }) => name)).toEqual(
    expect.arrayContaining(["facetime_progress", "facetime_canvas", "facetime_group_mode"]),
  );
  await tool("openclaw_agent_consult", "consult", { question: "Check synthetic statuses" });
  expect(voice).toHaveBeenCalledWith("consult", { status: "working" }, { willContinue: true });
  await vi.waitFor(() =>
    expect(viewer.frames).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: "activity.upsert",
          tool: "openclaw_agent_consult",
          target: null,
        }),
      ]),
    ),
  );
  clock.mockReturnValue(start + 10_000);
  const first = viewer.next("activity.upsert", {
    tool: "exec",
    target: "git status",
    phase: "running",
  });
  push("unrelated", { phase: "start", name: "unrelated_tool" }, "agent:main:other");
  push("raw-tool-id", {
    phase: "start",
    name: "exec",
    args: { command: "/usr/bin/git status -- ghp_fixture" },
    stdout: "fake stdout",
    partialResult: "fake partial",
  });
  await first;
  expect(mocks.bridge.sendUserMessage).not.toHaveBeenCalled();
  const next = viewer.next("activity.upsert", { tool: "exec", phase: "err" });
  push("raw-tool-id", { phase: "result", isError: true, result: "fake result body" });
  await next;
  expect(voice).toHaveBeenCalledTimes(1);
  await tool("facetime_progress", "early-poll");
  expect(voice).toHaveBeenLastCalledWith(
    "early-poll",
    { status: "working", progress: "Failed exec", elapsedSec: 10 },
    undefined,
  );
  clock.mockReturnValue(start + 20_000);
  const runningRead = viewer.next("activity.upsert", { tool: "read", target: null });
  remoteStart("read-1", "read");
  await runningRead;
  expect(mocks.bridge.sendUserMessage).not.toHaveBeenCalled();
  expect(JSON.stringify(viewer.frames)).not.toMatch(
    /unrelated_tool|raw-tool-id|raw-run-id|ghp_fixture|fake (stdout|partial|result body)/u,
  );

  const post = (body: unknown, token = "fixture-ingress-token") =>
    fetch(`http://127.0.0.1:${ingressPort}/facetime/canvas`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
    });
  const doc = {
    type: "stage.set_doc",
    html: "<h1>Hello ghp_fixture</h1>",
    title: "Synthetic",
    orientation: "landscape",
    fps: 15,
  };
  expect((await post(doc, "wrong-token")).status).toBe(403);
  expect((await post({ ...doc, html: "x".repeat(512 * 1024) })).status).toBe(413);
  const stage = viewer.next("stage.set_doc", {
    html: "<h1>Hello [redacted]</h1>",
    orientation: "landscape",
  });
  const landscape = avatar.next("canvas", { active: true, orientation: "landscape" });
  expect((await post(doc)).status).toBe(200);
  await Promise.all([stage, landscape]);
  await tool("facetime_group_mode", "request-group", { on: true });
  expect(logger.info).toHaveBeenCalledWith(
    "[facetime] canvas roster group=on participants=unknown reason=requested",
  );
  tracker.observe({ participants: [participant(owner), participant("guest@example.test")] });
  expect(logger.info).toHaveBeenCalledWith(
    "[facetime] canvas roster group=on participants=2 reason=roster",
  );
  const patch = {
    type: "stage.patch",
    ops: [{ op: "set_text", selector: "h1", text: "Group update ghp_fixture" }],
  };
  const groupPatch = viewer.next("stage.patch", {
    ops: [{ op: "set_text", selector: "h1", text: "Group update [redacted]" }],
  });
  expect((await post(patch)).status).toBe(200);
  await groupPatch;
  clock.mockReturnValue(start + 30_000);
  const groupPill = viewer.next("activity.upsert", { tool: "write" });
  remoteStart("group-work", "write");
  await groupPill;
  await vi.advanceTimersByTimeAsync(1_000);
  expect(mocks.bridge.sendUserMessage).toHaveBeenLastCalledWith(
    expect.stringContaining("Still checking on the remote tool write, 30 seconds."),
  );
  await tool("facetime_progress", "group-poll");
  expect(voice).toHaveBeenLastCalledWith(
    "group-poll",
    { status: "working", progress: "Running write", elapsedSec: 30 },
    undefined,
  );
  expect(viewer.frames.filter(({ type }) => type === "privacy" || type === "stage.clear")).toEqual([
    { type: "privacy", mode: "shared" },
  ]);
  expect(subscriptionCount).toBe(1);

  const hidden = viewer.next("privacy", { mode: "private" });
  const portrait = avatar.next("canvas", { active: false, orientation: "portrait" });
  const disconnected = once(gatewaySocket!, "close");
  await tool("facetime_canvas", "hide-canvas", { action: "privacy", mode: "private" });
  await Promise.all([hidden, portrait, disconnected]);
  expect(voice).toHaveBeenLastCalledWith("hide-canvas", { ok: true, mode: "private" }, undefined);
  expect(logger.info).toHaveBeenCalledWith(
    "[facetime] canvas privacy mode=private reason=requested",
  );
  const hiddenCursor = viewer.frames.length;
  const hiddenEdit = { ...patch, ops: [{ op: "set_text", selector: "h1", text: "Hidden update" }] };
  expect((await post(hiddenEdit)).status).toBe(200);
  await tool("facetime_group_mode", "clear-manual-group", { on: false });
  await tool("facetime_progress", "private-poll");
  expect(voice).toHaveBeenLastCalledWith("private-poll", { status: "working" }, undefined);
  expect(voice.mock.calls.filter((submission) => submission[2]?.willContinue)).toHaveLength(2);

  const returning = viewer.next("privacy", { mode: "shared" });
  const replayed = viewer.next("stage.patch", { ops: hiddenEdit.ops });
  const landscapeAgain = avatar.next("canvas", { active: true, orientation: "landscape" });
  await tool("facetime_canvas", "share-canvas", { action: "privacy", mode: "shared" });
  await Promise.all([returning, replayed, landscapeAgain]);
  const resumedAt = viewer.frames.findIndex(
    ({ type, mode }, index) => index >= hiddenCursor && type === "privacy" && mode === "shared",
  );
  expect(viewer.frames.slice(hiddenCursor, resumedAt)).toEqual([]);
  await vi.waitFor(() => expect(subscriptionCount).toBe(2));
  clock.mockReturnValue(start + 45_000);
  const resumedPill = viewer.next("activity.upsert", { tool: "read" });
  remoteStart("resumed-work", "read");
  await resumedPill;
  const card = viewer.next("stage.set_doc", {
    html: "<h1>Review</h1><p>&lt;done&gt; [redacted]</p>",
  });
  await tool("facetime_canvas", "quick-card", {
    action: "quick_card",
    title: "Review",
    text: "<done> ghp_fixture",
  });
  await card;
  finish.resolve({ text: "Complete." });
  await vi.waitFor(() => expect(voice).toHaveBeenCalledWith("consult", { text: "Complete." }));
  await tool("facetime_progress", "done-poll");
  expect(voice).toHaveBeenLastCalledWith("done-poll", { status: "idle" }, undefined);
  await driver.close();
  expect(kill).toHaveBeenCalledWith("SIGTERM");
  expect(logger.info).toHaveBeenCalledWith("[facetime] canvas renderer exited code=0 signal=none");
  expect(logger.info).toHaveBeenCalledWith(
    "[facetime] canvas call ended pills=8 progressUpdatesSent=0",
  );
  expect(logger.info.mock.calls.flat().join("\n")).not.toContain("example.test");
  expect((await post(doc)).status).toBe(409);
});

it.each([true, false])(
  "speaks timed group consult progress without a Gateway event (continuation=%s)",
  async (continuation) => {
    resetTalkDriverMocks();
    mocks.bridge.bridge.supportsToolResultContinuation = continuation;
    const config = resolveFaceTimeConfig({ ownerHandles: [owner], canvas: { enabled: true } });
    const logger = { ...console, info: vi.fn() };
    const hub = createFaceTimeCanvasHub({
      pluginRoot,
      gatewayPort: 18789,
      config: config.canvas,
      logger,
    });
    closeFixtures.push(() => hub.close());
    const tracker = createFaceTimeParticipantTracker({ ownerHandles: [owner] });
    tracker.observe({ participants: [participant(owner), participant("guest@example.test")] });
    const result = Promise.withResolvers<{ text: string }>();
    mocks.consult.mockReturnValueOnce(result.promise);
    const driver = await startReadyFaceTimeTalkDriver(
      startParams({ canvas: hub, config, participants: tracker }),
    );
    closeFixtures.push(() => driver.close());
    const platform = vi.spyOn(process, "platform", "get").mockReturnValue("linux");
    driver.activate();
    platform.mockRestore();
    vi.useFakeTimers();
    vi.setSystemTime(1_800_000_000_000);
    const session = mocks.sessionParams!;
    const consult = "openclaw_agent_consult";
    await session.onToolCall({ name: consult, callId: "consult", itemId: "consult", args: {} });
    const say = mocks.bridge.sendUserMessage;
    const submit = mocks.bridge.submitToolResult;
    await vi.advanceTimersByTimeAsync(19_999);
    expect(say).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(say).toHaveBeenLastCalledWith(
      expect.stringContaining("Still checking with the main agent, 20 seconds."),
    );

    mocks.pump.writeOutputAudio.mockImplementationOnce((audio: Buffer) =>
      mocks.pumpParams?.onOutputAudio(audio, Date.now()),
    );
    const emitReply = (id: string, text: string, audio: boolean) => {
      session.onEvent({ direction: "server", type: "response.created", responseId: id });
      if (audio) {
        session.audioSink.sendAudio(Buffer.from([1, 0, 2, 0]));
      }
      session.onTranscript?.("assistant", text, true);
      session.onResponseDone?.({ status: "completed", responseId: id });
    };
    emitReply("first", "Still checking with the main agent, twenty seconds.", true);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(say).toHaveBeenCalledTimes(2);
    expect(say).toHaveBeenLastCalledWith(
      expect.stringContaining("Still checking with the main agent, 40 seconds."),
    );
    emitReply("second", "Still checking with the main agent, forty seconds.", false);
    expect(submit.mock.calls.filter(([callId]) => callId === "consult")).toEqual(
      continuation
        ? [
            ["consult", { status: "working" }, { willContinue: true }],
            ["consult", expect.objectContaining({ elapsedSec: 20 }), { willContinue: true }],
            ["consult", expect.objectContaining({ elapsedSec: 40 }), { willContinue: true }],
          ]
        : [],
    );
    expect(mocks.bridge.handleBargeIn).not.toHaveBeenCalled();
    expect(mocks.consult).toHaveBeenCalledOnce();
    const privacy = async (mode: string) =>
      await session.onToolCall({
        name: "facetime_canvas",
        callId: mode,
        itemId: mode,
        args: { action: "privacy", mode },
      });
    await privacy("private");
    await vi.advanceTimersByTimeAsync(40_000);
    expect(say).toHaveBeenCalledTimes(2);
    await privacy("shared");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(say).toHaveBeenLastCalledWith(
      expect.stringContaining("Still checking with the main agent, 81 seconds."),
    );
    result.resolve({ text: "Complete." });
    await vi.advanceTimersByTimeAsync(0);
    expect(submit).toHaveBeenLastCalledWith("consult", { text: "Complete." });
    await vi.advanceTimersByTimeAsync(45_000);
    expect(say).toHaveBeenCalledTimes(3);
    await driver.close();
    expect(logger.info).toHaveBeenCalledWith(
      expect.stringMatching(/canvas call ended pills=\d+ progressUpdatesSent=1$/u),
    );
  },
);
