---
title: Rooms with signed messages, a long paged history, members with handles, and admission checked again
slug: signed-paged-rooms
spec: signed-paged-rooms
blockedBy: []
covers: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15]
---

## What to build

ADR-0009, driven in place by the missiv/member-handles session (the human's go-ahead, 2026-12-12), as one task: the room's wire changes across every package at once.

## Acceptance criteria

- [x] `@missiv/common`: the room message, its signing payload and signature (test vector), the typed room frames
- [x] `@missiv/server`: `RoomHistory` and `SQLRoomHistory` (migration `0007_room_messages`), the `Room` on it: signed messages checked, retries and conflicts, the length limit and the window, history pages, login as a member with `(handle)`, admission renewed (before a send, by a sweep) and demotion, an unreadable chain kept
- [x] Cloudflare: `ServerObjectRoomSQL` (SQLite-backed, wrangler migration v4) with `DurableObjectRoomHistory`, its sweep an alarm, sessions and the room in each socket's attachment
- [x] `@missiv/client`: `openRoomMessage`, `openRoom` signed sends (stale re-signed once), opened messages, `loadOlder` / `hasOlder`, `handle`, `handles`; the demo app
- [x] Tests: the room history contract on libSQL, bun:sqlite and a Room Durable Object; `test/client-server` room tests (signed, history, a `(handle)` gated room, re-check and demotion, the identity chain) and store tests (pages, an unverified stored message, a handle); a signed message through the Worker kept for the next socket; the load harness's room adapter
- [x] ADR-0009; ADR-0001, ADR-0002, ADR-0003 amended; CONTEXT.md, `docs/architecture.md`, the client README; spec `scalable-rooms` trimmed; a changeset

## Decisions

Recorded at the choice sites (`packages/server/src/Room.ts` header, `platforms/cf-worker/src/rooms.ts`, `packages/client/src/lib/messages.ts`):

- A gated room's session reads nothing until admitted (no queued broadcasts, as before); admission sends it the roster and the newest page.
- `history` frames are not charged to the per-IP rate limiter.
- The contract's verdict is tri-state: another result or a revert refuses; an unreachable or unconfigured chain is unavailable (refused at login, kept at a re-check).
- A demoted session is logged out; a logout in a gated room ends its reading too.
- An admission the chain could not renew is tried again after `min(TTL, 60 s)`, never in a loop; a verdict that comes back after the session became another member is dropped (review).
- One `history` frame at a time per session (review).
- A socket's attachment holds the session's own fields only (Cloudflare's 2 KiB cap); the room's identity is kept once in the room object's SQLite (review).
- A reader checks the room a message was signed for (a server could move a signed message between rooms): `openRoomMessage`'s `expected.room` (review).
- A room name with an empty or a second authorization is refused.
- A room message carries no "revoked since" marker: a key set a contract account no longer accepts reads `unverified`. A handle resolver is asked with the room's name as the scope's `namespace`.
