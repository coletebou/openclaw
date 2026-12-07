import { readFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { resolve } from "node:path";
import type { Duplex } from "node:stream";
import { isLoopbackHost } from "openclaw/plugin-sdk/gateway-runtime";
import { rawDataToString } from "openclaw/plugin-sdk/webhook-ingress";
import {
  type RawData,
  rejectWebSocketUpgrade,
  startWebSocketKeepalive,
  type WebSocket,
  WebSocketServer,
} from "openclaw/plugin-sdk/websocket-runtime";
import { createVoiceLevelAnalyzer, VOICE_LEVEL_HOP_MS } from "./avatar-voice-level.js";
import type { CanvasView } from "./canvas-stage.js";

export const FACETIME_AVATAR_PATH = "/facetime/avatar";
export const FACETIME_AVATAR_LOOP_PATH = `${FACETIME_AVATAR_PATH}/loop.mp4`;
// A viewer that stops reading is skipped instead of buffering voice levels it will show late.
const MAX_VIEWER_BUFFERED_BYTES = 256 * 1024;
// The agent reads a viewer's avatar names and descriptions aloud, so they are short, plain text.
const MAX_AVATARS = 24;
const AVATAR_NAME = /^[a-z0-9][a-z0-9-]{0,39}$/u;
const AVATAR_TEXT = /^[\p{L}\p{N} .,:;!?'()-]{1,160}$/u;
const PAGE_HEADERS = {
  "Content-Type": "text/html; charset=utf-8",
  "Cache-Control": "no-store",
  "Content-Security-Policy":
    "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; media-src blob:",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
};
const LOOP_HEADERS = {
  "Content-Type": "video/mp4",
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
};

/** One avatar a viewer can draw, as the viewer described it. */
export type FaceTimeAvatarChoice = { name: string; title: string; about: string };
/** The answer to asking which avatars there are, or to asking for one of them. */
export type FaceTimeAvatarAnswer =
  | { ok: true; showing: string; avatars?: FaceTimeAvatarChoice[] }
  | { ok: false; error: string; avatars?: FaceTimeAvatarChoice[] };
type AvatarAnnouncement = { showing: string; avatars: FaceTimeAvatarChoice[] };

function parseAvatarAnnouncement(data: RawData): AvatarAnnouncement | undefined {
  let message: unknown;
  try {
    message = JSON.parse(rawDataToString(data));
  } catch {
    return undefined;
  }
  if (!message || typeof message !== "object") {
    return undefined;
  }
  const { type, showing, avatars } = message as Record<string, unknown>;
  if (type !== "avatars" || !Array.isArray(avatars) || avatars.length > MAX_AVATARS) {
    return undefined;
  }
  const choices: FaceTimeAvatarChoice[] = [];
  for (const entry of avatars as unknown[]) {
    const { name, title, about } = (entry ?? {}) as Record<string, unknown>;
    if (
      typeof name !== "string" ||
      typeof title !== "string" ||
      typeof about !== "string" ||
      !AVATAR_NAME.test(name) ||
      !AVATAR_TEXT.test(title) ||
      !AVATAR_TEXT.test(about)
    ) {
      return undefined;
    }
    choices.push({ name, title, about });
  }
  return typeof showing === "string" && choices.some((choice) => choice.name === showing)
    ? { showing, avatars: choices }
    : undefined;
}

/** What the call's media path tells the avatar. Audio itself never leaves the Gateway. */
export type FaceTimeAvatarSink = {
  setCallActive: (active: boolean) => void;
  speak: (audio: Buffer, startsAtMs: number) => void;
  clear: () => void;
  /** The caller's audio as it arrives. Viewers get its loudness, never the audio. */
  hear: (audio: Buffer) => void;
  /**
   * A realtime provider event, by type. The feed reads from these when the agent is thinking:
   * from the caller stopping until the agent speaks or the caller carries on. A response that
   * ends is not the end of the wait: a look or a consult ends one response and answers in the
   * next. An answer with no speech at all therefore reads as thinking until the caller speaks.
   * A provider that does not announce the caller's speech boundaries never starts it.
   */
  providerEvent: (type: string) => void;
  /** The agent took a look through the camera. */
  glance: () => void;
  /**
   * Without a name, lists the avatars the viewer on screen can draw and the one it is showing.
   * With a name or a title, asks the viewer to switch to it. A viewer that draws one fixed
   * avatar announces nothing, and the answer then says there is nothing to change.
   */
  chooseAvatar: (wanted?: string) => FaceTimeAvatarAnswer;
};

// The page and feed carry no secrets, but they show when the agent is on a call and speaking.
// Only a process on this Mac that connects straight to the Gateway may watch.
export function isDirectFaceTimeViewer(req: IncomingMessage): boolean {
  const forwarded = Object.keys(req.headers).some(
    (header) =>
      header === "forwarded" || header === "x-real-ip" || header.startsWith("x-forwarded-"),
  );
  return !forwarded && isLoopbackHost(req.socket.remoteAddress ?? "");
}

/**
 * Serves the avatar page, its loop video and its view-only WebSocket feed on the Gateway.
 * Viewers receive the call state, voice levels for both sides, when the agent is thinking or
 * taking a look, and which avatar to draw. The one thing a viewer may send is the list of
 * avatars it can draw.
 */
export function createFaceTimeAvatarFeed(params: { pluginRoot: string }) {
  const viewers = new Set<WebSocket>();
  // Insertion order is announcement order: the last entry is the viewer that announced last.
  const announced = new Map<WebSocket, AvatarAnnouncement>();
  // The largest announcement the parser accepts: MAX_AVATARS entries whose title and about are
  // each 160 letters of up to four UTF-8 bytes, about 33 KiB.
  const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
  const analyze = createVoiceLevelAnalyzer();
  const analyzeHeard = createVoiceLevelAnalyzer();
  let callActive = false;
  let canvas: CanvasView | undefined;
  let thinking = false;
  let page: Promise<string> | undefined;

  const setThinking = (next: boolean) => {
    if (thinking !== next) {
      thinking = next;
      broadcast({ type: "think", on: next });
    }
  };
  const broadcast = (message: Record<string, unknown>) => {
    if (viewers.size === 0) {
      return;
    }
    const payload = JSON.stringify(message);
    for (const viewer of viewers) {
      if (viewer.readyState === viewer.OPEN && viewer.bufferedAmount < MAX_VIEWER_BUFFERED_BYTES) {
        viewer.send(payload);
      }
    }
  };

  return {
    async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
      if (!isDirectFaceTimeViewer(req)) {
        res.writeHead(403, { "Content-Type": "text/plain" }).end("Forbidden");
        return true;
      }
      if (req.method !== "GET" && req.method !== "HEAD") {
        res.writeHead(405, { Allow: "GET, HEAD", "Content-Type": "text/plain" }).end();
        return true;
      }
      if (new URL(req.url ?? "/", "http://localhost").pathname === FACETIME_AVATAR_LOOP_PATH) {
        // The page fetches the video once per load and loops it from memory. The video is a
        // build output: a package built without it answers 404 and the page shows a plain glow.
        const loop = await readFile(resolve(params.pluginRoot, "assets", "avatar-loop.mp4")).catch(
          () => undefined,
        );
        if (!loop) {
          res.writeHead(404, { "Content-Type": "text/plain" }).end("Not Found");
          return true;
        }
        res
          .writeHead(200, { ...LOOP_HEADERS, "Content-Length": loop.byteLength })
          .end(req.method === "HEAD" ? undefined : loop);
        return true;
      }
      page ??= readFile(resolve(params.pluginRoot, "assets", "avatar.html"), "utf8");
      res.writeHead(200, PAGE_HEADERS).end(req.method === "HEAD" ? undefined : await page);
      return true;
    },
    handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): boolean {
      if (!isDirectFaceTimeViewer(req)) {
        rejectWebSocketUpgrade(socket, { status: 403 });
        return true;
      }
      wss.handleUpgrade(req, socket, head, (viewer) => {
        viewers.add(viewer);
        startWebSocketKeepalive(viewer, () => viewer.terminate());
        viewer.on("error", () => viewer.terminate());
        viewer.on("close", () => {
          viewers.delete(viewer);
          announced.delete(viewer);
        });
        viewer.on("message", (data) => {
          const announcement = parseAvatarAnnouncement(data);
          if (!announcement) {
            viewer.close(1003, "unsupported_message");
            return;
          }
          announced.delete(viewer);
          announced.set(viewer, announcement);
        });
        viewer.send(
          JSON.stringify({
            type: "hello",
            now: Date.now(),
            call: callActive ? "active" : "idle",
            think: thinking,
            // Tells a viewer that this feed takes its list of avatars; an older feed closed
            // any viewer that sent one.
            avatars: true,
          }),
        );
        if (canvas) {
          viewer.send(JSON.stringify(canvas));
        }
      });
      return true;
    },
    setCanvas(this: void, view: CanvasView) {
      if (canvas?.active !== view.active || canvas.orientation !== view.orientation) {
        canvas = view;
        broadcast(view);
      }
    },
    sink: {
      setCallActive(active) {
        if (callActive === active) {
          return;
        }
        callActive = active;
        if (!active) {
          thinking = false;
        }
        broadcast({ type: "call", state: active ? "active" : "idle" });
      },
      speak(audio, startsAtMs) {
        setThinking(false);
        // Analysis keeps the loudness reference current even while nobody is watching.
        const levels = analyze(audio);
        if (levels.length > 0) {
          broadcast({
            type: "speak",
            at: Math.round(startsAtMs),
            hopMs: VOICE_LEVEL_HOP_MS,
            levels,
          });
        }
      },
      clear() {
        broadcast({ type: "clear" });
      },
      hear(audio) {
        const levels = analyzeHeard(audio);
        // Most of a call is the caller's silence, and viewers treat no message as silence.
        if (levels.some((level) => level > 0)) {
          broadcast({ type: "hear", at: Date.now(), hopMs: VOICE_LEVEL_HOP_MS, levels });
        }
      },
      providerEvent(type) {
        if (type === "input_audio_buffer.speech_stopped") {
          setThinking(true);
        } else if (type === "input_audio_buffer.speech_started") {
          setThinking(false);
        }
      },
      glance() {
        broadcast({ type: "glance" });
      },
      chooseAvatar(wanted?: string) {
        // A camera announces when a call opens it, so the last announcement is the one on screen.
        const onScreen = [...announced.values()].at(-1);
        if (!onScreen) {
          return { ok: false, error: "No avatar that can be changed is on screen right now." };
        }
        if (wanted === undefined) {
          return { ok: true, ...onScreen };
        }
        const key = wanted.trim().toLowerCase();
        // A name wins over a title, so one avatars title cannot take anothers name.
        const choice =
          onScreen.avatars.find((avatar) => avatar.name === key) ??
          onScreen.avatars.find((avatar) => avatar.title.toLowerCase() === key);
        if (!choice) {
          return {
            ok: false,
            error: "There is no avatar by that name.",
            avatars: onScreen.avatars,
          };
        }
        broadcast({ type: "avatar", name: choice.name });
        // The viewer announces again once it has switched. Until then this is the best answer;
        // a viewer that could not switch corrects it with that announcement.
        onScreen.showing = choice.name;
        return { ok: true, showing: choice.name };
      },
    } satisfies FaceTimeAvatarSink,
    close() {
      for (const viewer of viewers) {
        viewer.close(1001, "avatar feed stopped");
      }
      viewers.clear();
      announced.clear();
    },
  };
}

export type FaceTimeAvatarFeed = ReturnType<typeof createFaceTimeAvatarFeed>;
