---
title: A handle resolver can say up to when it knows, and a message stored after that is pending, not not-held
slug: handle-resolver-known-until
blockedBy: []
covers: []
---

## What to build

Member handles (ADR-0008, task `member-handles`) let an app hand `@missiv/client` a `HandleResolver` that answers who holds a handle, as holding periods. `openMessage` (through `checkSenderHandle`) then marks each message's sender handle `held`, `not-held` or `unchecked`, by comparing the message's `serverTimestamp` with those periods.

A resolver backed by something that can LAG (an indexer behind the chain, a replica, a cache) cannot tell "the sender did not hold it" from "I have not seen the change yet". Raised by conquest (conquest-bootstrap-spikes `spikes/3-messages/FINDINGS.md`, "Spike 3c", and `docs/plans/conquest-bootstrap.md` OQ3): an empire moves to another account, the new holder writes at once, and a reader whose indexer has not caught up marks that message `not-held` and drops it. Its read cursor then moves past the message for good. A grace-window re-check works around it with today's API (the handle status is never cached, so opening a message again re-asks the resolver), but it guesses how long lag lasts.

The fix is in the resolver's contract, and stays generic (nothing about chains):

- The resolver's answer gains an OPTIONAL `knownUntil` (ms since the epoch, on the same clock of record as the holdings' `from`/`until`): how far its source has synced. Shape it as `holdings(handle, scope)` returning `{holdings, knownUntil?}`. missiv has no users, so the signature may simply change (no versioning, ADR-0008's preamble). An app that wants the old shape returns `{holdings}`.
- `HandleStatus` gains a fourth value, `pending`: the resolver gave a `knownUntil` and the message was stored after it. It means "the resolver cannot judge this message yet", never "the sender did not hold it". Without `knownUntil`, behaviour is exactly today's.
- `checkSenderHandle` and `openMessage` return it. For `handleTimeline` the real question is the current holder's open-ended holding (`until` undefined): it is only vouched for up to `knownUntil`, so messages after that are provisional in the timeline too; decide how to show it and record the choice.
- Documentation: the resolver's contract (what `knownUntil` promises), what an app should do with `pending` (keep the message, do not advance a read cursor past it, open it again once the resolver has advanced), and that a status is never cached, so re-opening is the re-check.

Optional, decide while building and record the choice: a way for the resolver to signal progress (for example an `onAdvance(listener)` on the resolver) so missiv's stores (`openOneConversation`) can re-check pending messages on their own and show them as "checking sender" meanwhile. If it is left out, say where an app does the re-check instead.

## Acceptance criteria

- [x] `HandleResolver` answers `{holdings, knownUntil?}`; `HandleStatus` is `'held' | 'not-held' | 'pending' | 'unchecked'`.
- [x] A message stored after `knownUntil` is `pending`; at or before it, `held`/`not-held` exactly as today; a resolver without `knownUntil` behaves exactly as today (tests for each, in the style of `handles.spec.ts`).
- [x] Opening the same message again after the resolver advances returns `held` or `not-held` (a test with a resolver whose `knownUntil` moves).
- [x] `handleTimeline`'s behaviour around `knownUntil` is decided, tested and documented.
- [x] The client's README/docs and `docs/architecture.md` describe the contract; CONTEXT.md if a term changes.
- [x] The `dorfl.json` verify gate green (packaging, format, build, test on every package and platform it covers).

## Decisions

Recorded at the choice sites (`packages/client/src/lib/handles.ts`, `conversation/index.ts`); none meets the ADR gate (easy to reverse, no users):

- **`knownUntil` is inclusive**: a message stored at `knownUntil` is judged, after it is `pending`. The resolver promises its holdings are right up to that time.
- **`handleTimeline`**: every message after `knownUntil` is `provisional` ("checking sender"); markers are drawn as the holdings date them. Cutting the current holder's open-ended holding at `knownUntil` was rejected: it would draw a transfer to nobody that never happened.
- **Progress signal: added, optional.** `HandleResolver.onAdvance(listener)` (returns its stop); `openOneConversation` subscribes while active and checks its `pending` messages again at each call, one pass at a time. Without it, the app re-opens the thread or the message (`openMessage`) once its source advanced. The list store needs none (it shows rows, not messages).
- **A message opened across an advance is checked again**: the store counts the resolver's advances, and a batch that finishes opening after one, with a pending message, re-runs the check (review). A resolver call that throws leaves that message pending and sets the store's error, which the next pass that judges every message clears.
- **"Do not move a read cursor past a pending message" means the app's own processing cursor**: missiv's read point (`markRead`) is about reading and may cover a pending message the user saw.
- **`pending` is never cached**, as no handle status is: opening a message again is the re-check, at no cost to missiv's server.

## Blocked by

- None. Can start immediately (member handles are released: missiv `main` 1d85b3e, `@missiv/client` 0.9.0).

## Prompt

> Goal: let missiv's client tell "the app's handle resolver has not caught up" apart from "the sender did not hold the handle". Read ADR-0008 (member handles), the done task `work/tasks/done/member-handles.md`, the client's handles module and its spec (`checkSenderHandle`, `HandleResolver`, `HandleHolding`, `handleTimeline`, `openMessage`'s `handles` argument), and the consumer that raised it: conquest-bootstrap-spikes origin/main `spikes/3-messages/src/missiv-broker.ts` (its `holdings` resolver and how it drops `not-held`) and `spikes/3-messages/FINDINGS.md` "Spike 3c" (the limit recorded for CB4).
>
> Build: the resolver answers `{holdings, knownUntil?}`; a message whose `serverTimestamp` is after `knownUntil` gets the new status `pending`; nothing changes for a resolver without `knownUntil`; document what an app does with `pending`. Decide (and record) how `handleTimeline` treats holdings past `knownUntil`, and whether the resolver gets a progress signal for the stores. missiv has no users: change the signature, no versioning or migration.
>
> FIRST, check this task against current reality (it is a launch snapshot and may have DRIFTED): does it still match the code, ADR-0008 and the done tasks? If not, route it to needs-attention with the discrepancy (WORK-CONTRACT.md "Drift is a needs-attention signal").
>
> RECORD non-obvious in-scope decisions durably and link them from the done record (an ADR if it meets the gate in `ADR-FORMAT.md`, else a JSDoc at the choice site, a `## Decisions` block, or a dated observation).
>
> Done means: the acceptance criteria above, the gate green, and conquest told (session conquest/spike-3, or a note in conquest-bootstrap-spikes) which release carries it, so conquest's adapter can keep `pending` messages instead of dropping them.
