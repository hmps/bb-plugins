# bb-plugins

Personal [bb](https://github.com/get-bb/bb) plugin marketplace.

## Use the marketplace

```sh
bb marketplace add git:https://github.com/hmps/bb-plugins.git@main
bb plugin install ios-composer-touch@hmps
bb plugin install hide-sidebar-footer-actions@hmps
bb plugin install t3sidebar@hmps
bb plugin install usage-tracker@hmps
bb plugin install thread-usage@hmps
bb plugin install ios-status-bar@hmps
bb plugin install mobile-fixes@hmps
bb plugin install github-plus@hmps
bb plugin install quiet-push@hmps
bb plugin install radar@hmps
bb plugin install tailnet-messages@hmps
```

`bb plugin update` moves installed plugins to newer releases inside the range
that `marketplace.json` lists.

## Plugins

| Plugin | What it does |
| --- | --- |
| [ios-composer-touch](plugins/ios-composer-touch) | First-tap send on iOS and larger composer hit areas. |
| [hide-sidebar-footer-actions](plugins/hide-sidebar-footer-actions) | Hides the Remote access and Report a bug buttons in the sidebar footer. |
| [t3sidebar](plugins/t3sidebar) | Fork of bb's t3sidebar example with touch support for Snooze and Settle. |
| [thread-usage](plugins/thread-usage) | Token totals per thread, hour, and day from bb events, with no model calls. |
| [usage-tracker](plugins/usage-tracker) | Codex and Claude usage pace, Codex reset credits, and model-scoped quota rows such as Fable. |
| [ios-status-bar](plugins/ios-status-bar) | Paints the iOS Safari status bar area with the app background instead of black. |
| [mobile-fixes](plugins/mobile-fixes) | Phone fixes for the thread composer: a Codex-style editor, hideable status bars, and first-tap voice input. |
| [github-plus](plugins/github-plus) | Fork of bb's builtin github plugin with an editable review prompt and provider/model picker before an agent review starts. |
| [quiet-push](plugins/quiet-push) | Lets an agent mute the push notification for the turn it is about to end. |
| [custom-model-picker](plugins/custom-model-picker) | Adds a composer model picker with a configurable model list, favorites, and reasoning controls. |
| [child-thread-split](plugins/child-thread-split) | Adds Open in split buttons beside child threads in the composer and conversation. |
| [starbase](plugins/starbase) | The Starbase Sentinel: relays Crew questions and failures to the Commander, `bb starbase sitrep` and `settle`, and a read-only Mission Queue board. |
| [radar](plugins/radar) | One place for everything that waits on you: decision cards, `inbox_ask` items, and asks found in final replies, on a Home page. Per-thread inbox, badge, pings, and `bb inbox` CLI. Replaces inbox and home. |
| [tailnet-messages](plugins/tailnet-messages) | Takes a message over HTTP from any sender on your tailnet, such as your own iOS app or a script, and sends it with its files to the thread that you set. |

## Layout

- `marketplace.json` — the catalog bb reads. Each entry points at a plugin
  directory in this repo with a semver range over `<plugin>/vX.Y.Z` tags.
- `.bb/plugins.json` — collection index. It enables
  `bb plugin install git:https://github.com/hmps/bb-plugins.git@main --plugin <name>`.
- `plugins/<name>/` — one plugin per directory with its own `package.json`.
- `themes/<id>/theme.css` — a copy of a custom bb theme. bb reads the live
  file from `~/.bb/theme/<id>/`. To apply one, copy it there and run
  `bb theme set <id>`.

## Release a plugin

1. Bump `version` in `plugins/<name>/package.json`.
2. Commit.
3. Tag `<name>/v<version>` and push the tag:

   ```sh
   git tag ios-composer-touch/v1.0.1
   git push origin main --tags
   ```

bb resolves the highest tag inside the range. Never move a published tag;
publish a new version instead.

## Develop

Each plugin builds standalone:

```sh
cd plugins/<name>
npm install
bb plugin build
bb plugin install . --yes
```
