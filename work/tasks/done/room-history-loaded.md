---
title: A room store says when the newest page has loaded (historyLoaded)
slug: room-history-loaded
blockedBy: []
covers: []
---

## What to build

`@missiv/client`'s `openRoom` (ADR-0009) shows a room's messages, `hasOlder` and `loadingOlder`, but nothing says that the NEWEST PAGE, which the room sends on opening (a public room) or on the admission (a contract-gated room), has arrived and been opened. A reader cannot tell "the page is on its way or being opened", "the room is empty" and "a live message was opened before the page" apart. Raised by conquest (conquest-bootstrap-spikes origin/main `spikes/3-messages/src/missiv-broker.ts`, its faction rooms; `spikes/3-messages/FINDINGS.md` "Spike 3c"), which works around it with a 250 ms quiet period (3 s cap) and a contiguous seq cursor. The idea note `work/notes/ideas/room-history-loaded-flag.md` has the analysis, checked against the server.

Build, in the room store only (the server already sends what is needed):

- The `Connected` state gains `historyLoaded: boolean`: `false` from each socket open until the newest page's `history` frame (no `before`) has been received AND every message in it opened; then `true`, published together with those messages. An empty room's page (`messages: []`) turns it `true` too, so "empty" and "not yet" differ. Live messages, presence (`joined`/`quit` of others), `loadOlder` pages and errors leave it unchanged.
- `hasOlder` from the newest page is published with that page (when its messages are shown), not on the frame's arrival: today a live message opened first publishes the page's `hasOlder` with the page still missing. Once `historyLoaded` is true, `hasOlder` is the room's answer for the page shown.
- In a contract-gated room the server sends nothing before the admission, so `historyLoaded` stays `false` while the session is not admitted (logged out, refused, unavailable). On its own `quit` (a logout or a demotion by the contract) in a gated room it goes back to `false`: the room stops sending to it until the next admission, whose new newest page turns it `true` again. In a public room a logout changes nothing (the reader keeps reading).
- If two newest pages overlap (a demotion and re-admission while the first is still being opened), the later one decides: the earlier one finishing never turns the flag `true` on its own.
- Documentation: the client's README (`openRoom`), `openRoom`'s JSDoc and `docs/architecture.md`: what `historyLoaded` promises, that a gated room's reader reads it with `loginStatus`, and that an inbox-style reader waits for it (instead of a quiet period) and then trusts `hasOlder`.

## Acceptance criteria

- [x] `openRoom`'s Connected state has `historyLoaded: boolean`, with the behaviour above.
- [x] Tests in the room store's style (fake sockets): false on open; true only once the newest page's messages are opened (a page whose key-set fetch is slow, while a live message opens first, shows the live message with `historyLoaded: false` and the page's `hasOlder` not yet published); true for an empty page; reset to false on a reconnect; unchanged by a live message, presence and a `loadOlder` page; in a gated room false until the admission's page, back to false on its own `quit`; overlapping newest pages, the later decides.
- [x] The client-server test of the room (real in-process room) shows `historyLoaded` turning true for an empty and a non-empty room.
- [x] README, JSDoc and `docs/architecture.md` describe it; a changeset for `@missiv/client`.
- [x] The `dorfl.json` verify gate green (packaging, format, build, test on every package and platform).

## Decisions

Recorded at the choice sites (`packages/client/src/lib/room/index.ts`: the `Connected` type, `receive`, the `history` and `quit` frames, `loadOlder`); none meets the ADR gate (easy to reverse, no users). The idea note this came from is discharged (deleted; it is at missiv `db12cfb`, `work/notes/ideas/room-history-loaded-flag.md`).

- **A page names the newest page it follows.** Each newest page received (and, in a gated room, its own `quit`) advances a counter; a page (newest, or one `loadOlder` asked for) that finishes opening after a newer newest page came is dropped whole, messages included: it may not join the newer page (a gap below its floor). So only the last newest page turns `historyLoaded` true, and stale pages never show.
- **`hasOlder` is set when its page is shown**, for `loadOlder` pages as for the newest one, so `hasOlder` and `messages` are always published together.
- **`loadOlder()` is a no-op until `historyLoaded`**: it pages back from the newest page, so before that it is a no-op (as it is without `hasOlder`).
- **A `loadOlder` answer that comes after a newest page overtook it is ignored**, and `loadingOlder` ends with that newest page (before, the answer was shown as a stray page and `loadingOlder` could stay true for the socket's life). A gated room's own `quit` ends `loadingOlder` too.
- **A newest page arriving while `historyLoaded` is true turns it false at once**. On the wire a gated session's own `quit` always comes first (the server sends it to the session before it stops reading), so this is only a guard.
- **"Gated" is read from the room name** (`@<domain>!<authorization>`), the same rule as the server's; a public room's logout leaves `historyLoaded` as it is, since the reader keeps reading.

## Blocked by

- None. Can start immediately (signed paged rooms are released: `@missiv/client` 0.11.0).

## Prompt

> Goal: let `openRoom`'s readers know when the newest page of a room has loaded, so a consumer stops guessing with a quiet period. Read ADR-0009, the done task `work/tasks/done/signed-paged-rooms.md`, the idea note `work/notes/ideas/room-history-loaded-flag.md` (its "What the server does" section is checked against `Room.ts`), the room store (`packages/client/src/lib/room/`: `receive`, `onOpen`, the `history` and `quit` frames, `generation`) and its tests, the room tests in `test/client-server`, and the consumer: conquest-bootstrap-spikes origin/main `spikes/3-messages/src/missiv-broker.ts` (`joined()`'s quiet-period wait, the contiguous cursor, `pagedToTheStart`).
>
> Build test-first: `historyLoaded` as described above, `hasOlder` of the newest page published with that page, the gated-room reset on its own `quit`, the later of two overlapping newest pages deciding. Client only; missiv has no users, so no versioning. Update the README, the JSDoc, `docs/architecture.md`, and add a changeset.
>
> FIRST, check this task against current reality (it is a launch snapshot and may have DRIFTED): does it still match the code, ADR-0009 and the done tasks? If not, route it to needs-attention with the discrepancy (WORK-CONTRACT.md "Drift is a needs-attention signal").
>
> RECORD non-obvious in-scope decisions durably and link them from the done record (an ADR if it meets the gate in `ADR-FORMAT.md`, else a JSDoc at the choice site, a `## Decisions` block, or a dated observation).
>
> Done means: the acceptance criteria above, the gate green, and conquest told (session conquest/spike-3) which `@missiv/client` release carries it and its exact shape, so conquest's adapter can replace its quiet period.
