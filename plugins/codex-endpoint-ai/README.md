# Codex endpoint AI

A headless bb plugin. It adds two text AI services: **Codex titles**
(`codex-titles`) for thread titles and **Codex commits** (`codex-commits`)
for commit messages. Both send each request to the custom Responses provider
that Codex selects on the bb primary machine, with that provider's own
credentials. They have no voice input.

Use it when Codex runs through a custom provider (for example a local proxy
with an auth command) and the local ChatGPT login is not valid.

## Layout

- `server.ts` — registers the two AI services and their settings. It finds the
  primary machine with `bb.sdk.system.config()` and calls the host entry.
- `host.ts` — runs on the primary machine. It reads the Codex config, gets
  the credential, and calls the endpoint. Only text, readiness, or a safe
  error message goes back to the server.
- `lib/app-server.ts` — `codex app-server` with `initialize` and
  `config/read`. No thread or turn starts.
- `lib/provider.ts` — selects and validates the Codex provider.
- `lib/credentials.ts` — runs the auth command (exact argv and cwd, no
  shell), reads `env_key`, and checks readiness without running the command.
- `lib/responses.ts` — one non-streaming Responses request. It does not follow
  redirects and limits the response size. It also reads an event stream.
- `lib/child.ts` — child processes in their own process group. Failure,
  timeout, and cancel kill the group.
- `diagnose.ts` — a sanitized live check.
- `skills/codex-endpoint-ai/SKILL.md` — settings, routing, supported configs,
  and CLI commands.

## Routing and limits

- All host-local work runs on the primary machine. With no primary machine,
  the service is not ready.
- `codex` must be on PATH for bb on that machine. `CODEX_HOME` is kept.
- The request budget is 6 seconds: config read, auth command, and HTTP
  request together. The auth command also has its own `timeout_ms`.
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
| `titleInstructions` | empty; used only by `codex-titles` |
| `commitInstructions` | empty; used only by `codex-commits` |

bb does not tell an AI service which task a request is for. So each task has
its own service, and each service sends only its own instructions setting.
Both services show in both task pickers, and Automatic cannot pick the right
one. Select them explicitly:

```sh
bb settings ai-services set thread-title codex-titles
bb settings ai-services set commit-message codex-commits
bb plugin config codex-endpoint-ai set titleInstructions "Write in Swedish."
bb plugin config codex-endpoint-ai set commitInstructions "Use Conventional Commits."
bb settings ai-services test thread-title
bb settings ai-services test commit-message
```

The instructions go in the Responses `instructions` field. bb's prompt stays
unchanged in `input`. Empty instructions send the default request.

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
```
