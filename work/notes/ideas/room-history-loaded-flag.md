---
title: A room store that says when the newest page has loaded
type: idea
status: incubating
created: 2026-12-12
---

# Raised by conquest's faction chat; the human asked for this note (2026-12-12)

`@missiv/client`'s `openRoom` (ADR-0009) publishes a `Connected` state with `messages`, `hasOlder` and `loadingOlder`, but nothing that says the NEWEST PAGE, which the room sends after the login (or the admission, in a contract-gated room), has arrived and been opened. A consumer that reads a room as an inbox (what is new since the last seq I read?) cannot tell three states apart:

- the page is still on its way, or still being opened (each message's key set fetched by keyRef, its signature checked, its handle checked with the app's resolver);
- the room is empty;
- a live message was opened BEFORE the page (a single message opens faster than a page), so the state shows `[N]` with `hasOlder: false` while seqs below N are about to appear.

`hasOlder` does not settle it either: the store resets it to `false` on every socket open (`onOpen`) and sets it only when the `history` frame lands, so after a reconnect it reads `false` while the page is missing. Worse, it is assigned when the frame ARRIVES but published by whichever `receive` finishes next: a live message opened before the page publishes the page's `hasOlder` with the page's messages still missing.

`loginStatus` does not settle it in a gated room: on an admission the server sends the newest page and THEN broadcasts the session's own `joined`, but the store opens the page asynchronously, so `LoggedIn` is usually published before the page's messages are.

## How conquest works around it today

conquest-bootstrap-spikes `main` ca39d60, `spikes/3-messages/src/missiv-broker.ts` (its faction rooms; FINDINGS "Spike 3c"):

- it treats a room as joined once the store has been QUIET for 250 ms after the login, with a 3 s cap (a busy room may never go quiet; presence updates restart the wait too);
- it moves its read cursor only through a CONTIGUOUS run of seqs from the last one read (room seqs have no holes), so a live message shown before the page never moves the cursor past it, and the next read finds the page;
- it jumps a gap at the bottom only when the same read paged back with `loadOlder` until `hasOlder` turned false (history the room no longer keeps, `ROOM_HISTORY_LIMIT`).

It works, but the quiet period is a guess (it costs 250 ms on every join and can still be fooled by a slow page), and after a reconnect there is no wait at all.

## The idea

Add to the room's `Connected` state something like `historyLoaded: boolean` (or a `page` state: `'loading' | 'loaded'`):

- `false` from each socket open (as `hasOlder` is reset today) until the newest page's `history` frame has been received AND every message in it opened (published together with those messages);
- `true` also for an empty room (the server's `history` frame with no messages), so "empty" and "not yet" differ;
- unchanged by live messages and presence frames.

A consumer then waits for `historyLoaded` instead of a quiet period, and an inbox-style reader can trust `hasOlder` once `historyLoaded` is true. Optionally the same for `loadOlder` (it has `loadingOlder` already).

## What the server does (checked against `packages/server/src/Room.ts`, missiv main fea52c5)

- `welcome` reads the newest page (`ROOM_JOIN_PAGE`, 50) and always delivers it as one `history` frame with no `before`, an empty room included (`messages: []`, `hasMore: false`).
- A public room calls `welcome` on every socket open, before the `challenge`, so the page comes whether or not the reader logs in.
- A contract-gated room delivers nothing to a session that is not admitted (no roster, no page, no broadcast). The login that admits it calls `welcome` (roster, then the page), then broadcasts its `joined`. A refused or `unavailable` login sends no page. A login as another handle while still admitted sends none either (the session never stopped reading).
- A logout or a demotion (a re-check the contract refuses) in a gated room ends the session's reading; the next admission sends a new newest page, which the store already treats as `newest` (what was shown below it goes).

So the flag can always turn true for a reader the room lets read, and stays false, correctly, for a gated room's session that is not admitted: a consumer reads it together with `loginStatus`.

## Cost and open questions

- Client only: the store flips the flag when the newest frame's `receive` has finished, and publishes `hasOlder` from that same frame then (not on arrival), which also fixes the race above. If two newest frames overlap (a demotion and re-admission while the first is still opening), the later one decides.
- In a gated room, whether the store resets the flag to false on its own `quit` (a logout or a demotion: it reads nothing until the next admission's page). Likely yes, since messages sent meanwhile are missed until that page.
- Whether the flag belongs per connection (reset on reconnect, as above) or "ever loaded"; per connection matches `hasOlder` and what a reader needs after a reconnect.
- jolly-roger's room panel (which has to adopt the ADR-0009 store anyway) could use it for its loading state.
