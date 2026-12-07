import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { accessSync, constants } from "node:fs";
import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { resolve } from "node:path";
import type { Duplex } from "node:stream";
import type { RuntimeLogger } from "openclaw/plugin-sdk/plugin-runtime";
import { asRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import {
  isRequestBodyLimitError,
  readRequestBodyWithLimit,
} from "openclaw/plugin-sdk/webhook-ingress";
import {
  rejectWebSocketUpgrade,
  startWebSocketKeepalive,
  type WebSocket,
  WebSocketServer,
} from "openclaw/plugin-sdk/websocket-runtime";
import { isDirectFaceTimeViewer } from "./avatar-feed.js";
import type { FaceTimeParticipantTracker } from "./call-participants.js";
import { subscribeCanvasGateway, type CanvasGatewayEvent } from "./canvas-gateway.js";
import { redactCanvasTarget, redactCanvasTool } from "./canvas-redactor.js";
import {
  CANVAS_MAX_BODY_BYTES,
  FACETIME_CANVAS_SHELL,
  FACETIME_CANVAS_WS,
  readCanvasStageMessage,
  type CanvasView,
  type CanvasStageMessage,
  type CanvasViewport,
} from "./canvas-stage.js";
import type { FaceTimeConfig } from "./config.js";

const INGRESS_PATH = "/facetime/canvas";
const MAX_STAGE_JOURNAL_BYTES = 2 * 1024 * 1024;
const MAX_ACTIVITY = 5;
const FADE_MS = 4_000;

type Activity = {
  type: "activity.upsert";
  id: string;
  tool: string;
  target: string | null;
  phase: "running" | "ok" | "err";
  startedAt: number;
  endedAt: number | null;
};
type CanvasMessage =
  | Activity
  | { type: "activity.clear" }
  | { type: "privacy"; mode: "private" | "shared" }
  | CanvasStageMessage;
type StageDocs = Extract<CanvasStageMessage, { type: "stage.set_doc" }>;
type StageEdit = Extract<CanvasStageMessage, { type: "stage.patch" | "stage.exec_js" }>;
type Call = {
  privateMode: boolean;
  gatewayStop?: () => void;
  unsubscribe?: () => void;
  pills: Map<string, Activity>;
  pillsCreated: number;
  progressUpdatesSent: number;
  stage?: { doc: StageDocs; edits: StageEdit[]; bytes: number };
  viewport?: CanvasViewport;
};

const digest = (value: string) => createHash("sha256").update(value).digest();
const matchesSecret = (candidate: string | null | undefined, expected: Buffer) =>
  typeof candidate === "string" && timingSafeEqual(digest(candidate), expected);

export function createFaceTimeCanvasHub(params: {
  pluginRoot: string;
  gatewayPort: number;
  config: FaceTimeConfig["canvas"];
  logger: RuntimeLogger;
  broadcastView?: (view: CanvasView) => void;
}) {
  const { config, logger } = params;
  const origin = `http://127.0.0.1:${params.gatewayPort}`;
  const websocketOrigin = `ws://127.0.0.1:${params.gatewayPort}`;
  const token = randomBytes(32).toString("base64url");
  const tokenDigest = digest(token);
  const shellUrl = new URL(FACETIME_CANVAS_SHELL, origin);
  shellUrl.searchParams.set("k", token);
  const wss = new WebSocketServer({ noServer: true, clientTracking: false, maxPayload: 1024 });
  const viewers = new Set<WebSocket>();
  let page: Promise<string> | undefined;
  let active: Call | undefined;
  let renderer: { child: ChildProcess; call: Call; stop?: NodeJS.Timeout } | undefined;
  let ingress: Server | undefined;
  let closed = false;
  let activitySequence = 0;

  function send(viewer: WebSocket, payload: string) {
    if (viewer.readyState !== viewer.OPEN) {
      return;
    }
    if (viewer.bufferedAmount > MAX_STAGE_JOURNAL_BYTES) {
      viewer.terminate();
      return;
    }
    viewer.send(payload);
  }
  function broadcast(message: CanvasMessage) {
    if (viewers.size) {
      const payload = JSON.stringify(message);
      for (const viewer of viewers) {
        send(viewer, payload);
      }
    }
  }
  function broadcastView() {
    const visible = Boolean(active?.stage && !active.privateMode);
    params.broadcastView?.({
      type: "canvas",
      active: visible,
      orientation: (visible ? active?.viewport?.orientation : undefined) ?? "portrait",
    });
  }
  function replayStage(call: Call, emit: (message: CanvasStageMessage) => void) {
    if (!call.stage) {
      return;
    }
    emit(call.stage.doc);
    for (const edit of call.stage.edits) {
      emit(edit);
    }
    if (call.viewport) {
      emit(call.viewport);
    }
  }
  function syncView(viewer: WebSocket) {
    const call = active;
    const emit = (message: CanvasMessage) => send(viewer, JSON.stringify(message));
    emit({ type: "privacy", mode: call?.privateMode ? "private" : "shared" });
    if (!call || call.privateMode) {
      return;
    }
    expireActivity(call, Date.now());
    for (const pill of call.pills.values()) {
      emit(pill);
    }
    replayStage(call, emit);
  }
  function expireActivity(call: Call, now: number) {
    if (
      [...call.pills.values()].every(
        (pill) => pill.endedAt !== null && now - pill.endedAt >= FADE_MS,
      )
    ) {
      call.pills.clear();
    }
  }
  function recordActivity(
    call: Call,
    event: {
      key: string;
      tool?: string;
      args?: unknown;
      phase: Activity["phase"];
    },
  ) {
    if (active !== call || call.privateMode) {
      return;
    }
    const now = Date.now();
    expireActivity(call, now);
    const previous = call.pills.get(event.key);
    if (
      (!previous && (event.phase !== "running" || !event.tool)) ||
      (previous && previous.phase === event.phase)
    ) {
      return;
    }
    const tool = previous?.tool ?? redactCanvasTool(event.tool ?? "tool");
    const pill: Activity = {
      type: "activity.upsert",
      id: previous?.id ?? String(++activitySequence),
      tool,
      target: previous ? previous.target : redactCanvasTarget(tool, event.args),
      phase: event.phase,
      startedAt: previous?.startedAt ?? now,
      endedAt: event.phase === "running" ? null : now,
    };
    if (!previous) {
      call.pillsCreated++;
    }
    call.pills.delete(event.key);
    call.pills.set(event.key, pill);
    if (call.pills.size > MAX_ACTIVITY) {
      const oldest = call.pills.keys().next().value;
      if (oldest !== undefined) {
        call.pills.delete(oldest);
      }
    }
    broadcast(pill);
  }
  function recordGateway(call: Call, event: CanvasGatewayEvent) {
    const { data, runId } = event;
    const prefix = `gateway:${runId.length}:${runId}:`;
    if (event.stream === "lifecycle") {
      if (data.phase === "end" || data.phase === "error") {
        for (const [key, pill] of call.pills) {
          if (key.startsWith(prefix) && pill.phase === "running") {
            recordActivity(call, {
              key,
              phase: data.phase === "error" ? "err" : "ok",
            });
          }
        }
      }
      return;
    }
    if (
      typeof data.toolCallId !== "string" ||
      data.toolCallId.length > 256 ||
      data.hideFromChannelProgress === true
    ) {
      return;
    }
    const key = prefix + data.toolCallId;
    if (data.phase === "start" && typeof data.name === "string") {
      recordActivity(call, {
        key,
        tool: data.name,
        args: data.args,
        phase: "running",
      });
    } else if (data.phase === "result" || data.phase === "end" || data.phase === "error") {
      recordActivity(call, {
        key,
        phase: data.isError === true || data.phase === "error" ? "err" : "ok",
      });
    }
  }
  function startGateway(call: Call) {
    if (!config.gateway.enabled || call.privateMode || call.gatewayStop) {
      return;
    }
    const deviceToken = process.env[config.gateway.tokenEnv]?.trim();
    if (!deviceToken) {
      logger.warn(
        "[facetime] canvas Gateway subscription disabled: device token environment variable is empty",
      );
      return;
    }
    call.gatewayStop = subscribeCanvasGateway({
      url: config.gateway.url,
      deviceToken,
      onEvent: (event) => recordGateway(call, event),
      warn: (line) => logger.warn(`[facetime] ${line}`),
    });
  }
  function startRenderer(call: Call) {
    if (process.platform !== "darwin" || renderer) {
      return;
    }
    const binary = resolve(config.rendererBinary);
    try {
      accessSync(binary, constants.X_OK);
    } catch {
      logger.warn("[facetime] canvas renderer is unavailable; check the LuxCamera executable");
      return;
    }
    const child = spawn(binary, ["canvas", "--url", shellUrl.href, "--size", "828x1792"], {
      stdio: "ignore",
      env: { HOME: process.env.HOME, PATH: process.env.PATH, TMPDIR: process.env.TMPDIR },
    });
    const owned = { child, call, stop: undefined as NodeJS.Timeout | undefined };
    renderer = owned;
    child.once("spawn", () => logger.info("[facetime] canvas renderer started"));
    child.once("error", () => logger.warn("[facetime] canvas renderer could not start or stop"));
    child.once("close", (code, signal) => {
      logger.info(
        `[facetime] canvas renderer exited code=${code ?? "none"} signal=${signal ?? "none"}`,
      );
      clearTimeout(owned.stop);
      renderer = undefined;
      if (active && active !== call) {
        startRenderer(active);
      }
    });
  }
  function clearStage(call: Call) {
    call.stage = undefined;
    call.viewport = undefined;
    broadcast({ type: "stage.clear" });
    broadcastView();
  }
  function setPrivacy(call: Call, privateMode: boolean) {
    if (active !== call || call.privateMode === privateMode) {
      return;
    }
    call.privateMode = privateMode;
    const mode = privateMode ? "private" : "shared";
    logger.info(`[facetime] canvas privacy mode=${mode} reason=requested`);
    if (privateMode) {
      call.gatewayStop?.();
      call.gatewayStop = undefined;
      call.pills.clear();
    }
    broadcast({ type: "privacy", mode });
    if (!privateMode) {
      replayStage(call, broadcast);
      startGateway(call);
    }
    broadcastView();
  }
  function endCall(call: Call) {
    if (active !== call) {
      return;
    }
    active = undefined;
    call.unsubscribe?.();
    call.gatewayStop?.();
    logger.info(
      `[facetime] canvas call ended pills=${call.pillsCreated} progressUpdatesSent=${call.progressUpdatesSent}`,
    );
    call.pills.clear();
    broadcast({ type: "activity.clear" });
    clearStage(call);
    // Inactive viewers also drop any already-queued messages, including stage commands.
    for (const viewer of viewers) {
      viewer.close(1001, "FaceTime call ended");
    }
    if (renderer?.call === call && !renderer.stop) {
      const child = renderer.child;
      child.kill("SIGTERM");
      renderer.stop = setTimeout(() => child.kill("SIGKILL"), 1_200).unref();
    }
  }
  function applyStage(call: Call | undefined, input: unknown) {
    if (!call || active !== call) {
      return { ok: false, status: 409, error: "No FaceTime call is active" } as const;
    }
    const message = readCanvasStageMessage(input);
    if (!message) {
      return { ok: false, status: 400, error: "Invalid canvas operation" } as const;
    }
    switch (message.type) {
      case "stage.clear":
        clearStage(call);
        return { ok: true, status: 200 } as const;
      case "stage.set_doc":
        call.stage = { doc: message, edits: [], bytes: 0 };
        call.viewport = { type: "stage.viewport", orientation: message.orientation, pip: "corner" };
        break;
      case "stage.viewport":
      case "stage.patch":
      case "stage.exec_js": {
        if (!call.stage) {
          return { ok: false, status: 409, error: "The FaceTime canvas is closed" } as const;
        }
        if (message.type === "stage.viewport") {
          call.viewport = message;
        } else {
          const bytes = Buffer.byteLength(JSON.stringify(message));
          if (
            call.stage.bytes + bytes > MAX_STAGE_JOURNAL_BYTES ||
            call.stage.edits.length >= 100
          ) {
            return {
              ok: false,
              status: 409,
              error: "Replace the canvas document before adding more edits",
            } as const;
          }
          call.stage.bytes += bytes;
          call.stage.edits.push(message);
        }
        break;
      }
    }
    if (!call.privateMode) {
      broadcast(message);
      broadcastView();
    }
    return { ok: true, status: 200 } as const;
  }
  function authorizedViewer(request: IncomingMessage): boolean {
    const url = URL.parse(request.url ?? "", origin);
    return (
      !closed &&
      isDirectFaceTimeViewer(request) &&
      matchesSecret(url?.searchParams.get("k"), tokenDigest)
    );
  }
  function startIngress() {
    const listenerConfig = config.ingress;
    if (!listenerConfig.enabled || ingress || closed) {
      return;
    }
    const secret = process.env.FACETIME_CANVAS_TOKEN?.trim();
    if (!secret) {
      logger.warn("[facetime] canvas ingress disabled: FACETIME_CANVAS_TOKEN is empty");
      return;
    }
    const expected = digest(secret);
    ingress = createServer(
      { headersTimeout: 5_000, requestTimeout: 10_000 },
      (request, response) => {
        const reply = (status: number, body: Record<string, unknown>) => {
          response
            .writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" })
            .end(JSON.stringify(body));
        };
        if (request.url !== INGRESS_PATH) {
          reply(404, { ok: false, error: "Not found" });
          return;
        }
        if (request.method !== "POST") {
          response.setHeader("Allow", "POST");
          reply(405, { ok: false, error: "Use POST" });
          return;
        }
        const peer = request.socket.remoteAddress?.replace(/^::ffff:/u, "");
        const candidate = request.headers.authorization?.match(/^Bearer ([^\s]+)$/iu)?.[1];
        if (
          !peer ||
          !listenerConfig.allowPeers.includes(peer) ||
          !matchesSecret(candidate, expected)
        ) {
          reply(403, { ok: false, error: "Forbidden" });
          return;
        }
        const call = active;
        void (async () => {
          try {
            const raw = await readRequestBodyWithLimit(request, {
              maxBytes: CANVAS_MAX_BODY_BYTES,
              timeoutMs: 5_000,
              destroyOnLimit: false,
            });
            const result = applyStage(call, JSON.parse(raw));
            reply(result.status, result.ok ? { ok: true } : { ok: false, error: result.error });
          } catch (error) {
            if (!response.destroyed) {
              if (isRequestBodyLimitError(error, "PAYLOAD_TOO_LARGE")) {
                response.setHeader("Connection", "close");
                reply(413, { ok: false, error: "Canvas operation exceeds 512 KiB" });
              } else {
                reply(400, { ok: false, error: "Invalid canvas request body" });
              }
            }
          }
        })();
      },
    );
    ingress.on("error", () =>
      logger.warn("[facetime] canvas ingress could not bind its configured address"),
    );
    ingress.listen(listenerConfig.port, listenerConfig.host);
  }

  return {
    start: startIngress,
    async handleRequest(request: IncomingMessage, response: ServerResponse): Promise<boolean> {
      if (!authorizedViewer(request)) {
        response.writeHead(403, { "Cache-Control": "no-store" }).end("Forbidden");
        return true;
      }
      if (request.method !== "GET") {
        response.writeHead(405, { Allow: "GET" }).end();
        return true;
      }
      const nonce = randomBytes(24).toString("base64");
      page ??= readFile(resolve(params.pluginRoot, "assets/canvas/shell.html"), "utf8");
      try {
        const html = (await page).replaceAll("__FACETIME_CANVAS_NONCE__", nonce);
        response
          .writeHead(200, {
            "Content-Type": "text/html; charset=utf-8",
            "Cache-Control": "no-store",
            "Content-Security-Policy": `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; connect-src ${websocketOrigin}${FACETIME_CANVAS_WS}; frame-src blob:; img-src data: blob:; media-src data: blob:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
            "Referrer-Policy": "no-referrer",
            "X-Content-Type-Options": "nosniff",
          })
          .end(html);
      } catch {
        response.writeHead(503).end("Canvas page unavailable");
      }
      return true;
    },
    handleUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer): boolean {
      if (
        !authorizedViewer(request) ||
        (request.headers.origin && request.headers.origin !== origin)
      ) {
        rejectWebSocketUpgrade(socket, { status: 403 });
        return true;
      }
      wss.handleUpgrade(request, socket, head, (viewer) => {
        viewers.add(viewer);
        startWebSocketKeepalive(viewer, () => viewer.terminate());
        viewer.on("close", () => viewers.delete(viewer));
        viewer.on("error", () => viewer.terminate());
        viewer.on("message", () => viewer.close(1008, "Canvas viewers are read-only"));
        syncView(viewer);
      });
      return true;
    },
    startCall(tracker?: FaceTimeParticipantTracker) {
      if (closed) {
        return undefined;
      }
      if (active) {
        endCall(active);
      }
      const call: Call = {
        privateMode: false,
        pills: new Map(),
        pillsCreated: 0,
        progressUpdatesSent: 0,
      };
      let groupRequested = false;
      let lastGroupSummary: string | undefined;
      const isGroup = () => groupRequested || tracker?.isGroup() === true;
      const logGroup = (reason: "roster" | "requested") => {
        const count = tracker?.known() ? tracker.joined().length : undefined;
        const group = isGroup() ? "on" : count === undefined ? "unknown" : "off";
        const summary = `group=${group} participants=${count ?? "unknown"}`;
        if (summary !== lastGroupSummary) {
          lastGroupSummary = summary;
          logger.info(`[facetime] canvas roster ${summary} reason=${reason}`);
        }
      };
      active = call;
      call.unsubscribe = tracker?.subscribe(() => logGroup("roster"));
      logGroup("roster");
      logger.info("[facetime] canvas privacy mode=shared reason=default");
      broadcast({ type: "privacy", mode: "shared" });
      startGateway(call);
      startRenderer(call);
      return {
        isGroup,
        isPrivate: () => call.privateMode || active !== call,
        setGroupMode(on: boolean) {
          if (active === call) {
            groupRequested = on;
            logGroup("requested");
          }
        },
        setPrivacy: (on: boolean) => setPrivacy(call, on),
        latestActivity(runningOnly = false) {
          if (call.privateMode || active !== call) {
            return undefined;
          }
          expireActivity(call, Date.now());
          const entries = Array.from(call.pills).filter(
            ([, pill]) => !runningOnly || pill.phase === "running",
          );
          const entry = entries.findLast(([key]) => key.startsWith("gateway:")) ?? entries.at(-1);
          if (entry) {
            const [key, { tool, phase }] = entry;
            return {
              tool,
              phase,
              source: key.startsWith("gateway:") ? "remote" : "local",
            } as const;
          }
          return undefined;
        },
        recordProgressSent() {
          call.progressUpdatesSent++;
        },
        recordTool(event: { type: string; callId?: string; payload?: unknown }) {
          if (!event.callId) {
            return;
          }
          const key = `local:${event.callId}`;
          if (event.type === "tool.call") {
            const { name, args } = asRecord(event.payload);
            if (typeof name === "string" && name !== "facetime_progress") {
              recordActivity(call, { key, tool: name, args, phase: "running" });
            }
          } else if (event.type === "tool.result" || event.type === "tool.error") {
            recordActivity(call, { key, phase: event.type === "tool.error" ? "err" : "ok" });
          }
        },
        applyStage: (input: unknown) => applyStage(call, input),
        close: () => endCall(call),
      };
    },
    close() {
      closed = true;
      if (active) {
        endCall(active);
      }
      for (const viewer of viewers) {
        viewer.terminate();
      }
      wss.close();
      ingress?.close();
      ingress?.closeAllConnections();
    },
  };
}

export type FaceTimeCanvasHub = ReturnType<typeof createFaceTimeCanvasHub>;
export type FaceTimeCanvasCall = NonNullable<ReturnType<FaceTimeCanvasHub["startCall"]>>;
