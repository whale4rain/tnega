# `@tnega/speech-deepseek`

The DeepSeek **Provider** of `ctx.speech` (`@tnega/speech`): `POST https://api.deepseek.com/v1/tools/asr`,
one multipart call per recording, with the chat API's key.

- Limits: 120 s and 8 MiB a call; 16-bit PCM WAV or Ogg Opus; 21 languages, detected automatically.
- `apiKey` is a function, read on every call, so a key saved in Settings works without a restart.
  Without one, `status()` is `{ ready: false, reason: 'no-key' }` and `transcribe` rejects with `no-key`.
- HTTP failures map to `SpeechFailureCode`: 401/403 `bad-key`, 402 `no-balance`, 429 `busy`,
  413 `too-long`, 400 `bad-audio`, anything else `unavailable`.
- Billing: per second of audio, $0.116 an hour at list price.
