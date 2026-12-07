# OpenClaw FaceTime

Experimental FaceTime carrier plugin for a dedicated Apple Silicon
Mac. The public setup, security, operation, and removal guides are:

- <https://docs.openclaw.ai/plugins/facetime>
- <https://docs.openclaw.ai/plugins/facetime-recovery>

Install the plugin from npm. Its signed and notarized native helpers are released
separately from `openclaw/openclaw-facetime`:

```bash
openclaw plugins install @openclaw/facetime
brew install openclaw/tap/openclaw-facetime
openclaw gateway restart
```

## Ownership boundaries

- `src/call-lifecycle.ts` owns the closed carrier/model state machine,
  generation fencing, serialized native commands, and the complete alias index.
- `src/pending-dial-store.ts` persists the one exact approved pending dial in
  plugin-owned SQLite state. Current hosts execute these operations in the
  shared-state worker, preserving write order and conditional dial-ID cleanup.
  Runtime startup, helper dispatch, and shutdown await the required publications.
  Pending outbound calls reserve admission while persistence waits, preserving the
  same incoming-call policy before and after durable publication.
  The plugin releases with its host and requires the host's V2 state API.
- `src/helper-rpc.ts` owns bounded loopback IPC with mutual authentication,
  connection-epoch message MACs, replay sequencing, and typed native
  postcondition projection.
- `src/helper-supervisor.ts` owns serialized LLDB injection and joins
  in-flight work on stop.
- `src/audio-pump.ts` owns bounded native capture, SoX playback, and child
  teardown.
- `openclaw/openclaw-facetime` owns the native process tap and injected helper.
  This plugin validates native protocol version 1 and verifies the helper
  signature before activation.
- `src/talk-driver.ts` owns provider response/tool generations and exact agent
  consult cancellation; `src/talk-response-playback.ts` follows the response the
  caller is hearing on the call's media clock.
- `src/talk-voice.ts` owns the model's `facetime_voice` tool and the mid-call voice
  change, which hands the call to a second provider session in the new voice.
- `src/talk-character.ts` owns character voices (`realtime.characterVoices`). It wraps
  the response playback: while a character is on it drops the model's audio and speaks
  the model's words through a text-to-speech provider, one reply after another.
- `src/talk-interruption.ts` owns interruptions when `realtime.interruption` is set:
  the hold a caller must speak through, the stop words, and the model's
  `facetime_group_mode` tool.
- `src/call-participants.ts` keeps the people the native helper reports on a call and
  picks the speaker of a caller turn from their audio priority;
  `src/talk-participants.ts` is the realtime voice mode's use of it, and
  `src/talk-floor.ts` joins it to interruptions, so a group call turns group mode on.
- `src/video-capture.ts` owns the optional call-window capture child and its single
  in-memory frame; `src/talk-vision.ts` owns the model's `facetime_look` tool.
- `src/avatar-feed.ts` owns the optional `/facetime/avatar` page and its view-only
  loopback feed; `src/avatar-voice-level.ts` turns model speech into the level that
  lights it. `scripts/avatar-loop/` renders the page's loop video.

Carrier hangup is terminal only after a native ended event or stable complete
topology absence. A helper reply only acknowledges the request. Capture death,
Gateway handoff, and unproven shutdown escalate before local suppression is
released.

## Configuration

`helper.trustedTeamId` is an optional Apple Team ID for locally signed native
helpers. It takes exactly 10 uppercase letters or digits and has no default.
The released helper uses the OpenClaw Foundation Developer ID and requires
Apple notarization. With a trusted team configured, the plugin also accepts a
local helper when strict signature verification confirms an Apple trust anchor
and that exact team in the signing certificate. The local path skips
notarization, emits a warning, and shows the team ID in preflight.

```bash
openclaw config set plugins.entries.facetime.config.helper.trustedTeamId ABCDE12345
```

