# bb-plugin-radar

Radar is one place for everything that waits on you. It collects the items
that wait on the user from every bb thread, shows them on the Home page, and
sends each answer back to the thread that asked. It works in every thread and
has no dependency on Starbase or Beads.

Radar joins two earlier plugins: Inbox (the store, the CLI, the `inbox_ask`
tool, detection, and the thread inbox) and Home (the page). The CLI is still
`bb inbox`, and the agent tool is still `inbox_ask`. See
[Migration](#migration-from-inbox-and-home).

## Sources

| Source     | Where it comes from                                                                 |
| ---------- | ----------------------------------------------------------------------------------- |
| `card`     | A pending decision card of the builtin decisions plugin (`request_decisions`).       |
| `tool`     | An agent called the `inbox_ask` tool, or someone ran `bb inbox ask`.                 |
| `detected` | The detection pass found an ask in a top-level thread's final reply (optional key). |

An item is created open and unread. Opening it marks it read; it never
closes it. A repeated ask (the same open question in the same thread) bumps
`askCount` and `lastAskedAt` and refreshes the context, options, and
recommendation. It never adds a duplicate and never pings.

## UI

### Home

**Home** is in the left rail, with a badge (open, unread count). It is the
global inbox: there is no separate Inbox page.

- **Top:** a greeting, a headline ("Seven things need you.") with the counts
  by kind and the number of working threads, and a **New chat** button. New
  chat opens the composer in the project of the current tab.
- **Project tabs:** **All**, then one tab per project with its open count,
  most items first. Extra projects go in a "…" menu. **N snoozed** at the
  right shows the snoozed items, each with its wake time and **Wake now**.
- **Cards:** one card for each open item. A card shows the agent's summary,
  the options (the recommended one is selected), or the passage of the agent
  message that the ask came from. The footer has **Snooze**, **More**,
  **Done**, **Steer**, and one primary button that sends the selected option
  or the recommendation. **Steer** sends text to the source thread and answers the item;
  it leaves "Needs you". **More** has: snooze until tomorrow, open the chat beside,
  open the thread, hand to the parent thread, **Already resolved** (`E`), and
  **Don't show again** (no key). **Already resolved** removes the item from
  "Needs you" at once. It sends no message and asks for no reason; use it when
  you answered in the chat or the issue is fixed. **Don't show again** rejects the item with a reason that trains detection.
- **Focus view:** a click on a card title (or `Enter`) opens two panes. The
  left pane lists **Needs you**, **In progress** (items you acted on whose
  thread still runs), and **Closed**, with ages. The right pane shows the
  recent agent messages, the ask, **Waiting on you** with the actions, and a
  Steer box. The top bar has **Already resolved** and **Done**. An item that
  detection closed ("Answered in thread" or "Resolved") shows **Reopen**,
  which puts it back in "Needs you".
- **Resolve the others:** after **Already resolved**, **Done**, or **Don't
  show again**, when the same thread has other open items, a bar shows
  "Resolve the other N items from <thread>?". It shows from the first
  resolve. Its button (or `Shift+E`) marks them all already resolved: no
  thread message, one action-log row per item. A card is cancelled.
  `Escape`, its ✕, or 15 seconds with no action hides it. Snoozed items are
  not included.
- **Side panel:** a "Chat" tab that shows the live chat of a card's thread
  beside the page.

Home reloads on the realtime signal `items-changed`
(`{ openCount, unreadCount }`), which every write publishes. It also reloads
every 60 seconds while it is open, when the window gets focus, after a
reconnect, and after each action.

| Key | Action |
| --- | --- |
| `j` / `↓` | Make the next card active, scroll to it, and mark it read. In the focus view, show the next item. |
| `k` / `↑` | Make the previous card active, or show the previous item. |
| `Enter` | Open the active card in the focus view. |
| `e` | Already resolved: remove the active item, with no message. The next item becomes active. |
| `s` | Snooze the active item until tomorrow morning. |
| `r` | Open the Steer box of the active item. |
| `p` | Open the active item's chat in the side panel. |
| `o` | Open the active item's thread. |
| `Esc` | Close the Steer or reason box, leave the focus view, or clear the active card. |
| `Cmd/Ctrl+Enter` | Send the Steer text or the reason. |

Keys do nothing while you type in a text field or while a menu is open. In a split, the Home page you touched last takes the keys.

### Thread inbox

A thread with open or snoozed items shows an **Inbox (N)** button in its
header. N is the number of open items. With only snoozed items, the button
says **Inbox (N snoozed)**. The tooltip gives the counts. The button reads
the shared item store, so it makes no request of its own. It is hidden when
the thread has no open or snoozed item.

The button opens the thread inbox, a page with every item of that thread
(`/plugins/<id>/thread/<threadId>`). The page is not in the left rail or
the command palette, and the thread list stays in the sidebar. The title
bar shows the thread title (click it to go back to the thread), then
"Inbox" and the open count. **Back to thread** and **All items** (Home)
are on its right.

- Open items show as cards, unread first, then newest ask first. Each card
  has all the actions: answer, Accept recommendation,
  Done, Snooze, Hand to parent, Reject, and Dismiss. The action runs in
  place; the page does not go to Home. An error shows on its own
  card.
- The page does not mark items read. An unread card shows a dot.
- **Jump to message** opens the thread at the item's source message, when
  the item has one.
- **Snoozed (N)** shows the snoozed items with their wake time. It is
  folded while open items wait.
- **Resolved (N)** lists the closed items: kind, question, close reason,
  the recorded answer, and age. It is folded while open or snoozed items
  wait. When more than 200 closed items exist, **Load older resolved items**
  loads the next 200 (up to 5,000).
- A thread with no items shows "No inbox items from this thread." A thread
  with only closed items shows "All clear for this thread" above the
  Resolved list.
- A composer at the bottom sends a follow-up message to the thread. It is
  not shown while the thread loads, or when it is archived or unknown.

## Actions

| Action         | Effect                                                                                           |
| -------------- | ------------------------------------------------------------------------------------------------ |
| Answer         | Card: answers the card in its thread. Tool/detected: sends `[Inbox] Answer to inb_… (ref: X): …`. |
| Done           | "do" items: sends `[Inbox] Done: <question>` (and a note).                                       |
| Snooze         | Hides the item until a time; it then comes back open and unread.                                 |
| Dismiss        | Removes the item. Sends no message. A card is cancelled, so the agent's `request_decisions` call returns "dismissed". |
| Reject         | "This should not be an inbox item": needs a reason. Closes as `rejected`, stores a labeled example, tells the feedback thread, and sends the reason to the source thread of a card or tool item. |
| Hand to parent | Sends the item to the source thread's parent thread and closes it.                               |
| Close          | Closes without a message (`bb inbox close`, `items_close`).                                      |

Paste or drop images into the reply box to send them with the reply (at
most 10). Each image uploads at once to the source thread's project
attachments, as in the bb composer, and goes to the thread as a
`localImage` input after the text, so the agent gets a file path. A
tool or detected item can take images with no text. A card takes its
answer as text; its images follow in a second message,
`[Inbox] Images for the answer to inb_…`.

An item also closes when its thread is archived or deleted, when its card
settles outside the inbox, or when detection sees a later reply that
resolves it (tool and detected items only).

### Reject and labeled examples

Reject asks why the item should not be in the inbox. The reason is
required (at most 500 chars). Inbox then:

1. cancels a card in its thread, the same as Dismiss,
2. stores a labeled example in `rejected_examples`: the question, kind,
   source, a short excerpt (the item's source passage, else its context, at
   most 300 chars), and the reason. Secret-like tokens are masked. Images
   are never stored,
3. closes the item as `rejected`, with the reason as its answer,
4. sends the source thread of a card or tool item one message:
   `[Inbox] The user rejected inb_… as not an inbox item: <question>`, the
   reason, and "Do not wait for an answer and do not ask again". A detected
   item gets no message: its agent did not ask, waits on nothing, and a
   message would start a new turn,
5. sends `feedbackThreadId` (when set) the item, the reason, and the
   example id, so its owner can change the rules when one example is not
   enough.

The examples feed every source of items. The newest 10, one per question,
go into both detection passes as negatives ("The user rejected these
earlier inbox items…"), and into the agent instructions that Inbox
contributes ("The user rejected these inbox items. Do not send items like
them"). A running agent session keeps the instructions it started with, so
the next `inbox_ask` result in that thread carries the examples once.

```
bb inbox examples list
bb inbox examples delete rej_…
```

### Action log

Each **Already resolved** and **Don't show again** writes a row to a log.
So does each close by an answer in the thread (`auto-resolved`, with the
user's message as the reason) and each **Reopen** (`reopened`). A row has the
time, action (`resolved`, `rejected`, `auto-resolved`, or `reopened`), item id, kind, source, project,
thread id, question, item age, and the reason. Log rows stay
when an item is purged or an example is deleted. Old rejects are copied in
once, on upgrade.

```
bb inbox log [--action resolved|rejected|auto-resolved|reopened] [--limit <n>] [--json]
```

## Pings

One push notification per new item, any source: title `Inbox · Decide` (or
Approve, To do), body the question, linked to the source thread. A repeat
never pings. One daily nudge while items are open: `Inbox: N open`, `oldest
3d`, at `nudgeHour`, at most once per calendar day.

The Plugin SDK has no push API. Pings go through the builtin
push-notifications plugin's RPC:
`bb.sdk.plugins.callRpc({ pluginId: "push-notifications", method:
"notifications.send", input: { title, body, threadId } })`. A failed ping
logs a warning and changes nothing. Set `pings` to false to turn them off.

## Detection

Detection is off until you set an OpenAI API key. With no key, nothing calls
a model, and `bb inbox status` reports `{ enabled: false, reason: "no
OpenAI API key set" }`.

With a key, each turn end (`thread.idle`) of a top-level thread with a
non-empty final reply runs the detector, one run at a time per thread. A
child thread is skipped: its final reply goes to an agent, not to the user.

- Pass 1 scores the reply: the probability that it asks the user for
  something, whether that ask is new, a repeat, or already covered, and per
  open item of the thread the probability that the reply resolves it.
- Pass 2 runs only when the ask score is at or above `askThreshold`. It
  extracts each ask (kind, question, options, recommendation, context,
  excerpt). The prompt asks for text that stands alone: it resolves
  references such as "option 1" to the real option. The excerpt is the
  source passage, word for word (at most 1500 chars). When the reply does
  not hold the quoted text, the item keeps the end of the reply instead.
- The detector looks for action the agent needs from the user now. It skips
  instructions for using a feature, preparation for the user's own task, and
  notices about a future approval or decision.
- A new ask becomes a `detected` item at once. A repeat bumps its item. An
  open tool or detected item whose resolve score is at or above
  `resolveThreshold` closes as `resolved`.

Inbox also checks user messages as they arrive. It listens for
`experimental_thread.events` and reads user-initiated `client/turn/requested`
events from the SDK. It skips Inbox replies and messages from other agents.
For each open item of the thread (card, tool, or detected), the Decisions API
scores whether the message answers the item or makes it no longer needed. The
request includes the item's kind, question, options, recommendation, and
excerpt, and the end of the agent's message just before the user's message
(`previousReply`), so a short "yes" or "kör" can match the question it
replies to. A moot answer ("already fixed", "skip that", a dropped plan)
counts too. A score at or above `answerThreshold` closes the item as
`answered-in-thread` ("Answered in thread" in Closed), with the message as
its answer and an `auto-resolved` row in the action log. A card is cancelled
first, as **Done** does. Each check writes a row to `bb inbox detections`:
`answered-in-thread`, `answer-miss` (with the scores per item), or
`answer-error`. A failed check (a timeout, for example) runs once more after
60 seconds. A card with several decisions closes only when the message
settles all of them. Use **Reopen** in the focus view, or `bb inbox reopen
<id>`, to undo a wrong close. A message from before the reopen cannot close
the item again. A reopened card item becomes a plain item: its card stays
cancelled, and answers go to the thread as text. It keeps a detached copy of
the card, so the answer check still sees every decision, and the context
lists every choice.

Each turn-end run writes one row to `detection_log` (outcome, scores, whether pass 2
ran, created, repeated and resolved ids, duration, error). The plugin keeps
the last 2000 rows. Use `bb inbox detections` to tune the thresholds. A
detector error logs a warning and changes nothing.

## Settings

| Key                | Default      | Meaning                                                  |
| ------------------ | ------------ | -------------------------------------------------------- |
| `openaiApiKey`     | (none)       | Secret. Turns detection on.                              |
| `detectionModel`   | `gpt-6-luna` | Model for ask detection and answer checks.               |
| `askThreshold`     | `0.6`        | Pass 2 runs at or above this ask score.                  |
| `resolveThreshold` | `0.8`        | An item resolves at or above this score.                 |
| `answerThreshold`  | `0.7`        | An item closes as answered in thread at or above this score. |
| `pings`            | `true`       | One push per new item, and the daily nudge.              |
| `nudgeHour`        | `9`          | Hour of the daily nudge (0-23, server local time).       |
| `feedbackThreadId` | (empty)      | Thread that gets each rejected item and its reason.      |
| `name`             | (empty)      | Shown under the Home greeting. Empty shows the date.     |

```
bb plugin config radar set pings false
```

## CLI

```
bb inbox open [--json]
bb inbox list [--json] [--thread <id>] [--project <id>] [--all] [--limit <n>]
bb inbox ask --kind <decide|approve|do> --question <q> [--context <md>]
             [--key <key>] [--option <o>]... [--recommendation <r>] [--ref <ref>] [--thread <id>] [--json]
bb inbox close <id> [--reason <text>] [--json]
bb inbox dismiss <id> [--json]      # same as Already resolved
bb inbox reject <id> --reason <text> [--json]
bb inbox reopen <id> [--json]       # undo a close by detection
bb inbox log [--action resolved|rejected|auto-resolved|reopened] [--limit <n>] [--json]
bb inbox examples list [--json]
bb inbox examples delete <rej-id> [--json]
bb inbox status [--json]
bb inbox detections [--limit <n>] [--json]
```

`bb inbox open` shows the Home page in apps connected when the server sends
the request. With `--json`, `{"ok":true}` confirms that the server sent it.

`bb inbox list --json` prints an array that matches `cliItemSchema` in
`contract.ts` exactly. Starbase reads it; fields are only added, never
renamed or removed. See `skills/inbox/SKILL.md` for examples.

Use the same `--key` for the same question across threads in a project.
A repeat bumps an open or snoozed item or returns its saved answer from the last seven days.

## Migration from inbox and home

On load, before it serves a read, Radar copies the data of the old `inbox`
plugin into its own store (`legacy-import.ts`):

- every item (all statuses), every rejected example, and the detection log,
  from `<dataDir>/plugins/inbox/data.db`, opened read-only;
- the settings and the OpenAI key of `inbox`, and the `name` setting of
  `home`. A value that Radar already has wins.

The copy uses `INSERT OR IGNORE`, then counts the rows on both sides. It
records a marker only when every source row is in Radar, so a failed copy
runs again on the next load. It never changes or deletes the old data, which
stays as a backup. Disable the old plugins with `bb plugin disable inbox` and
`bb plugin disable home`. Do not remove them: `bb plugin remove` deletes
their data.

## Card sync

The card mirror rests on facts proven live on 2026-11-25:

- A decision card from the builtin decisions plugin is a pending plugin
  interaction: `{ id: "pint_…", threadId, status: "pending", expiresAt
  (7 days), origin: { kind: "plugin", pluginId: "bb--decisions",
  rendererId: "decisions" }, payload: { kind: "plugin", title, data: {
  headline, decisions: [{ question, context, options: [{ label, does }],
  suggested, links }] } }, resolution: null }`.
- The decisions frontend submits `{ answers: [ { option: <index> } | {
  text: "<own answer>" } ] }`, one per decision, in order.
- `bb thread interactions respond pint_… thr_… --value
  '{"answers":[{"option":1}]}'` from outside the thread settled the card:
  status `resolved`, resolution `{ kind: "plugin_submitted", description:
  { title: "Decided: <headline>", detail: "- Decision 1 — <question>: Pick
  B" } }`, and the thread's agent received the answer and replied.

So the plugin:

- mirrors each card on `interaction.pending` (once per interaction id),
- answers it with `bb.sdk.threads.interactions.respond({ threadId,
  interactionId, value: { answers } })`, and dismisses it with
  `interactions.cancel`,
- closes the item with `card-settled` when the card settles elsewhere
  (answered or written to in the thread, dismissed, expired). It checks with
  `interactions.get` on thread activity for threads with open cards, on
  `thread.idle`, every 5 minutes, and at startup. The item's answer is the
  resolution detail when there is one.
- At startup it also scans non-archived threads updated in the last 7 days
  (at most 200) for cards that went pending while it was not loaded.

## Develop

```
npm install --include=dev --legacy-peer-deps
npm test
npm run typecheck
bb plugin build .
```

Files: `contract.ts` (shared shapes), `server.ts` (wiring), `store.ts`
(SQLite store), `cards.ts` (card parsing and answers), `detection.ts`
(the two-pass detector), `legacy-import.ts` (the one-time copy from
`inbox` and `home`), `app.tsx` (the thread inbox and wiring), and `home/`
(the Home page and its `home_*` RPC).
