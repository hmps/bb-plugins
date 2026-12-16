Write thread titles and commit messages with the same custom endpoint that
Codex uses on your primary machine.

## What you get

- A **Codex endpoint AI** service in Settings → AI services, for thread titles
  and commit messages. It has no voice input.
- Settings for the model (default `gpt-6-luna`), the reasoning effort, and
  optional custom instructions, such as a language, a length, or a style.

## How it works

On the primary machine, the plugin asks `codex app-server` for its effective
config and uses the custom Responses provider that Codex selects. It gets the
credential the way Codex does: the provider's auth command, `env_key`, or
bearer token. It never reads the local ChatGPT login file, and it starts no
Codex agent turn. Errors never show the config, the URL, or tokens.

The built-in `openai` provider is not supported. Use bb's built-in Codex
service for it.
