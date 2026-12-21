# An undo of an automatic close needs a boundary and the original data

date: 2026-12-21
status: verified
scope: a Reopen, undo, or restore action for something a detector or a background job closed
keywords: reopen, undo, auto-resolved, answered-in-thread, retry, cursor, replay, detached card
evidence: radar 0.6.0 (PR 49) added Reopen for items closed by the thread answer check. Review round 1 found that a reset answer cursor and a delayed retry replayed the old message and closed the item again. Round 2 found that reopen dropped the card data, so the check lost the card's other decisions and a context clip removed choices.
action: Before you add an undo, list every path that can apply the automatic close again (cursor resets, retries, startup scans) and block inputs from before the undo time. Keep the original structured data on the undone record; derive display text from it, and put short choices before long text that a clip can cut.
verify: plugins/radar/server.test.ts "does not close a reopened item again with a message from before the reopen" and "does not let a delayed retry close a reopened item" fail when `answerable` ignores `reopenedAt`.
retire-when: Radar drops Reopen, or the answer check keeps a persisted per-item message boundary.
