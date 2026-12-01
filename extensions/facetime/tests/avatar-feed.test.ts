import { once } from "node:events";
import { copyFileSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { useAutoCleanupTempDirTracker } from "openclaw/plugin-sdk/test-env";
import { rawDataToString } from "openclaw/plugin-sdk/webhook-ingress";
import { WebSocket } from "openclaw/plugin-sdk/websocket-runtime";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createFaceTimeAvatarFeed, type FaceTimeAvatarFeed } from "../src/avatar-feed.js";

const shippedPage = resolve(fileURLToPath(import.meta.url), "..", "..", "assets", "avatar.html");
const tempDirs = useAutoCleanupTempDirTracker(afterEach);
// The start of an MP4 file: a box length, "ftyp", then the brand.
const LOOP_STUB = Buffer.from("\0\0\0\x18ftypisom\0\0\0\0isomavc1", "latin1");

// 100 ms of a loud 300 Hz tone: five complete voice-level hops.
function speech(): Buffer {
  const audio = Buffer.alloc(2_400 * 2);
  for (let index = 0; index < 2_400; index += 1) {
    audio.writeInt16LE(
      Math.round(12_000 * Math.sin((2 * Math.PI * 300 * index) / 24_000)),
      index * 2,
    );
  }
  return audio;
}

