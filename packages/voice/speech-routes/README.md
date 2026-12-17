# `@tnega/speech-routes`

The HTTP **Consumer** of `ctx.speech` (`@tnega/speech`), used by the composer's microphone.

- `GET /api/speech` → `SpeechStatus`: provider, whether it is ready (and why not), and its limits.
- `POST /api/speech/transcribe`, body = one recording (`audio/wav` or `audio/ogg`) → `{ text, durationMs }`.
  A refusal answers `{ error, code }` with the seam's `SpeechFailureCode` (`no-key` → 409, `busy` → 429,
  `too-long` → 413, `bad-audio` → 400, `no-balance` → 402, `unavailable` → 503).
- Announces the `speech` feature in `GET /api/info`.

Audio lives only for the request. The client inserts the text into the draft; nothing is sent by itself.
