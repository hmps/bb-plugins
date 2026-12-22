# Codex endpoint AI

A headless bb plugin. It adds three AI services: **Codex titles**
(`codex-titles`) for thread titles, **Codex commits** (`codex-commits`)
for commit messages, and **Codex voice** (`codex-voice`) for voice input. All send each request to the custom Responses provider
that Codex selects on the bb primary machine, with that provider's own
credentials.

Use it when Codex runs through a custom provider (for example a local proxy
with an auth command) and the local ChatGPT login is not valid.

## Layout

- `server.ts` — registers the three AI services and their settings. It finds the
  primary machine with `bb.sdk.system.config()` and calls the host entry.
- `host.ts` — runs on the primary machine. It reads the Codex config, gets
  the credential, and calls the endpoint. Only text, readiness, or a safe
  error message goes back to the server.
- `lib/app-server.ts` — `codex app-server` with `initialize` and
  `config/read`. No thread or turn starts.
- `lib/provider.ts` — selects and validates the Codex provider.
- `lib/credentials.ts` — runs the auth command (exact argv and cwd, no
  shell), reads `env_key`, and checks readiness without running the command.
- `lib/http.ts` — one JSON request. It does not follow redirects and limits
  the response size.
- `lib/responses.ts` — one non-streaming Responses request. It also reads an
  event stream.
- `lib/transcription.ts` — one chat completion with an `input_audio` part.
- `lib/child.ts` — child processes in their own process group. Failure,
  timeout, and cancel kill the group.
- `diagnose.ts` — a sanitized live check.
- `skills/codex-endpoint-ai/SKILL.md` — settings, routing, supported configs,
  and CLI commands.

## Routing and limits

- All host-local work runs on the primary machine. With no primary machine,
  the service is not ready.
- `codex` must be on PATH for bb on that machine. `CODEX_HOME` is kept.
- The request budget for titles and commits is 6 seconds: config read, auth command, and HTTP
  request together. The auth command also has its own `timeout_ms`.
- The voice budget is 65 seconds, because bb stops a voice request at 70
  seconds. A recording can have at most 20 MB.
- Each request runs the auth command again. The plugin does not cache
  tokens and does not use `refresh_interval_ms`.
- The status check reads the Codex config and checks that the credential
  source exists. It does not run the auth command.
- Tested on Linux, and written for macOS and Linux. On Windows, `codex` and
  auth commands that are `.cmd` shims do not start, because the plugin never
  uses a shell.

Supported provider configs are listed in the skill.

## Settings

| Key | Default |
| --- | --- |
| `model` | `gpt-6-luna` |
| `reasoningEffort` | `low` (`default` leaves `reasoning` out) |
| `voiceModel` | `gemini-helium-low`; used only by `codex-voice` |
| `titleInstructions` | empty; used only by `codex-titles` |
| `commitInstructions` | empty; used only by `codex-commits` |

bb does not tell an AI service which text task a request is for. So each text
task has its own service, and each of these services sends only its own instructions setting.
Both text services show in both text task pickers, and Automatic cannot pick the right
one. Select them explicitly:

```sh
bb settings ai-services set thread-title codex-titles
bb settings ai-services set commit-message codex-commits
bb settings ai-services set voice codex-voice
bb plugin config codex-endpoint-ai set titleInstructions "Write in Swedish."
bb plugin config codex-endpoint-ai set commitInstructions "Use Conventional Commits."
bb settings ai-services test thread-title
bb settings ai-services test commit-message
```

The instructions go in the Responses `instructions` field. bb's prompt stays
unchanged in `input`. Empty instructions send the default request.

## Voice

`codex-voice` sends the recording to `<base_url>/chat/completions` with the
same provider and credential. The provider must offer that route next to
`/responses`, and `voiceModel` must accept audio. The prompt asks for a
verbatim transcript in the spoken language. Silence gives an empty result: the
model replies with a fixed marker, and the plugin removes it. An empty model
reply is an error.

The plugin reads the audio format from the first bytes of the file, then from
the MIME type. It converts nothing. WebM, MP4, Ogg, and WAV are tested with
CLIProxyAPI and `gemini-helium-low`. That model can still, rarely, invent a
short sentence for a recording that is fully silent.

## Develop

```sh
pnpm install
pnpm typecheck
pnpm test
pnpm build
```

The tests run a fake `codex app-server`, a fake auth command, and a fake
Responses server as real processes. The server tests load the plugin in the
SDK fake plugin host and send its host calls to the real host entry. One test also uses the installed `codex`
CLI with a temporary `CODEX_HOME`; it is skipped when `codex` is not on PATH.

## Live check on the primary machine

Run this from the plugin directory after `pnpm install`. It prints readiness,
timing, and the model reply only.

```sh
pnpm diagnose
pnpm diagnose --complete
pnpm diagnose --complete --model gpt-6-luna --effort low --instructions "Write in Swedish."
pnpm diagnose --transcribe clip.webm
```