`ownerHandles` is the only caller list. Every accepted identity receives owner
authority. `realtime.toolPolicy` is one of `safe-read-only`, `owner`, or `none`;
invalid explicit values fail validation.
`realtime.provider`, `realtime.model`, and `realtime.voice` are optional
session overrides. Registered realtime providers own auto-selection,
authentication, and their model and voice defaults.

`realtime.characterVoices` is optional: text-to-speech settings by name, each a voice
the agent can switch to during a call beside the provider's own. See
[Add a character voice](https://docs.openclaw.ai/plugins/facetime#add-a-character-voice).

`realtime.interruption` is optional and changes nothing while it is unset: the voice
provider then stops the agent at the first caller sound. Set (an empty object is
enough), the plugin decides instead. A caller interrupts by speaking for longer than
the hold: `holdMs` (default 0, so a call with one person behaves as before) or, once
the agent has turned group mode on with its `facetime_group_mode` tool,
`groupHoldMs` (default 1500). A shorter sound is ignored and the agent finishes its
sentence, unless the caller's words contain one of `words` (default: the agent's
name, "stop", "wait", "hold on"), which stop it as soon as they are transcribed.
Group mode is per call and starts off. The call turns it on by itself when the
native helper reports more than one other person, and off when one is left; the
agent turns it on with its tool when it learns that several people share one phone,
or is asked to. A reply to an ignored sound waits for
the reply being heard to end, and only one reply waits at a time: later ones are
dropped (`reply dropped: one already queued` in the timeline) until it has started.
A short remark that stops the agent with a stop word is not answered by itself; the
caller has the floor and what they say next is.

