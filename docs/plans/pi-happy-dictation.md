# Dictation from the Android app into pi sessions

## Goal

A mic button in the Android chat composer of a pi session: record, have the
computer running pi transcribe it with the same Gemini-on-Databricks call as
`pi-config/agent/extensions/dictate.ts`, and put the text at the cursor to be
edited and sent. Audio and text travel only as session RPC, sealed with the
session key, so the Happy server sees ciphertext and holds no secret.

## RPC contract (`<sessionId>:transcribe` and `<machineId>:transcribe`)

Request (JSON, sealed like every session or machine RPC):

```json
{ "audio": "<standard base64 of the file bytes>", "mimeType": "audio/mp4" }
```

- `mimeType` one of `audio/mp4`, `audio/m4a`, `audio/aac`, `audio/ogg`,
  `audio/wav` (all five accepted by Databricks' Gemini, checked 2026-11-29).
  The phone sends AAC in MPEG-4 (`audio/mp4`): mono, 16 kHz, 32 kbit/s.
- Decoded audio at most 3 MB (the sealed request grows ~1.8x; the server's
  socket buffer is 8 MB). The phone stops recording at 2 minutes (see Transcription: the whole call
  must fit in the server's 30 s RPC limit).

Response:

```json
{ "success": true, "text": "…", "model": "model_service.models.1adp-gemini-4-carbon", "note": "optional: why the fallback was used" }
{ "success": false, "error": "DATABRICKS_TOKEN is not set on the computer" }
```

- An empty `text` with `success: true` means no speech.
- `error` is short, human-readable, and never contains the token or the audio.
- An old pi-happy or happy-cli daemon without the handler answers with the RPC
  layer's method-not-found error; the phone says to update it on the computer.

## Transcription (`pi-happy` and `happy-cli` daemon)

Same environment and behaviour as dictate.ts: `DATABRICKS_TOKEN` (required by
the daemon; pi-happy without it uses the key pi holds for its `databricks`
provider), `DATABRICKS_GEMINI_BASE`, `DATABRICKS_STT_MODEL` (default carbon),
`DATABRICKS_STT_FALLBACK_MODEL` (default hydrogen, `""` = none),
`DATABRICKS_STT_THINKING` (default `low`, `""` = none), the same prompt, the
main model then the fallback once on error, all within 27 s (happy-server
ends an RPC call after 30 s; the fallback runs only with 8 s left). HTTP goes
through axios so `https_proxy` is honoured like the rest of pi-happy.

## Android

Shown in an online pi session (`metadata.isPi()`) and in a new-session compose
chat when Pi is selected and the chosen computer's Happy CLI daemon is online
(not while starting). Tap: ask RECORD_AUDIO, record; tap again: stop and
transcribe; a cancel control drops the clip. While transcribing the button shows
progress; the RPC waits up to 35 s. The text goes in at the cursor, separated by
a space from adjacent text. The temporary file is deleted afterwards.

Send while recording or transcribing stops the clip and sends the words once
they are in the input (enter in dictate.ts); the mic's stop only inserts them.
While recording, a five-bar level meter (MediaRecorder's max amplitude on a
45 dB scale, every 100 ms) stands left of the time, and an empty input's
placeholder says that Send sends it right away.

## Later

- Retry after a failed transcription; keep the clip when the app goes to the
  background.
