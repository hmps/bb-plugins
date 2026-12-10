# Home (POC)

A Home page for bb. It shows what waits on you and what moves, in one view.

- **Left column:** a greeting, a short summary, a checklist of open Inbox items (items closed in the last day are struck through), and the threads that run now.
- **Right column:** one card for each open Inbox item, with inline actions: answer an option, reply in your own words, approve, mark done, snooze, dismiss, reject, open the chat in the side panel, or open the full thread.
- **Bottom:** a composer that starts a new thread and opens it.
- **Side panel:** a "Chat" tab that shows the live chat of a card's thread (or of a moving thread) beside the page.

Home keeps no data. Its backend calls the Inbox plugin's RPC (`items_list`, `items_answer`, `items_done`, `items_snooze`, `items_dismiss`, `items_reject`, `items_mark_read`). When the Inbox plugin is missing or stopped, Home shows a notice and keeps working.

Home cannot hear the Inbox's realtime signal. It reloads every 20 seconds while it is open, when the window gets focus, after a reconnect, and after each action.

## Keyboard

| Key | Action |
| --- | --- |
| `j` / `↓` | Make the next card active, scroll to it, and mark it read. |
| `k` / `↑` | Make the previous card active. |
| `e` | Dismiss the active card. The next card becomes active. |
| `r` | Open the reply box on the active card. |
| `p` | Open the active card's chat in the side panel. |
| `o` | Open the active card's thread. |
| `Esc` | Close the reply or reject box, or clear the active card. |
| `Cmd/Ctrl+Enter` | Send the reply or the reject reason. |

Keys do nothing while you type in a text field or while the Snooze menu is open. In a split, the Home page you touched last takes the keys.

## Settings

| Key | Description |
| --- | --- |
| `name` | Shown under the greeting. Leave it empty to show the date. |

## Develop

```sh
pnpm install
pnpm run typecheck
pnpm run test
pnpm run build
```
