---
summary: "Set up FaceTime voice calls with your OpenClaw agent on a Mac"
read_when:
  - You want to configure FaceTime calls with your OpenClaw agent
  - You need to install the native helper and configure Mac audio
title: "FaceTime plugin"
sidebarTitle: "FaceTime (experimental)"
doc-schema-version: 1
---

Connect FaceTime to your OpenClaw agent for two-way voice conversations. The
plugin automatically answers calls from your configured handles and lets your
agent call you with approval. A realtime voice provider handles speech, and your
OpenClaw agent handles requests that need tools or memory.

**Status: experimental, disabled by default.** Run the Gateway and native helper
on the same Mac, in the same signed-in user session. Configure FaceTime under
`plugins.entries.facetime`, not as a messaging channel.

<Warning>
FaceTime integration uses private Apple APIs and injects a helper into Apple call
applications. It requires reduced SIP debugging protections. Use a dedicated,
up-to-date Mac that you physically control. OpenClaw does not change SIP,
developer-tools access, or macOS privacy permissions automatically.
</Warning>

## Requirements

- An Apple Silicon Mac running macOS 14.4 or later.
- The current OpenClaw host release, matching the bundled plugin.
- FaceTime signed in to your Apple Account on the Gateway Mac.
- Full Xcode installed at `/Applications/Xcode.app`.
- The FaceTime plugin and matching signed native companion.
- A realtime voice provider with working credentials.
- An administrator account for the audio driver and Mac setup.

Everyone on a call must consent to having their audio processed by the voice
provider.

Keep calls one-to-one. The configured handle authorizes the call; the integration
does not authenticate each speaker or check the membership of a group call. Do
not add other participants to a call with agent tool access.

## Install the plugin and native companion

Run these commands on the Gateway Mac:

```bash
openclaw plugins install @openclaw/facetime
brew install openclaw/tap/openclaw-facetime
```

