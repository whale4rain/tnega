# @tnega/voice-client

Microphone and speaker for any web page that talks to `ctx.speech`: the
tnega app's dictation and voice mode, and other clients such as a desktop
overlay.

- `Recording`, `encodeWav`, `splitAtPauses`, `joinTranscripts`,
  `insertDictation`: record once, then send 16 kHz mono WAV to a recognizer.
- `Listener`, `TurnDetector`: an always-open microphone that finds where the
  person starts and stops talking.
- `Player`, `pcmToFloat`, `takeClauses`: play streamed speech, cut a streamed
  reply into pieces worth speaking now, stop at once on barge-in.

It needs a browser (Web Audio, `getUserMedia`) and imports nothing from
tnega, so it has no server side; the pure parts are tested in Node.
