---
title: Rooms with signed messages, a long paged history, members with handles, and admission checked again
slug: signed-paged-rooms
---

> Launch snapshot, records intent at creation, NOT maintained. Current truth: `docs/adr/` (here ADR-0009) + the code.

## Problem Statement

conquest wants faction chat in missiv's contract-gated rooms (an `eth_call` such as "this account may speak as this empire in faction F") while missiv has no encrypted groups. Today a room cannot carry it:

- a room message carries no signature: the server attributes it to the session, so a reader trusts the server for who said what;
- history is the last 100 messages sent on join, 200 kept in memory on Node.js and Bun (lost on restart), every message kept and never pruned on Cloudflare, with no way to page back;
- a session is an account: there is no handle (ADR-0008), so a contract cannot be asked about an empire;
- admission is checked only at login, so a member removed from a faction (an empire moved to another account) keeps reading and writing until its socket closes;
- a message is at most 256 characters.

## Solution

ADR-0009: a room message is signed by its sender's Ed25519 key and checked by the server and by every reader; each room keeps a long history (10 000 messages by default) in SQL behind a `RoomHistory` port, paged on demand; a session is a member (account and handle) and a room's call data may name `(handle)`; admission is renewed every minute while a session lasts; messages up to 1 024 characters; the room's socket speaks typed frames.

## User Stories

1. As a faction member, I want each message signed by its author, so that I trust who said what without trusting the server.
2. As a reader, I want a forged or altered message shown as unverified, never as someone's.
3. As a sender, I want a retried message (same messageID) stored once.
4. As a faction member, I want to scroll back through a long history, page by page.
5. As a newcomer, I want the newest messages at once and older ones only when I scroll.
6. As an operator, I want to bound each room's history (or keep it all), and have it survive a restart on Node.js and Bun.
7. As a player, I want to speak in my faction's room as my empire, the contract deciding whether my account may.
8. As a player, I want global chat to stay handle-free, so that I speak as myself.
9. As a player with two empires in one faction, I want each to speak as itself (two sockets, or a login as the other).
10. As a faction, I want a member who left (an empire transferred away) to stop reading and writing within a minute.
11. As a member, I want a chain outage not to throw me out of my room.
12. As a reader, I want a sender handle checked against the app's handle resolver, as in direct messages.
13. As a writer, I want up to 1 024 characters per message.
14. As an app developer, I want `openRoom` to expose signed messages, their verdicts, `loadOlder()` and `hasOlder`.
15. As an operator, I want the room's history on Cloudflare in SQL inside the room's object, with no shared writer.

### Autonomy notes

Decided with the human (ADR-0009); no open question. Driven in place by missiv/member-handles.

## Implementation Decisions

- **`@missiv/common`**: the room message (`RoomMessageToSign`, `RoomMessageToSend`, `RoomMessage` with `seq` and `serverTimestamp`), its signing payload (`missiv room message`, `domain`, `room`, `id`, `sender`, `senderHandle`, `senderKey`, `content` SHA-256), `signRoomMessage` / `verifyRoomMessage`, pinned by test vectors; the typed frames (client: `login {address, handle?, signature}`, `logout`, `message {message}`, `history {before?, limit?}`; server: `challenge`, `joined {address, handle, id, publicKey}`, `quit {address, handle, id}`, `message {message}`, `history {messages, hasMore}`, `error {error, code?, messageID?}`); the room name's grammar checked (no newline).
- **`@missiv/server`**: `RoomHistory` port (`append(room, message, now)` → appended / duplicate / conflict with the stored message; `page(room, {before?, limit})` → `{messages, hasMore}`; pruning to the limit in the append), its SQL implementation (migration `0007_room_messages`: `RoomMessages` keyed `(room, seq)`, unique `(room, messageID)`), its contract suite; the `Room` class on it (no key-value history), the login as a member (`(handle)` substitution requiring 64 lowercase hex), the signature check against the session's key set, the messageID window, the length limit, the TTL re-check of admission (before a send, and a sweep), demotion. `createInProcessRooms` gives each room the SQL history over its `getDB`.
- **Cloudflare**: a SQLite-backed Room class implementing `RoomHistory` on `ctx.storage.sql`, its sweep an alarm; wrangler migration adding it and deleting the old class; the binding renamed to it.
- **Config**: `ROOM_HISTORY_LIMIT` (10 000, 0 for all), `ROOM_ADMISSION_TTL_SECONDS` (60), `ROOM_MESSAGE_MAX_LENGTH` (1 024).
- **`@missiv/client`**: `openRoom` sends signed messages (`pending` until echoed by messageID, `failed` with the error naming it), opens each received one (`openRoomMessage`: the key set by keyRef, the signature, a sender handle's status with `handles`), pages back with `loadOlder()` / `hasOlder`, logs in with an optional `handle`, and shows a demotion.
- **Docs**: ADR-0001, ADR-0002, ADR-0003 marked amended by ADR-0009; CONTEXT.md (room, authorization), `docs/architecture.md` (rooms, configuration); spec `scalable-rooms` loses its "history bounded to 200" and "signed messages out of scope" lines.

## Testing Decisions

- The `RoomHistory` contract on libSQL, bun:sqlite and the Room Durable Object (Workers runtime): seq from 1, dedup, conflict, pages back, pruning, separate rooms.
- Test vectors of the room message's signing payload and signature.
- `test/client-server` (room tests through fake sockets wired to an in-process room, as today): a signed message relayed and opened; a forgery refused; history paged with `loadOlder`; a `(handle)` room admitting the right member only; a re-check demoting a member the contract stopped admitting, and keeping one when the chain is down; the length limit.
- The Cloudflare room through the Worker (hibernation kept, the alarm's sweep).

## Out of Scope

- Encrypted rooms (group schemes, ADR-0002).
- Login by session token, per-account rate limits, a roster frame (spec `scalable-rooms`).
- jolly-roger's room panel (follows the new `openRoom`).

## Further Notes

- conquest's side: conquest-bootstrap-spikes origin/main `docs/plans/conquest-bootstrap.md` OQ3 (e88005c). conquest is told the release that carries this.
