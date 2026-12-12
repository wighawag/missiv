---
status: proposed
---

# Rooms: signed messages, a long paged history in SQL, members with handles, admission checked again

Amends ADR-0001 (contract-gated rooms) and ADR-0002 (rooms are unencrypted), and ADR-0003's known limit on rooms. Decided with the human on 2026-12-12, raised by conquest: faction chat goes through contract-gated rooms (`@<domain>!<authorization>`, an `eth_call` such as "this account may speak as this empire in faction F") rather than one direct message per member while missiv has no encrypted groups (the human: a spy in a big faction is cheap, so end-to-end encryption buys little there). missiv has no users, so the room's wire simply changes (no versioning).

**1. A room message is signed by its sender.** The sender's Ed25519 signing key signs once, over `missiv room message` and the lines `domain`, `room` (the full room name), `id` (the client's ULID), `sender`, `senderHandle`, `senderKey` (the keyRef of the key set) and `content` (its SHA-256), joined with `\n`, every field validated to hold no newline. The server checks it against the logged-in session's key set and refuses a forgery (a write filter, as for direct messages, ADR-0004); the messageID must be within 10 minutes of the server's clock and is unique in the room, so a retry answers the stored message. The reading client checks it again against the sender's key set fetched by keyRef (`getKeySet`, current or replaced), as `openMessage` does, and shows a message that fails as `unverified`. The content stays in clear: ADR-0002 holds (gated, not encrypted). This removes ADR-0003's limit that "a room message is only as authentic as the server": its authorship is now the sender's signature, though what the server chooses to relay (and withhold) is still its own.

**2. A room's history is long, stored in SQL, and paged.** Each message is stored under a seq per room (from 1) with the server's timestamp. On joining, a session is sent the newest page (50); older pages come on demand through a socket frame (`history`, before a seq, at most 100), answered in a contract-gated room only to an admitted session. A deployment keeps `ROOM_HISTORY_LIMIT` messages per room (default 10 000; 0 keeps every one), pruned on write. Storage is behind a `RoomHistory` port (append under the next seq, read a page, prune), one contract suite for every implementation: on Cloudflare the Room Durable Object's own SQLite (a new SQLite-backed class, since an object cannot be converted; the old rooms' history is left behind), on Node.js and Bun a `RoomMessages` table in their SQL database, so history survives a restart (it was 200 messages in memory). The rooms themselves stay as they are on Node.js and Bun (in-process objects holding the sockets); only the history moves. D1 was not chosen: one writer for the whole deployment, and a network round trip on every message from the room's object, which is why ADR-0005 kept D1 for the key directory only.

**3. A session is a member: an account and a handle (ADR-0008).** The login names a handle ('' by default: global chat, where players speak as themselves). A contract-gated room's call data may name `(handle)` beside `(address)`; the handle is then substituted as 32 bytes, so such a room requires a handle of 64 lowercase hex characters (conquest's empire id), and the contract decides whether the account may speak as that handle. A message's `senderHandle` must be the session's. One socket is one member: a player with two empires in one faction opens two sockets, or logs in again as the other. The roster names each session's handle. Outside a room that names `(handle)`, a handle is the account's claim, unproven, as in direct messages (the app's handle resolver checks it on the client).

**4. Admission is checked again while a session lasts.** In a contract-gated room, an admitted session's verdict is renewed at most every `ROOM_ADMISSION_TTL_SECONDS` (default 60): before a send once its verdict is older than that, and by a sweep of the room for sessions that only read (an alarm on Cloudflare, a timer in process). A session the contract no longer admits is demoted: it neither receives nor sends, is told `forbidden`, and the others see it quit. A chain that cannot be read keeps the last verdict (logged), never a refusal, as ADR-0007's `unavailable`. Cost: up to one `eth_call` per admitted session per TTL (about 200 a minute in a full 200-member faction). Before this, a session kept its admission until it closed, so the former holder of an empire stayed in its faction's room until it reconnected.

**5. A room message holds up to `ROOM_MESSAGE_MAX_LENGTH` characters** (default 1 024, was 256).

**6. The room's socket speaks typed frames** (`{type: ...}`): the client sends `login`, `logout`, `message`, `history` and the heartbeat's `ping`; the server sends `challenge`, `joined`, `quit`, `message`, `history` and `error` (naming the messageID it refuses, when it refuses a message). Login stays the challenge signed by the key set's signing key; login by session token, per-account rate limits and a single roster frame stay in spec `scalable-rooms`.

## Considered options

- **D1 for the history**: rejected (decision 2).
- **Unsigned messages attributed by the session** (as before): rejected; a faction's record of who said what is worth the 64 bytes and one Ed25519 verify, and the reader no longer has to trust the server for authorship.
- **Re-checking admission on every message**: rejected, an `eth_call` per message; the TTL bounds how long a removed member keeps reading and writing.
- **One socket for every handle of an account**: rejected; admission is per (account, handle), and a socket that speaks as several would need a verdict per message.
- **Encrypting faction rooms**: deferred to the group schemes (`sender-key-v1`, `mls-v1`), as ADR-0002 says.

## Consequences

- `@missiv/client`'s `openRoom` changes shape: signed messages opened on their own (`content` or `error`), a sender handle's status with the app's resolver, `loadOlder()` and `hasOlder`, a login `handle`. jolly-roger's room panel follows.
- New configuration: `ROOM_HISTORY_LIMIT`, `ROOM_ADMISSION_TTL_SECONDS`, `ROOM_MESSAGE_MAX_LENGTH`.
- Cloudflare: wrangler migration v4 adds the SQLite-backed Room class and v5 deletes the old one (its stored history is dropped), in two deploys: Cloudflare refuses to delete a class that the deployed binding still names, or that the new script does not export.
