# Home (POC)

A Home page for bb. It shows what waits on you and what moves, in one view.

- **Left column:** a greeting, a short summary, a checklist of open Inbox items (items closed in the last day are struck through), and the threads that run now.
- **Right column:** one card for each open Inbox item, with inline actions: answer an option, approve, mark done, snooze, dismiss, or open the chat.
- **Bottom:** a composer that starts a new thread and opens it.

Home keeps no data. Its backend calls the Inbox plugin's RPC (`items_list`, `items_answer`, `items_done`, `items_snooze`, `items_dismiss`, `items_mark_read`). When the Inbox plugin is missing or stopped, Home shows a notice and keeps working.

Home cannot hear the Inbox's realtime signal. It reloads every 20 seconds while it is open, when the window gets focus, after a reconnect, and after each action.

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