The native companion is maintained in
[openclaw/openclaw-facetime](https://github.com/openclaw/openclaw-facetime).
Use its matching signed release. If the package or formula is not available,
installation cannot continue until it is published.

## Configure owner identities

Add your FaceTime email address or full international phone number to
`ownerHandles`. Only listed handles can use the integration. Every listed handle
has owner authority; there is no guest tier.

Merge this into your OpenClaw configuration. Preserve existing plugin entries
and add `facetime` to your existing `plugins.allow` list if you use one.

```json5
{
  plugins: {
    allow: ["facetime"],
    entries: {
      facetime: {
        enabled: true,
        config: {
          ownerHandles: ["owner@example.com", "+12065550123"],
          realtime: {
            provider: "openai",
            sessionKey: "main",
            toolPolicy: "owner",
          },
        },
      },
    },
  },
}
```

### Configure voice credentials

The example selects OpenAI for realtime speech. Voice credentials are separate
from your text agent's login. Configure credentials supported by the selected
realtime provider; a text-agent subscription alone may not provide voice access.

Provider authentication uses the agent selected by `realtime.sessionKey`. For
OpenAI, that agent's API-key auth profile can supply voice credentials when no
plugin-specific API key is configured.

For an environment-backed OpenAI API key, merge this additional configuration:

```json5
{
  secrets: {
    providers: {
      voiceenv: { source: "env", allowlist: ["OPENAI_API_KEY"] },
    },
  },
  plugins: {
    entries: {
      facetime: {
        config: {
          realtime: {
            providers: {
              openai: {
                apiKey: { source: "env", provider: "voiceenv", id: "OPENAI_API_KEY" },
              },
            },
          },
        },
      },
    },
  },
}
```

Make `OPENAI_API_KEY` available to the Gateway process, not just your terminal.
You can also reuse an existing file-backed or other supported
[SecretRef](/gateway/secrets) instead of storing the key in configuration.

### Choose the agent and tool access

`realtime.sessionKey` defaults to `main`, which selects the default agent. To
choose another agent, use an agent-qualified key such as `agent:assistant:main`,
replacing `assistant` with its configured ID.

Each call uses a separate consult session. It can inherit context from the
selected source session without adding the call's turns to that chat. The
agent's workspace, tool credentials, and approval policies still apply.

Choose a `realtime.toolPolicy`:

| Value             | Behavior                                                                                                                             |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `owner` (default) | Use the selected agent's normal tools and approval checks.                                                                           |
| `safe-read-only`  | Limit agent requests to a fixed set of file, search, web-fetch, and memory tools. Other plugin tools are not included automatically. |
| `none`            | Disable agent consults. Voice conversation and call control remain available.                                                        |

Invalid policy values are rejected. Only add your own identities to
`ownerHandles`, even when choosing a restricted tool policy.

### Choose a voice

Set `realtime.provider` explicitly to keep provider selection consistent.
`realtime.model` and `realtime.voice` are optional; when omitted, the selected
provider supplies its defaults. Set a supported voice explicitly if you do not
want to follow changes to the provider's default voice.

If `realtime.provider` is omitted, the registered realtime providers select the
provider automatically. OpenAI is an example here, not the plugin's default.

During a call you can ask the agent which voices it has, or ask it to switch to
one by name. A realtime session cannot change its voice once it has spoken, so the
call moves to a new provider session in the voice you asked for. The agent keeps
what was said so far and confirms the change in its new voice. Whatever it was
saying at that moment is cut off, and an agent request still running is dropped, so
ask again if you were waiting on one. The new voice lasts until the call ends; the
next call starts in `realtime.voice` again. If the new session cannot start, the
call carries on in the voice it had and the agent says so.

This works when the realtime provider lists voices for the selected model; it needs
no setting. The [call timeline](#call-timeline-and-records) records each change as
`voice changed: <old> -> <new>`.

### Add a character voice

A realtime model speaks only in its provider's voices. `realtime.characterVoices` adds
voices from a text-to-speech provider, each under the name the agent switches to:

```json5
{
  plugins: {
    entries: {
      facetime: {
        config: {
          realtime: {
            characterVoices: {
              mouse: {
                provider: "elevenlabs",
                providers: {
                  elevenlabs: { voiceId: "<voice id>", modelId: "eleven_flash_v2_5" },
                },
              },
            },
          },
        },
      },
    },
  },
}
```

Each value is text-to-speech settings laid over the Gateway's own `tts` settings, the
way `voice.tts` is in [chained mode](#let-the-agent-itself-answer-chained-mode). The
provider needs its credentials on the Gateway, for example `ELEVENLABS_API_KEY`.

Ask the agent to switch to the voice by name during a call. While a character is on:

- The realtime model still hears you and answers. The call drops the model's own audio
  and speaks its words in the character's voice. The provider session stays, so nothing
  said is lost and no agent request is dropped.
- Replies start a little later, by the time the text-to-speech provider takes for the
  first sentence. The realtime provider still bills for the audio it generated.
- When you interrupt, the agent stops, but the realtime model is not told how much of
  its reply you heard.
- Ask for one of the provider's voices to go back. A character lasts until the call
  ends.

Before the agent confirms the change, the voice speaks one word that nobody hears. If
that fails, the call keeps the voice it had and the agent says so. If a character stops
working later in the call, the next reply is in the model's own voice again. A character
cannot take the name of a provider voice. The timeline records
`character voice: <n> chars to <n>ms of audio in <n>ms` for each sentence.

### Make the agent harder to interrupt

By default the realtime provider stops the agent the moment it hears the caller: any sound
cuts the reply off. That suits a call with one person. On a call with several people a cough,
a "thanks" or two people talking to each other keeps cutting the agent off. Set
`realtime.interruption` to have the plugin decide instead:

```json5
{
  plugins: {
    entries: {
      facetime: {
        config: {
          realtime: {
            interruption: { holdMs: 0, groupHoldMs: 1500 },
          },
        },
      },
    },
  },
}
```

- `holdMs` (default 0) is how long a caller must speak before the agent stops. At 0 the first
  sound stops it, as before.
- `groupHoldMs` (default 1500) replaces `holdMs` once group mode is on. Group mode is per call
  and starts off. With a native companion that reports the people on a call, the call turns it
  on by itself when more than one other person has joined and off when one is left. The agent
  also turns it on with its `facetime_group_mode` tool when it learns that several people share
  one phone, or when a caller asks for it, and off again when asked.
- `words` are words or phrases that stop the agent even in a sound shorter than the hold. They
  act when the caller's words have been transcribed, a moment after the sound ends. The default
  is the agent's name, "stop", "wait" and "hold on".

A sound shorter than the hold does not stop the agent. The provider may still answer it; that
reply waits for the one being heard to end. Only one reply waits at a time, and further ones
are not played. A short remark that stops the agent with one of `words` is not answered by
itself: the caller has the floor, and what they say next is answered.

The [call timeline](#call-timeline-and-records) records `group mode on` and `off`,
`interruption after <hold>ms of caller speech`,
`interruption ignored: <n>ms of caller sound, under <hold>ms`, `interruption by a stop word`,
`reply dropped: one already queued` and `reply not started: the agent was still answering`
(an ignored sound ended while the agent's reply was still being generated, so the provider
made no reply to it). With `realtime.interruption` unset none of this
applies. It has no effect in chained mode, which has `voice.bargeIn`.

### Know who is speaking on a group call

A native companion that reports the people on a call lets the plugin tell them apart. This
needs no setting. On a call with more than one other person:

- Each caller turn is given to the agent with its speaker's name in square brackets, such as
  `[Ada] what time is it`. Chained mode sends that as the turn. Realtime mode writes it to the
  call's transcript, passes it to the agent a consult asks, and offers the voice model a
  `facetime_participants` tool that lists who is on the call, which of them is the owner, and
  who spoke last.
- The speaker is the person whose device reported the most voice activity while the turn was
  spoken. When two people talk at once and neither clearly leads, the turn has no name.
- People who share one phone count as one person.

Names come from `participants.names`, then from the Mac's Contacts when the FaceTime app
already has access to them, and otherwise from the end of the handle ("caller ending 0142").
A whole phone number or email address is never given to the model, and the Gateway log
records only how many people are on a call.

```json5
{
  plugins: {
    entries: {
      facetime: {
        config: {
          participants: {
            names: { "+15555550142": "Ada", "sam@example.com": "Sam" },
          },
        },
      },
    },
  },
}
```

A named speaker has the same access to the agent as the owner: the name tells the agent who
is asking, and does not limit what a guest may ask for.

### Let the agent itself answer (chained mode)

By default one realtime voice model hears you and speaks, and consults your agent when a
request needs tools, memory or current facts. Set `voice.mode` to `chained` to have the agent
itself answer instead: your speech becomes text, the text is an ordinary turn of the agent's
session, and the reply is spoken by a text-to-speech voice. It is slower, by the time the
agent takes to answer.

```json5
{
  plugins: {
    entries: {
      facetime: {
        config: {
          voice: {
            mode: "chained",
            stt: { provider: "deepgram", providers: { deepgram: {} } },
            tts: { provider: "elevenlabs" },
          },
        },
      },
    },
  },
}
```

- **Speech to text** (`voice.stt.provider`): `local`, or a realtime transcription provider
  such as `openai`, `deepgram`, `elevenlabs`, `xai` or `mistral`. With `local`, the Mac finds
  the end of each turn and transcribes it through `voice.stt.local`: the host's audio
  transcription (`backend: "media"`), an OpenAI-compatible endpoint such as a Whisper or
  Parakeet server on the same Mac (`"http"`), or a command line (`"command"`).
- **The agent** (`voice.agent`): turns run as the owner in a session for the call, under
  `realtime.toolPolicy`. `voice.agent.sessionKey` names another session, and
  `voice.agent.history: "none"` sends each turn alone, for an agent whose model is itself a
  session that remembers.
- **Text to speech** (`voice.tts`): the same shape as the host `tts` settings, applied to
  calls only.

Speaking over a reply stops it (`voice.bargeIn`). What you say while the agent is working is
sent as your next turn. The call timeline gets a `turn timing` line per turn with the time of
each stage. `openclaw gateway call facetime.voiceProbe --json` runs the stages with no call.
Vision and changing voice during a call belong to the realtime model and are not available in
chained mode. The plugin's `docs/chained-voice.md` has every setting.

### See the caller and show an avatar

Two optional features extend a video call. Both are off by default and neither can
fail or end a call: if one stops working, the call continues as a voice call.

```json5
{
  plugins: {
    entries: {
      facetime: {
        config: {
          vision: { enabled: true },
          avatar: { enabled: true },
        },
      },
    },
  },
}
```

**Vision** lets the agent look at the caller's FaceTime video: their camera, or
their screen while they share it. The agent looks when you show it something or ask
what it sees; each look sends one frame of the call window to the realtime voice
provider. Frames are kept in memory only, replaced every two seconds, and dropped
when the call ends, unless [call records](#call-timeline-and-records) are on. Vision
needs:

- a native companion that includes the `facetime-video-capture` helper,
- a realtime model that accepts images, such as `gpt-realtime-2.1` or
  `gpt-realtime-2.1-mini` (GPT-Live models are audio-only), and
- the FaceTime call window visible on the Mac's screen.

`facetime.preflight` reports a `video-capture` check when vision is enabled. It does
not fail preflight.

**Avatar** serves a looping abstract head that lights up with the agent's voice at
`http://127.0.0.1:<gateway port>/facetime/avatar`. Add that URL to OBS as a browser
source (1920x1080, 30 FPS) and select OBS Virtual Camera as FaceTime's video input.
The page is reachable only from the Mac itself. Add `?demo=1` to preview it without
a call, and `?offsetMs=<n>` to shift the light if it leads or trails the voice.

### Call timeline and records

Every call writes a timeline to the Gateway log, for tuning how the call feels. Each
line starts with `[facetime] trace <call> +<seconds>` and records one thing: the
provider hearing the caller start or stop speaking, the model's audio starting,
finishing or being cut (with how much was heard and how much was dropped), a tool
call and how long it took, and once a second the audio levels in each direction as
RMS and peak dBFS. These lines hold timings, sizes and levels. They never hold what
was said or seen.

The model hears the caller's voice and nothing else. A caller's phone switches its own
microphone on and off between sentences, and the room noise that comes through when it
switches on can pass for the start of speech: the model would stop talking and answer a
turn in which nobody spoke. So audio quieter than -40 dBFS reaches the model as silence,
and the timeline says `caller voice gate opened` and `closed` around each stretch it let
through. The level lines and the recording keep the line as it was. If a caller is not
heard, compare the two: levels above -40 dBFS with no `opened` line mean the gate, not
the provider, kept the audio back.

To keep the words and pictures as well, turn on call records:

```json5
{
  plugins: {
    entries: {
      facetime: {
        config: {
          callRecords: { enabled: true },
        },
      },
    },
  },
}
```

Each call then gets a folder under
`~/Library/Application Support/OpenClaw/FaceTime/calls/`, named by start time and
call. It holds `timeline.log`, the same timeline plus what the caller and the agent
said, and `look-NN.jpg`, each frame the agent looked at. The folders stay on the Mac,
readable only by its user, and the newest 50 calls are kept.

Set `callRecords: { enabled: true, media: true }` to record the call itself as well. The
folder then also holds `caller.pcm` and `agent.pcm` (each side's voice as raw 24 kHz mono
PCM16, on one clock), `video.mov` (a movie of the FaceTime call window, when vision is
on) and `recording.json`, which is written last and says when each file starts. Recording
runs behind the call and never delays it. Nothing leaves the Mac: compressing, moving or
deleting recordings is yours to arrange, and a long call's files are large.

## Prepare the Mac

After saving your configuration, restart the Gateway and run setup:

```bash
openclaw gateway restart
openclaw gateway call facetime.setup --json
```

Setup reports required actions and can start the native helper, open FaceTime,
and attach the helper. It does not dial a call.

### Enable developer-tools access

From an interactive administrator session, run:

```bash
sudo /usr/sbin/DevToolsSecurity -enable
```

### Allow debugger attachment

The native helper needs to attach to FaceTime. If setup reports that
SIP debugging restrictions block attachment:

1. Shut down the Mac.
2. Hold the power button until startup options appear, then choose **Options**.
3. Open **Utilities > Terminal** in macOS Recovery.
4. Run:

   ```bash
   csrutil enable --without debug
   ```

5. Restart into your normal user session and rerun `facetime.setup`.

This disables SIP's debugging restriction while retaining its other protections.
Do not disable all of SIP or change it to resolve unrelated authentication or
audio-driver errors. If setup cannot determine SIP status, run `csrutil status`
and inspect the result before making changes.

See [FaceTime recovery and removal](/plugins/facetime-recovery) to restore the
standard security settings when you remove the integration.

### Grant permissions and allow incoming calls

Complete macOS permission prompts from the same user session that runs the
Gateway. Check **System Settings > Privacy & Security > Screen & System Audio
Recording** if preflight reports that app-audio capture is blocked.

Setup also checks whether Focus or notification settings can block calls. Allow
FaceTime calls through your active Focus, and enable notifications while sharing
or mirroring the display if setup reports that setting is blocking notifications.

### Install the audio driver

Run the admin-only installer and complete its administrator prompt:

```bash
openclaw gateway call facetime.installDriver --json
openclaw gateway call facetime.driverStatus --json
```

The installer builds a pinned BlackHole-based driver locally using Xcode. It
checks the Xcode installation before building and does not accept a manually
built driver. If installation fails, follow the reported error or the
[driver recovery steps](/plugins/facetime-recovery#recover-a-failed-driver-update).

### Select the call audio devices

In FaceTime, select:

- **Microphone:** `OpenClaw-Mic`.
- **Output:** physical speakers or headphones.

Do not select `OpenClaw-Mic`, `OpenClaw-Feed`, BlackHole, an aggregate device, or a
multi-output device as the call output.

## Inspect and activate

Run setup again after completing the Mac and driver steps, then check audio
readiness:

```bash
openclaw gateway call facetime.setup --json
openclaw gateway call facetime.preflight --json
openclaw gateway call facetime.status --json
```

Resolve reported setup or preflight errors before making a call. These commands
do not dial anyone. `setup` and `preflight` are admin operations that can perform
live setup and audio checks. `status` can inspect an inactive runtime without
opening apps, staging helpers, or starting call audio.

## Verify your first call

Start with FaceTime Audio:

1. Confirm that the receiving device is available and its user consents to the call.
2. Ask your agent to call one of your configured owner handles, then approve
   the outgoing call.
3. Answer on the receiving device and check that you can hear the greeting and
   hold a two-way conversation.
4. Ask the agent to hang up, or end the call yourself.

The agent uses `facetime_call` and requests one-shot approval before dialing.
You can also call the Gateway Mac's FaceTime account from a configured owner
handle.

## Place and end calls

To dial directly as a Gateway operator:

```bash
openclaw gateway call facetime.dial \
  --params '{"handle":"owner@example.com","mode":"audio"}' \
  --json
```

The target must be in `ownerHandles`. Direct dialing requires `operator.write`
access and counts as an explicit operator action.

To end a call and check its status:

```bash
openclaw gateway call facetime.hangup --json
openclaw gateway call facetime.status --json
```

Wait until status shows no active or pending call before starting another.
A hangup acknowledgement means the request was sent, not that the call has
already ended.

A pending outbound dial reserves the call slot, so incoming calls are not
automatically answered until it finishes or its cancellation is confirmed. If a
helper disconnects or reports an uncertain dial outcome, the pending state stays
visible while OpenClaw reconciles the call.

## Update the integration

After updating the plugin and native companion, check `facetime.driverStatus`.
If the driver is outdated, update it from an interactive administrator session:

```bash
openclaw gateway call facetime.updateDriver --json
```

If upgrading a prototype configuration, run `openclaw doctor --fix`. Doctor
migrates `whitelistHandles` to `ownerHandles` and removes the retired
`helperHost`, `helperPort`, and `realtime.brain` settings.

## Remove the integration

End any active call, then run:

```bash
openclaw gateway call facetime.uninstall --json
openclaw plugins disable facetime
```

Follow [FaceTime recovery and removal](/plugins/facetime-recovery) to restart the
FaceTime, check that the audio devices are removed, and restore SIP.

## Limits

- One managed call at a time.
- FaceTime calls only. Cellular, Wi-Fi Calling/PSTN, emergency, and unrecognized
  call types are rejected, even when the number matches an owner handle.
- Start with FaceTime Audio in FaceTime.app. Video remains experimental and may
  behave differently across macOS versions.
- Requests that use the agent's tools can take longer than ordinary voice replies.
- There is no FaceTime-specific realtime model fallback; provider behavior and
  defaults come from the selected realtime provider.

## Troubleshooting

| Symptom                                      | What to check                                                                                                                                          |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Plugin does not start                        | Confirm that it is enabled, `ownerHandles` is nonempty, and the Gateway runs in the signed-in Mac user session.                                        |
| Native helper is missing or rejected         | Install the matching signed, notarized native companion. Do not bypass its signature or protocol checks.                                               |
| Setup reports debugger attachment is blocked | Check developer-tools access and SIP debugging status in [Prepare the Mac](/plugins/facetime#prepare-the-mac).                                         |
| Audio driver installation fails              | Verify full Xcode is installed at `/Applications/Xcode.app`, then follow [driver recovery](/plugins/facetime-recovery#recover-a-failed-driver-update). |
| No greeting or one-way audio                 | Check the microphone and physical output selection in the Apple call app, then rerun setup and preflight.                                              |
| The agent does not hear a quiet caller       | The call timeline shows the input levels. Audio under -40 dBFS reaches the model as silence: move closer or raise the caller's input level.            |
| Voice authentication fails                   | Check the selected realtime provider's credentials in the Gateway process. A text-agent login is not sufficient for every voice provider.              |
| Voice changes unexpectedly                   | Set `realtime.provider` and a supported `realtime.voice` explicitly.                                                                                   |
| Voice works but agent tools do not           | Check `realtime.sessionKey`, `realtime.toolPolicy`, and the selected agent's tool credentials and approvals.                                           |
| Slow tool-backed responses                   | Use [Gateway logs](/logging) and [session inspection](/cli/sessions) to distinguish agent response time from tool execution time.                      |
| Call does not end                            | Check `facetime.status` before dialing again. Use the Apple call app to end the call if needed.                                                        |

Remove account identifiers, credentials, and private conversation content before
sharing logs.

## Related

- [Configuration reference](/plugins/reference/facetime)
- [FaceTime recovery and removal](/plugins/facetime-recovery)
- [Plugin management](/plugins/manage-plugins)
- [Secrets](/gateway/secrets)