describe("FaceTime avatar feed", () => {
  let feed: FaceTimeAvatarFeed;
  let server: Server;
  let port: number;
  const sockets: WebSocket[] = [];

  let loopFile: string;

  beforeEach(async () => {
    // The shipped page beside a stand-in for the loop video, which is rendered at build time.
    const pluginRoot = tempDirs.make("openclaw-facetime-avatar-");
    mkdirSync(join(pluginRoot, "assets"));
    copyFileSync(shippedPage, join(pluginRoot, "assets", "avatar.html"));
    loopFile = join(pluginRoot, "assets", "avatar-loop.mp4");
    writeFileSync(loopFile, LOOP_STUB);
    feed = createFaceTimeAvatarFeed({ pluginRoot });
    server = createServer((req, res) => void feed.handleRequest(req, res));
    server.on("upgrade", (req, socket, head) => feed.handleUpgrade(req, socket, head));
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    port = (server.address() as AddressInfo).port;
  });
  afterEach(async () => {
    for (const socket of sockets.splice(0)) {
      socket.terminate();
    }
    feed.close();
    server.close();
    await once(server, "close");
  });

  const get = (method: string, headers: IncomingHttpHeaders = {}, path = "/facetime/avatar") =>
    new Promise<{ status: number; headers: IncomingHttpHeaders; body: string }>((done, fail) => {
      const req = request({ host: "127.0.0.1", port, path, method, headers });
      req.on("error", fail);
      req.on("response", (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => (body += chunk));
        res.on("end", () => done({ status: res.statusCode ?? 0, headers: res.headers, body }));
      });
      req.end();
    });

  // Messages are queued from the first byte so a test cannot miss one sent before it awaits.
  const watch = (headers: Record<string, string> = {}) => {
    const socket = new WebSocket(`ws://127.0.0.1:${port}/facetime/avatar`, { headers });
    sockets.push(socket);
    const queue: unknown[] = [];
    const waiters: Array<(message: unknown) => void> = [];
    socket.on("message", (data) => {
      const message: unknown = JSON.parse(rawDataToString(data));
      const waiter = waiters.shift();
      if (waiter) {
        waiter(message);
      } else {
        queue.push(message);
      }
    });
    return {
      socket,
      next: () =>
        new Promise<unknown>((done) => {
          if (queue.length > 0) {
            done(queue.shift());
          } else {
            waiters.push(done);
          }
        }),
      closed: new Promise<number>((done) => {
        socket.on("close", (code) => done(code));
        socket.on("unexpected-response", (_req, res) => done(res.statusCode ?? 0));
        socket.on("error", () => undefined);
      }),
    };
  };

  it("serves the shipped avatar page with a policy that forbids external loads", async () => {
    const page = await get("GET");

    expect(page.status).toBe(200);
    expect(page.headers["content-type"]).toBe("text/html; charset=utf-8");
    expect(page.headers["content-security-policy"]).toBe(
      "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; media-src blob:",
    );
    expect(page.headers["cache-control"]).toBe("no-store");
    expect(page.body).toContain("<canvas");
    expect(page.body).not.toMatch(/(?:src|href)\s*=\s*["']?https?:/iu);
    expect((await get("POST")).status).toBe(405);
  });

  it("serves the loop video the page plays, to local viewers only", async () => {
    const path = "/facetime/avatar/loop.mp4";
    const loop = await get("GET", {}, path);

    expect(loop.status).toBe(200);
    expect(loop.headers["content-type"]).toBe("video/mp4");
    expect(loop.headers["content-length"]).toBe(String(LOOP_STUB.byteLength));
    expect(loop.body).toBe(LOOP_STUB.toString("utf8"));
    const head = await get("HEAD", {}, path);
    expect(head.headers["content-length"]).toBe(loop.headers["content-length"]);
    expect(head.body).toBe("");
    expect((await get("GET", { "x-forwarded-for": "203.0.113.7" }, path)).status).toBe(403);

    // A package built without the rendered video: the page falls back to a plain glow.
    rmSync(loopFile);
    expect((await get("GET", {}, path)).status).toBe(404);
  });

  it("streams call state and scheduled voice levels to a viewer and clears them on clear", async () => {
    const viewer = watch();
    expect(await viewer.next()).toEqual({
      type: "hello",
      now: expect.any(Number),
      call: "idle",
      think: false,
      avatars: true,
    });

    feed.sink.setCallActive(true);
    feed.sink.setCallActive(true);
    feed.sink.speak(speech(), 1_700_000_000_123.4);
    feed.sink.clear();
    feed.sink.setCallActive(false);

    expect(await viewer.next()).toEqual({ type: "call", state: "active" });
    expect(await viewer.next()).toEqual({
      type: "speak",
      at: 1_700_000_000_123,
      hopMs: 20,
      levels: [100, 100, 100, 100, 100],
    });
    expect(await viewer.next()).toEqual({ type: "clear" });
    expect(await viewer.next()).toEqual({ type: "call", state: "idle" });

    // A viewer that connects mid-call learns the current state from its first message.
    feed.sink.setCallActive(true);
    expect(await watch().next()).toMatchObject({ type: "hello", call: "active" });
  });

  it("tells a viewer when the caller is heard, when the agent thinks, and when it looks", async () => {
    const viewer = watch();
    await viewer.next();

    feed.sink.setCallActive(true);
    feed.sink.hear(Buffer.alloc(2_400 * 2)); // the caller's silence sends nothing
    feed.sink.hear(speech());
    feed.sink.providerEvent("input_audio_buffer.speech_stopped");
    feed.sink.providerEvent("input_audio_buffer.speech_stopped");
    // A look ends one response and answers in the next: the wait is not over yet.
    feed.sink.providerEvent("response.done");
    const lateViewer = watch();
    expect(await lateViewer.next()).toMatchObject({ type: "hello", call: "active", think: true });
    feed.sink.glance();
    feed.sink.speak(speech(), 1_700_000_000_000); // an answer ends the thinking

    expect(await viewer.next()).toEqual({ type: "call", state: "active" });
    expect(await viewer.next()).toEqual({
      type: "hear",
      at: expect.any(Number),
      hopMs: 20,
      levels: [100, 100, 100, 100, 100],
    });
    expect(await viewer.next()).toEqual({ type: "think", on: true });
    expect(await viewer.next()).toEqual({ type: "glance" });
    expect(await viewer.next()).toEqual({ type: "think", on: false });
    expect(await viewer.next()).toMatchObject({ type: "speak" });
  });

  it("closes a viewer that sends anything but its avatars, without disturbing the others", async () => {
    const talker = watch();
    const listener = watch();
    await Promise.all([talker.next(), listener.next()]);

    talker.socket.send("anything");
    expect(await talker.closed).toBe(1003);

    feed.sink.clear();
    expect(await listener.next()).toEqual({ type: "clear" });
  });

  it("lists the avatars a viewer announces and asks every viewer to switch", async () => {
    const mask = { name: "mask", title: "Mask", about: "A dot-matrix face." };
    const iris = { name: "iris", title: "Iris", about: "One luminous eye: it narrows (a lot)." };
    expect(feed.sink.chooseAvatar()).toEqual({ ok: false, error: expect.any(String) });

    const camera = watch();
    const page = watch();
    await Promise.all([camera.next(), page.next()]);
    camera.socket.send(JSON.stringify({ type: "avatars", showing: "mask", avatars: [mask, iris] }));
    await expect
      .poll(() => feed.sink.chooseAvatar())
      .toEqual({ ok: true, showing: "mask", avatars: [mask, iris] });

    // The agent may say the title it was told instead of the name.
    expect(feed.sink.chooseAvatar(" Iris ")).toEqual({ ok: true, showing: "iris" });
    expect(await camera.next()).toEqual({ type: "avatar", name: "iris" });
    expect(await page.next()).toEqual({ type: "avatar", name: "iris" });
    expect(feed.sink.chooseAvatar()).toMatchObject({ showing: "iris" });

    expect(feed.sink.chooseAvatar("moon")).toEqual({
      ok: false,
      error: expect.any(String),
      avatars: [mask, iris],
    });

    // The camera stops with the call's video: nothing is left to change.
    camera.socket.close();
    await expect.poll(() => feed.sink.chooseAvatar().ok).toBe(false);
  });

  it("switches by name before title, and takes the largest inventory it allows", async () => {
    // 24 avatars whose text is 160 three-byte letters each: about 24 KiB on the wire.
    const text = "\u8a9e".repeat(160);
    const avatars = Array.from({ length: 24 }, (_, index) => ({
      name: `look-${index}`,
      title: text,
      about: text,
    }));
    // The first avatar is titled with the second one's name.
    avatars[0] = { name: "mask", title: "Iris", about: text };
    avatars[1] = { name: "iris", title: "Eye", about: text };

    const camera = watch();
    await camera.next();
    camera.socket.send(JSON.stringify({ type: "avatars", showing: "mask", avatars }));
    await expect
      .poll(() => feed.sink.chooseAvatar())
      .toEqual({ ok: true, showing: "mask", avatars });

    expect(feed.sink.chooseAvatar("iris")).toEqual({ ok: true, showing: "iris" });
    expect(feed.sink.chooseAvatar("eye")).toEqual({ ok: true, showing: "iris" });
  });

  it.each([
    {
      type: "avatars",
      showing: "moon",
      avatars: [{ name: "mask", title: "Mask", about: "A face." }],
    },
    {
      type: "avatars",
      showing: "mask",
      avatars: [{ name: "mask", title: "Mask", about: "A\nface" }],
    },
    {
      type: "avatars",
      showing: "Mask",
      avatars: [{ name: "Mask", title: "Mask", about: "A face." }],
    },
    {
      type: "avatars",
      showing: "mask",
      avatars: [{ name: "mask", title: "<b>", about: "A face." }],
    },
  ])("closes a viewer whose avatars are not short plain text (%#)", async (announcement) => {
    const viewer = watch();
    await viewer.next();

    viewer.socket.send(JSON.stringify(announcement));

    expect(await viewer.closed).toBe(1003);
    expect(feed.sink.chooseAvatar().ok).toBe(false);
  });

  it.each<Record<string, string>>([
    { "x-forwarded-for": "203.0.113.7" },
    { forwarded: "for=203.0.113.7" },
  ])("refuses a viewer that arrives through a proxy (%j)", async (headers) => {
    expect((await get("GET", headers)).status).toBe(403);
    expect(await watch(headers).closed).toBe(403);
  });
});
