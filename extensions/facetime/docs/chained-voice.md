# Chained voice mode

The FaceTime plugin can run a call in one of two voice modes, chosen by `voice.mode`:

- `realtime` (the default): one realtime voice model hears the caller and speaks, and consults
  the agent for anything that needs tools, memory or current facts.
- `chained`: the caller's speech becomes text, the text is an ordinary turn of the agent's own
  session, and the agent's reply is turned into speech. The agent itself answers, with its own
  model, tools and memory. It is slower than realtime, by the time the agent takes to answer.

Changing `voice.mode` takes effect for the next call. Nothing under `voice` applies in realtime
mode, and nothing under `realtime` except `sessionKey` and `toolPolicy` applies in chained mode.

```json5
{
  plugins: {
    entries: {
      facetime: {
        config: {
          voice: {
            mode: "chained",
            stt: {
              provider: "local",
              local: {
                backend: "http",
                baseUrl: "http://127.0.0.1:8090/v1",
                model: "parakeet-tdt-0.6b-v2",
              },
            },
            agent: { history: "call" },
            tts: { provider: "elevenlabs", providers: { elevenlabs: { voiceId: "..." } } },
          },
        },
      },
    },
  },
}
```

## Speech to text: `voice.stt`

`voice.stt.provider` picks the stage.

**`"local"` (the default).** This Mac finds where each turn ends, then transcribes the finished
turn. `voice.stt.local.backend` says how:

| Backend   | What transcribes                                                                              | Settings                                      |
| --------- | --------------------------------------------------------------------------------------------- | --------------------------------------------- |
| `media`   | The host's own audio transcription, as set under `tools.media.audio` (the default)            | `language`                                    |
| `http`    | An OpenAI-compatible `/audio/transcriptions` endpoint: a model server on this Mac, or an API  | `baseUrl`, `model`, `apiKey`, `language`      |
| `command` | A command line run once per turn that prints the transcript; `{input}` is the turn's WAV file | `command` (an array), for example whisper.cpp |

`http` suits a model kept loaded by a local server (whisper.cpp's `whisper-server`, an MLX or
sherpa-onnx server for Whisper, Parakeet or Moonshine): there is no model load per turn. The
same backend reaches a hosted API by its base URL and key. `command` loads the model on every
turn, which costs a second or more with anything but a small model.

A turn the `http` or `command` backend fails on is answered with "Sorry, I didn't catch that."
Set `voice.stt.local.fallback: "media"` to have such a turn transcribed by the host's own
transcription instead, so a model server that is down does not leave the call deaf. It is off
by default because the host's transcription may be a hosted model: with it on, a call's audio
can leave this Mac even though a local backend was chosen.

The end of a turn is `voice.stt.silenceMs` (900) of quiet after speech. Speech is audio above
`voice.stt.speechThresholdDbfs` (-34), or above a margin over the room when the room is louder
than that. A sound with less than `voice.stt.minSpeechMs` (250) of speech in it is not a turn,
and a turn is cut at `voice.stt.maxUtteranceMs` (30000). These apply to the local stage; a
provider finds the turns its own way.

People pause mid thought for longer than the silence that ends a turn. After a turn ends the
call waits `voice.stt.resumeMs` (600) before answering; if the caller carries on, what follows
joins the same message. This wait applies to both stages. Raise it if half sentences get
answered, lower it for faster replies.

**A realtime transcription provider** (`openai`, `deepgram`, `elevenlabs`, `xai`, `mistral`, or
any other registered one). The provider hears the caller's audio as a stream and finds the
turns itself. If its stream goes down and stays down, the rest of the call is transcribed
through `voice.stt.local`. Its settings go under `voice.stt.providers.<id>`, in the provider's own keys;
`apiKey` accepts a SecretRef. Providers are sent mu-law at 8 kHz, which every bundled one
accepts with no further settings. To send the call's full PCM16 at 24 kHz instead, set
`voice.stt.audioFormat: "pcm16-24k"` and the provider's own encoding and sample-rate keys.

## The agent: `voice.agent`

Each turn runs the agent of `realtime.sessionKey` as the authenticated owner, under
`realtime.toolPolicy`. A short system prompt tells it that it is on a call and that its reply
is spoken; `voice.agent.instructions` adds to it.

- `voice.agent.sessionKey`: the session the turns run in. Unset, each call gets its own session
  of that agent (`agent:<id>:facetime:<call>`). Set it to the agent's main session to put the
  call into that conversation.
- `voice.agent.history`: `call` (the default) keeps the call's turns as the agent's context.
  `none` sends each turn alone and stores nothing on this Gateway. Use `none` for an agent
  whose model is itself a session that remembers, such as a bridge to an agent on another
  Gateway: a stored history would be sent to it again with every turn.
- `voice.agent.timeoutMs`: the longest one turn may take (five minutes unless set). A turn
  that fails or runs out of time is answered with "Sorry, I couldn't get an answer just now."

Turns are answered in order. What the caller says while a turn is being answered is sent
together as the next turn. The agent ends the call by ending a reply with
`[[facetime:hangup]]`; the call hangs up once that reply has been heard.

## Text to speech: `voice.tts`

`voice.tts` has the shape of the host's `tts` settings and is laid over them for the call, so
a call can use another provider, model or voice than messages do. Any speech provider that can
speak on a phone call can speak here (ElevenLabs, OpenAI, xAI, Google, Azure and the others).
The reply is spoken a sentence at a time while the agent is still writing it.

`voice.greeting` is spoken when the call connects (an empty string for none). It is not sent
to the agent.

## Interruption

With `voice.bargeIn` (on by default), caller speech stops the reply that is playing. A reply
that is not playing (it has not started, or it has said "let me check" and the agent is still
working) is left alone, and its next sentence waits for the caller to finish theirs. The
agent's turn is never cancelled by speech: what the caller said becomes the next turn.

## What the logs show

The Gateway log and the call record's timeline get one line per stage and one per turn, with
times and sizes and no words:

```
[facetime] trace 1a2b3c4d +12.31s caller stopped speaking: 1840ms of speech
[facetime] trace 1a2b3c4d +12.52s speech to text: 2540ms of audio in 203ms, 31 chars
[facetime] trace 1a2b3c4d +15.90s text to speech: 42 chars to 2610ms of audio in 412ms
[facetime] trace 1a2b3c4d +19.02s turn timing: stt=203ms agent_first_text=2961ms agent_total=4120ms tts_first_audio=431ms caller_stopped_to_first_audio=4495ms reply=118chars outcome=played
```

## Testing without a call

`facetime.voiceProbe` (operator.admin) runs the stages for real with no call: it speaks a
sentence, transcribes that audio and reports each stage's time and text.

```bash
openclaw gateway call facetime.voiceProbe --json
openclaw gateway call facetime.voiceProbe --json --params '{"agent":true,"say":"Voice check. Reply with one short sentence."}'
```

`agent: true` sends the agent a real turn, which stays in its session. `facetime.preflight`
checks that the stages are configured without running them.

## Not in chained mode

- Vision: the agent gets text, so `vision.enabled` is unused and the call says so in the log.
  With call recording on, the call's sound is still recorded; the movie of the call window
  comes from the vision helper and is not.
- Changing voice during a call (`facetime_voice`) and the avatar tool: both are tools of the
  realtime model. The avatar itself still shows speech and listening.