A native helper that reports participants gives each call a list of the people on
it. On a call with more than one other person the plugin names the speaker of each
caller turn: the participant whose device reported the highest audio priority while
the turn was spoken, when that lead is clear. Chained mode sends the agent
`[Name] words`; realtime mode writes the same into the call's transcript, gives it
to the agent a consult asks, and offers the model a `facetime_participants` tool
(who is on the call, who the owner is, who spoke last). A name comes from
`participants.names` (handle to name), then from the Mac's Contacts when the
FaceTime app may already read them, then from the end of the handle ("caller ending
0142"); a whole handle never reaches the model, and the Gateway log gets counts
only. People who share one phone are one participant. With a helper that does not
report participants none of this is active.

`vision.enabled` and `avatar.enabled` default to `false`. Vision lets the agent look
at the caller's FaceTime video on demand; it needs the `facetime-video-capture`
native helper and a realtime model that accepts images. The avatar serves a
looping abstract head, lit by the agent's voice, for a local OBS browser source. Neither can fail a call. See
[the design](docs/vision-and-avatar.md) and
[test plan](docs/vision-and-avatar-test-plan.md).

`voice.mode` is `realtime` (the default) or `chained`. Chained mode runs speech to
text, then a turn of the agent's own session, then text to speech, each stage
chosen under `voice.stt`, `voice.agent`, and `voice.tts`. It is slower, and the
agent itself answers. See [chained voice mode](docs/chained-voice.md).

The helper endpoint is not configurable. Node and the native helper consume
`helper-endpoint.json`, bind loopback only, and derive the port from the user ID.
The helper creates each connection epoch and authenticates the Gateway before
accepting commands; every command, response, and event is direction-bound and
strictly sequenced within that epoch.

## Development checks

```bash
node scripts/run-vitest.mjs extensions/facetime
sh -n extensions/facetime/scripts/*.sh
(cd extensions/facetime && npm pack --dry-run)
```

Do not run live calls, install/uninstall the driver, change SIP, enable developer
tools, or modify TCC during automated validation.

## Native and licensing boundary

The privileged driver script pins BlackHole v0.7.1 and its SHA-256, builds the
renamed `OpenClawBridge.driver` in a root-only temporary directory, and accepts
no caller-built artifact, digest, or compiler path. Before compilation it
requires the Xcode bundle at its actual filesystem path and its selected build tools to be
Apple-signed, root-owned, and not group/world writable, then performs a
transactional swap. Generated BlackHole/driver artifacts are GPL-3.0 and are
excluded from the package. See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

The separately released Objective-C and Swift native sources, their adapted
third-party notices, and their signing pipeline live in
`openclaw/openclaw-facetime`.

## FaceTime canvas

The canvas adds an activity rail and a shared document over the LuxCamera avatar. The Gateway
starts `LuxCamera canvas` when call media becomes active and stops it on hangup. For orientation
changes, enable the existing avatar feed (`avatar.enabled`). The renderer uses the canvas shell on
loopback and receives a fresh access token per Gateway start. Redacted activity and the shared
document are visible by default on every call, including group calls and calls with an unknown
roster.

All canvas networking is opt-in. This plugin config enables the loopback canvas, the call
Gateway subscription, and the optional tailnet command listener.

```json5
{
  avatar: { enabled: true },
  canvas: {
    enabled: true,
    rendererBinary: "/Applications/LuxCamera.app/Contents/MacOS/LuxCamera",
    gateway: {
      enabled: true,
      url: "ws://<gateway-host>:<port>/ws",
      tokenEnv: "FACETIME_CANVAS_GATEWAY_TOKEN",
    },
    ingress: {
      enabled: true,
      host: "<mac-tailnet-ip>",
      port: 18795,
      allowPeers: ["<gateway-tailnet-ip>"],
    },
  },
}
```

Set `canvas.gateway.url` before enabling the Gateway subscription. The command listener requires
`canvas.ingress.host` and at least one address in `canvas.ingress.allowPeers`.

Provision a paired `operator` device credential carrying `operator.sessions.read` with read access
to the materialized `agent:main:main` session on the event Gateway. Set the paired device token in
`FACETIME_CANVAS_GATEWAY_TOKEN` on the Mac and use the same local OpenClaw device identity that was
paired. The client requests only `operator.sessions.read`, uses `sessions.messages.subscribe` in
`narration` mode, and disconnects while explicit privacy is on. `operator.read` also admits the subscription but
grants broader read access. The observer doesn't use a shared Gateway token or escalate on failure.
Use `wss://` for routes outside a trusted private network. The event Gateway's proxy must forward
WebSocket upgrades on the configured path and preserve the Gateway's device-auth handshake.

The rail can show work from the subscribed main session during the call. Narration mode strips tool
arguments at the Gateway, so remote pills normally show tool names and timing. Local tool activity
can add redacted targets. During a realtime consult, the call gives a short spoken update about
every 20 seconds when the voice is free. It names the redacted local or remote tool and elapsed
time, or says it is still checking with the main agent when there is no tool activity. The caller
can also ask `facetime_progress` for the latest observed activity. Group calls follow the same rules.

Use `facetime_canvas` with `action: "privacy", mode: "private"` to hide the rail and document and
pause spoken progress. Use `mode: "shared"` to resume and show the document again. Canvas
commands can update the hidden document while privacy is on. The Gateway logs roster counts and
group mode, privacy switches, renderer exits, and per-call pill and progress totals.

Set `FACETIME_CANVAS_TOKEN` on both hosts for the tailnet command listener. Run the package's
`scripts/facetime-canvas` with `set_doc`, `patch`, `exec_js`, `viewport`, or `clear`. The CLI reads a
JSON object from a file or stdin, up to 512 KiB. Set `FACETIME_CANVAS_URL` to the listener's full
endpoint, such as `http://<mac-tailnet-ip>:18795/facetime/canvas`. Commands and documents are kept in call memory and cleared on hangup. `set_doc` replaces the
canvas in an isolated frame, including its scripts and timers. The frame cannot read the activity
rail. Its content security policy blocks network fetches and external resources. It permits data
and blob images and media, and the redactor still applies to the submitted source.

```sh
printf '%s\n' '{"html":"<h1>Review queue</h1>","title":"Review queue","orientation":"landscape"}' |
  scripts/facetime-canvas set_doc
printf '%s\n' '{"ops":[{"op":"set_text","selector":"h1","text":"Checks complete"}]}' |
  scripts/facetime-canvas patch
scripts/facetime-canvas clear
```
