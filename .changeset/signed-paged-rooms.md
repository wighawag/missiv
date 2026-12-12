---
'@missiv/common': minor
'@missiv/server': minor
'@missiv/client': minor
'missiv': minor
'@missiv/bun': minor
---

Rooms: signed messages, a long paged history, members with handles, and admission checked again (ADR-0009), a breaking change of the room's wire. A room message is signed by its sender's Ed25519 key (`missiv room message`: domain, room, messageID, sender, `senderHandle`, `senderKeyRef`, content SHA-256), checked by the server before it is stored and relayed and by every reader (`@missiv/client`'s `openRoomMessage`). The socket speaks typed frames (`login`, `logout`, `message`, `history`; `challenge`, `joined`, `quit`, `message`, `history`, `error` naming a refused messageID). Each room keeps `ROOM_HISTORY_LIMIT` messages (default 10000) in SQL behind the `RoomHistory` port (the `RoomMessages` table, migration `0007_room_messages`, on Node.js and Bun, so history survives a restart; the Room Durable Object's own SQLite on Cloudflare, a new class `ServerObjectRoomSQL`); a reader gets the newest 50 on joining and pages back with `history` frames (`openRoom`'s `loadOlder()` and `hasOlder`). A session logs in as a member (an account as a handle); a gated room's call data may name `(handle)` (32 bytes) beside `(address)`. A gated room renews each admission at most every `ROOM_ADMISSION_TTL_SECONDS` (default 60) and logs out a member the contract no longer admits; an unreadable chain keeps it. Messages up to `ROOM_MESSAGE_MAX_LENGTH` characters (default 1024).
