---
name: codex-endpoint-ai
description: Use when the user asks about the "Codex titles", "Codex commits", or "Codex voice" AI services (plugin codex-endpoint-ai) for bb thread titles, commit messages, or voice transcription, their model, reasoning effort, title or commit instructions, or why they are not ready.
---

# Codex endpoint AI

The `codex-endpoint-ai` plugin adds three bb AI services:

| Service id | Name | Use it for | Instructions setting |
| --- | --- | --- | --- |
| `codex-titles` | Codex titles | thread titles | `titleInstructions` |
| `codex-commits` | Codex commits | commit messages | `commitInstructions` |
| `codex-voice` | Codex voice | voice input and `bb voice transcribe` | none |

bb does not tell an AI service which text task a request is for. So each text
service sends only its own instructions setting. Both show in both text task
pickers, and Automatic cannot choose the right one. Select `codex-titles` for
thread titles and `codex-commits` for commit messages.

## How a request is routed

1. The bb server sends the request to the bb **primary machine**. The plugin
   does nothing on other machines.
2. On that machine, the plugin runs `codex app-server` and asks it for its
   effective config (`config/read`). It starts no Codex thread or turn, so no
   AGENTS.md, tools, MCP servers, or hooks load.
3. It uses the provider that Codex itself selects (`model_provider`).
4. It gets the credential the way Codex does and sends one plain Responses
   API request to `<base_url>/responses`. Codex voice sends the audio to
   `<base_url>/chat/completions` instead.

It never reads the local ChatGPT login (`auth.json`).

## Supported Codex providers

A custom provider in `[model_providers.<id>]` with `wire_api = "responses"`
and a `base_url`. Auth can be one of:

- `[model_providers.<id>.auth]` with `command`, `args`, `cwd`, `timeout_ms`.
  The trimmed stdout of the command is the bearer token.
- `env_key`: the variable must be set for bb on the primary machine.
- `experimental_bearer_token`.
- No auth.

`http_headers`, `env_http_headers`, and `query_params` apply.

Not supported: the built-in `openai` provider (use bb's built-in Codex
service), `requires_openai_auth`, other built-in providers such as `ollama`,
`wire_api = "chat"`, and cloud auth (`aws`, `gateway_oauth`,
`credential_file`, project or location).

## Settings

| Key | Default | Meaning |
| --- | --- | --- |
| `model` | `gpt-6-luna` | Model id sent to the endpoint. |
| `reasoningEffort` | `low` | `reasoning.effort`; `default` leaves it out. Values: `default`, `none`, `minimal`, `low`, `medium`, `high`. |
| `titleInstructions` | empty | Extra preferences for thread titles. Only `codex-titles` sends it. At most 4000 characters. |
| `commitInstructions` | empty | Extra preferences for commit messages. Only `codex-commits` sends it. At most 4000 characters. |
| `voiceModel` | `gemini-helium-low` | Model id for `codex-voice`. It must accept audio on `chat/completions`. |

`model` and `reasoningEffort` apply to both text services. The instructions go in
the request's `instructions` field. bb's own prompt stays unchanged in
`input`, so bb's output format request still applies. Empty instructions
keep the default behavior. A change to one instructions setting does not
change the other service's requests. Examples:

- Title language and length: `Write in Swedish.` and `Keep titles to at most 6 words.`
- Commit style: `Use Conventional Commits prefixes such as fix: and feat:.`
- Commit language: `Write the commit message in English.`

```sh
bb plugin config codex-endpoint-ai
bb plugin config codex-endpoint-ai set model gpt-6-luna
bb plugin config codex-endpoint-ai set reasoningEffort low
bb plugin config codex-endpoint-ai set titleInstructions "$(printf 'Write in Swedish.\nKeep titles to at most 6 words.')"
bb plugin config codex-endpoint-ai set commitInstructions "Use Conventional Commits prefixes such as fix: and feat:."
bb plugin config codex-endpoint-ai unset titleInstructions
bb plugin config codex-endpoint-ai unset commitInstructions
```

## Select and test the services

```sh
bb settings ai-services show
bb settings ai-services set thread-title codex-titles
bb settings ai-services set commit-message codex-commits
bb settings ai-services set voice codex-voice
bb settings ai-services test thread-title
bb settings ai-services test commit-message
bb voice transcribe clip.webm
```

Settings → AI services shows the same choices and the status message.

## When it is not ready

All services share one status check. The status message says why. Common causes:

- Codex uses the built-in `openai` provider. Choose the built-in Codex
  service instead.
- `codex` is not on PATH for bb on the primary machine.
- The auth command is not on PATH, or its `cwd` does not exist.
- The `env_key` variable is not set for bb on the primary machine.

The status check does not run the auth command. A request fails with a short
message that names only the provider and the failure kind. Messages never
include the config, the URL, the auth command or its output, or tokens.
A title or commit request must finish in about 6 seconds, and a voice request
in about 65 seconds. A recording can have at most 20 MB. A recording without
speech gives an empty transcript, not an error.
