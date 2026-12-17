# `@tnega/speech`

The **Service Definition** of the speech seam: it owns `ctx.speech`, which turns a recording into text.

```
@tnega/speech-deepseek (Provider) ─┐
                                   ├─→ @tnega/speech
@tnega/speech-routes   (Consumer) ─┘
```

Provider and Consumer never import each other; `packages/runtime`/the host picks the Provider.

## Contract

- `status()` says whether recognition can run now (no network call) and what one call takes (`limits`).
- `transcribe({ audio, type })` takes one complete recording and returns `{ text, durationMs }`.
  There is no streaming.
- Audio is transient: never a Session event or an attachment. Only text the person sends later is history.
- Failures reject with `SpeechError` and a `SpeechFailureCode` (`no-key`, `bad-key`, `no-balance`, `busy`,
  `too-long`, `bad-audio`, `unavailable`); a Provider never falls back to another recognizer.

Modelled on DeepSeek Harness's `@deepseek-ai/dsh-experimental-speech-to-text`.
