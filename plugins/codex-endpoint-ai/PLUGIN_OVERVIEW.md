Write thread titles and commit messages with the same custom endpoint that
Codex uses on your primary machine.

## What you get

- Two services in Settings → AI services: **Codex titles** for thread titles
  and **Codex commits** for commit messages. They have no voice input.
- Settings for the model (default `gpt-6-luna`) and the reasoning effort,
  shared by both services.
- Separate optional instructions for titles and for commit messages, such as
  a language, a length, or a style.

Select **Codex titles** for thread titles and **Codex commits** for commit
messages. Both services show in both pickers, and Automatic cannot tell them
apart, so pick each one yourself.

## How it works

On the primary machine, the plugin asks `codex app-server` for its effective
config and uses the custom Responses provider that Codex selects. It gets the
credential the way Codex does: the provider's auth command, `env_key`, or
bearer token. It never reads the local ChatGPT login file, and it starts no
Codex agent turn. Errors never show the config, the URL, or tokens.

The built-in `openai` provider is not supported. Use bb's built-in Codex
service for it.
