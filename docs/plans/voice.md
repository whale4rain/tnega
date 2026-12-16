# Voice: dictation and voice mode (2026-12)

Two features, three stacked PRs. Design page: https://claude.ai/artifact/BGCjSBYuJZxesfCAcBmMm5

## What DeepSeek offers

- Speech to text: `POST https://api.deepseek.com/v1/tools/asr`, multipart `file`, 16-bit PCM WAV or Ogg
  Opus, at most 120 s and 8 MiB, 21 languages detected automatically, no streaming. $0.116 per audio hour.
- Text to speech: `POST /v1/tools/tts` (streams `pcm` 24 kHz or `wav`), and `wss://…/v1/tools/tts` taking
  text in chunks. Voices `stella`, `tide`. $0.45 per 10k characters.
- Same key as the chat API.

## The model: DeepSeek Harness's voice input

`@deepseek-ai/dsh-experimental-voice-input-bundle` composes a seam: `speech-to-text` (Definition), a
DeepSeek cloud Provider, a local SenseVoice Provider (sherpa-onnx, CPU, Silero VAD), an HTTP remote and
the microphone button. Automatic picks cloud with a key, local otherwise. Stop inserts the transcript
into the draft and never sends. Audio is never a Session event. tnega follows the same shape:

```
@tnega/speech-deepseek (Provider) ─┐
                                   ├─→ @tnega/speech  (ctx.speech)
@tnega/speech-routes   (Consumer) ─┘   ← apps/web VoiceInput (composer microphone)
```

## Latency (measured 2026-12-16 from a US cloud container)

| Step | Median |
| --- | --- |
| Recognition, 1 s clip | 1.0 s |
| Recognition, 5 s clip | 1.4 s |
| Flash, thinking off, first text | 0.55 s |
| Flash, low / high effort, first text | 0.9 to 1.0 s |
| Speech, first byte (HTTP) | 1.1 to 1.3 s |

Chained naively a spoken reply starts about 3.8 s after the person stops.

## Voice mode (PR 2)

- **Talker**: `deepseek-flash` with thinking off, a short spoken-style prompt, the session's recent
  transcript, one tool `hand_off`. Answers chat and questions itself; replies are not saved (like `/btw`).
- **Doer**: the session's own agent at high effort. A hand-off is an ordinary user message, so history stays
  durable. The talker narrates progress from the run's steps and reads a short version of the result.
- Faster: stream the talker's text and speak clause by clause; play a cached acknowledgement at once;
  upload what was said so far at each pause; barge-in stops playback and the talker.

## PR 3

Local SenseVoice Provider (download on request, Automatic choice), better voice-activity detection,
a voice setting (language, voice).
