---
name: codex-endpoint-ai
description: Use when the user asks about the "Codex endpoint AI" service for bb thread titles or commit messages, its model, reasoning effort, or custom instructions, or why it is not ready.
---

# Codex endpoint AI

The `codex-endpoint-ai` plugin adds one bb AI service, **Codex endpoint AI**
(service id `codex-endpoint-ai`). It writes thread titles and commit
messages. It has no voice input.

## How a request is routed

1. The bb server sends the request to the bb **primary machine**. The plugin
   does nothing on other machines.
2. On that machine, the plugin runs `codex app-server` and asks it for its
   effective config (`config/read`). It starts no Codex thread or turn, so no
   AGENTS.md, tools, MCP servers, or hooks load.
3. It uses the provider that Codex itself selects (`model_provider`).
4. It gets the credential the way Codex does and sends one plain Responses
   API request to `<base_url>/responses`.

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
| `customInstructions` | empty | Extra preferences for titles and commit messages. |

Custom instructions go in the request's `instructions` field. bb's own
prompt stays unchanged in `input`, so bb's output format request still
applies. Empty instructions keep the default behavior. Examples:

- Language: `Write in Swedish.`
- Length: `Keep titles to at most 6 words.`
- Style: `Use Conventional Commits prefixes such as fix: and feat:.`

```sh
bb plugin config codex-endpoint-ai
bb plugin config codex-endpoint-ai set model gpt-6-luna
bb plugin config codex-endpoint-ai set reasoningEffort low
bb plugin config codex-endpoint-ai set customInstructions "$(printf 'Write in Swedish.\nKeep titles to at most 6 words.')"
bb plugin config codex-endpoint-ai unset customInstructions
```

## Select and test the service

```sh
bb settings ai-services show
bb settings ai-services set thread-title codex-endpoint-ai
bb settings ai-services set commit-message codex-endpoint-ai
bb settings ai-services test thread-title
bb settings ai-services test commit-message
```

Settings → AI services shows the same choices and the status message.

## When it is not ready

The status message says why. Common causes:

- Codex uses the built-in `openai` provider. Choose the built-in Codex
  service instead.
- `codex` is not on PATH for bb on the primary machine.
- The auth command is not on PATH, or its `cwd` does not exist.
- The `env_key` variable is not set for bb on the primary machine.

The status check does not run the auth command. A request fails with a short
message that names only the provider and the failure kind. Messages never
include the config, the URL, the auth command or its output, or tokens.
A request must finish in about 6 seconds.
