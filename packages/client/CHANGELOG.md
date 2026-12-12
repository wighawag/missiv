# @missiv/client

## 0.12.0

### Minor Changes

- 4e74dfd: A room store says when the newest page has loaded (task `room-history-loaded`). `openRoom`'s connected state gains `historyLoaded: boolean`: false from each socket open until the newest page the room sends (on opening; in a gated room on the admission) is opened and shown, an empty room's included; in a gated room false again from its own `quit` (a logout or a demotion) until the next admission's page. Live messages, presence and `loadOlder` pages leave it as it is. `hasOlder` is now published with the page it describes (a live message opened first no longer publishes the page's `hasOlder` before its messages). `loadOlder()` is a no-op until `historyLoaded`, and a page it asked for that a newer newest page overtook (a demotion and re-admission meanwhile) is dropped, `loadingOlder` ending with that newest page. A reader waits for `historyLoaded` instead of a quiet period, then trusts `hasOlder`.

## 0.11.0

### Minor Changes

- 410ceaa: Rooms: signed messages, a long paged history, members with handles, and admission checked again (ADR-0009), a breaking change of the room's wire. A room message is signed by its sender's Ed25519 key (`missiv room message`: domain, room, messageID, sender, `senderHandle`, `senderKeyRef`, content SHA-256), checked by the server before it is stored and relayed and by every reader (`@missiv/client`'s `openRoomMessage`). The socket speaks typed frames (`login`, `logout`, `message`, `history`; `challenge`, `joined`, `quit`, `message`, `history`, `error` naming a refused messageID). Each room keeps `ROOM_HISTORY_LIMIT` messages (default 10000) in SQL behind the `RoomHistory` port (the `RoomMessages` table, migration `0007_room_messages`, on Node.js and Bun, so history survives a restart; the Room Durable Object's own SQLite on Cloudflare, a new class `ServerObjectRoomSQL`); a reader gets the newest 50 on joining and pages back with `history` frames (`openRoom`'s `loadOlder()` and `hasOlder`). A session logs in as a member (an account as a handle); a gated room's call data may name `(handle)` (32 bytes) beside `(address)`. A gated room renews each admission at most every `ROOM_ADMISSION_TTL_SECONDS` (default 60) and logs out a member the contract no longer admits; an unreadable chain keeps it. Messages up to `ROOM_MESSAGE_MAX_LENGTH` characters (default 1024).

### Patch Changes

- Updated dependencies [410ceaa]
  - @missiv/common@0.11.0

## 0.10.0

### Minor Changes

- 1aa7270: A handle resolver can say up to when it knows (task `handle-resolver-known-until`). `HandleResolver.holdings` now answers `{holdings, knownUntil?}` (was the holdings alone): `knownUntil` is how far its source (an indexer, a replica) has synced. A message stored after it gets the new `senderHandleStatus` `pending` (not judged yet), never `not-held`; without `knownUntil`, nothing changes. An app keeps a pending message and opens it again once its resolver advanced (a status is never cached); a resolver with `onAdvance(listener)` lets `openOneConversation` check its pending messages again on its own. `handleTimeline` takes `knownUntil` and marks every message after it `provisional`.

## 0.9.0

### Minor Changes

- 9649aa5: Member handles (ADR-0008), a breaking change of the 0.6 direct-messaging wire: a member of a conversation is an account and an app-chosen handle (`[0-9A-Za-z_-]{0,64}`, '' for none), so an app whose accounts hold several identities (conquest's empires) gets one thread per pair of identities. The 1:1 conversationID is the two members, the greater first, joined by `,` (`0x…[.handle],0x…[.handle]`); a message carries `senderHandle`, which its signature (and `pairwise-v1`'s key derivation) covers. Inbox rows, statuses, read points and blocks are keyed by member: `listConversations` filters by `handle`, `accept` / `reject` / `markRead` name the acting handle, `block` (new) blocks a member or, with no handle, a whole account, and `unblock` without a handle lifts every block of an account. Two handles of one account may message each other (accepted, unread, never pushed). Pushes name both handles. missiv never proves a handle: `@missiv/client`'s `openMessage` checks a sender handle against the app's `HandleResolver` (`senderHandleStatus`), and `handleTimeline` merges a counterpart's threads with a handle that changed accounts. The client splits a sync of more than 1000 conversations into several frames. Storage: migration `0006_member_handles` makes the direct-messaging tables again (their rows are dropped; the key directory is kept), and the Cloudflare Durable Objects start a new storage generation.

### Patch Changes

- Updated dependencies [9649aa5]
  - @missiv/common@0.10.0

## 0.8.0

### Minor Changes

- bbe6fb9: Contract accounts (Safes, 4337 / 7702 / frame-transaction and post-quantum accounts) can register and message: every ownership proof is checked with delegated-identity 0.3's `verifyAccount`, on the app origin's **identity chain** when one is configured, where the account's code decides by ERC-1271 (ERC-6492 before deployment). With no chain configured nothing changes: wallet accounts only, by `ecrecover`, as before. ADR-0007.

  - `@missiv/common`: the error code `unavailable` (503); `RegisteredKeySet.verifiedAtBlock` and `DomainUser.verifiedAtBlock`; an ownership signature is opaque bytes up to 49,152 bytes (`OwnershipSignatureSchema`, `MAX_OWNERSHIP_SIGNATURE_BYTES`), no longer capped at 511.
  - `@missiv/server`: `IDENTITY_CHAINS` (`<domain>=<chainId>@<rpcUrl>`, or `<domain>=<chainId>` with the RPC of `CHAIN_<chainId>`), `IDENTITY_POLICY`, `IDENTITY_CALL_GAS` and the security parameters `IDENTITY_PROOF_TTL_SECONDS` (600), `IDENTITY_CODE_TTL_SECONDS` (300), `IDENTITY_REFUSAL_TTL_SECONDS` (5). `register` checks the proof on the chain; opening a session and a room login check a contract account's stored proof again (a Safe that removed the signing owner gets no new session); an unreadable chain answers 503 `unavailable`, never 403. The `KeyDirectory` port gains `recordVerification` and `register`'s `verifiedAtBlock`. Migration `0005_verified_at_block`: run it on Node.js and Bun at start as usual, and apply it to the cf-worker's D1 database with `wrangler d1 migrations apply`.
  - `@missiv/client`: `createMissivRegistration({identity: {chain}})` gives the app's identity chain to every check (`jsonRpcChainReader` and `createVerificationCache` re-exported from delegated-identity); `verifyOwnership`, `verifyKeySet`, `verifyDomainUser` and `openMessage` take it too, and throw `IdentityChainUnavailableError` when the chain cannot be read. `openMessage` shows a message whose sender's contract account has since stopped accepting its key set with `senderKeyRevoked` (`{authorizedAtBlock}` when the chain proves the account accepted it at the key set's `verifiedAtBlock`, `{}` otherwise), never as verified.

### Patch Changes

- d45bb03: Depend on delegated-identity ^0.3.2. The server's identity-chain reader uses the library's own per-exchange timeout (`timeoutMs`, 10 s) instead of missiv's fetch wrapper: a hung RPC still answers 503 `unavailable`, a contract check making up to three exchanges in a row.
- 171b3ab: Depend on delegated-identity ^0.3.3: no identity-chain RPC URL reaches a log past its origin. An RPC URL with credentials (`user:password@`) in `IDENTITY_CHAINS`, or in a `CHAIN_<chainId>` it names, is now refused, failing every request that checks a proof until it is fixed: put an API key in the URL's path or query instead.
- Updated dependencies [bbe6fb9]
- Updated dependencies [d45bb03]
- Updated dependencies [171b3ab]
  - @missiv/common@0.9.0

## 0.7.0

### Minor Changes

- 4c48909: Read receipts for direct messages: each inbox row carries `otherReadSeq`, how far the other member read the conversation, moved by their `markRead` while both share read receipts (shared by default, an opt-out per account and domain, reciprocal). ADR-0006 "Amendment: read receipts".

  - `@missiv/common`: `Conversation.otherReadSeq`; `ActionGetSettings` / `ActionSetSettings` and `InboxSettings` (`readReceipts`).
  - `@missiv/server`: `markRead` also raises the other member's `otherReadSeq` (at most their `lastSeq`, with their next inbox version) and pushes their row; `POST /api/private/getSettings` and `/setSettings`; the `Inbox` port gains `getSettings` and `setSettings`. Migration `0004_read_receipts` (the `otherReadSeq` column, the `InboxSettings` table): run it on Node.js and Bun at start as usual, and apply it to the cf-worker's D1 database with `wrangler d1 migrations apply`.
  - `@missiv/client`: `openOneConversation`'s `Fetched` state has `otherReadSeq`, and with `markAsAcceptedAndRead` it marks read only while the thread is visible (`visibility`, by default the page's visibility, `documentVisibility`); `API.getSettings` and `API.setSettings`.
  - cf-worker (a deployment): the Inbox Durable Object keeps the user's settings and sends each read receipt to the other member's Inbox object, retried by alarm until acknowledged.

### Patch Changes

- Updated dependencies [4c48909]
  - @missiv/common@0.8.0

## 0.6.0

### Minor Changes

- b7cb5fb: Room to grow the live inbox channel's wire, so later optional frames (typing, presence) cannot break a socket; and on Cloudflare a client that vanished no longer suppresses its pushes for up to an hour.

  - `@missiv/common`: a server frame `{type: 'welcome', features}` (the optional client frames the server accepts; `INBOX_SERVER_FEATURES`, empty for now) and `readInboxClientFrame`, which reads a client frame as a `sync`, a frame of an unknown type (to ignore) or invalid.
  - `@missiv/server`: every accepted inbox socket is sent `welcome` first, and a client frame that is a JSON object with a string `type` other than `sync` is ignored instead of closing the socket; anything else (not JSON, no `type`, a malformed sync) still closes it 1008. `inboxWelcomeFrame` is exported for platforms that hold their own sockets.
  - `@missiv/client`: `InboxChannel.features`, what the current socket's welcome named, undefined while none is known (polling, before the welcome, or an older server). Older clients ignore the welcome, as they ignore any frame they do not know.
  - cf-worker (a deployment): the Inbox Durable Object sends the welcome and ignores unknown frames the same way, and `isOnline` (used by `PUSH_SKIP_WHEN_ONLINE`) counts a socket only while it answered a ping, or was accepted, within the last 90 s (`getWebSocketAutoResponseTimestamp`, which wakes nothing). Before, any socket whose session had not expired counted, so a phone that dropped off the network without a close frame stopped its pushes until its token expired.

### Patch Changes

- Updated dependencies [b7cb5fb]
  - @missiv/common@0.7.0

## 0.5.0

### Minor Changes

- 3def73c: The live inbox channel (ADR-0006 "Live channel"): one WebSocket per signed-in client, and no more polling.

  - `@missiv/server`: `GET /api/inbox/ws` where the platform holds the sockets (`ServerOptions.liveInbox`, `createInProcessLiveInbox()`), the session token offered at the upgrade as `Sec-WebSocket-Protocol: missiv-inbox, <token>` and refused 401 before any socket otherwise. Every new message is pushed to both members' open sockets (the sender's other devices included, never to a member who blocked the sender) with each member's inbox row; `accept`, `reject` and `markRead` push the changed row to the user's own sockets; a `sync` is answered with what the client missed, then `ready`; at the token's expiry the socket is closed with 4001 `session-expired`. `PUSH_SKIP_WHEN_ONLINE=true` sends no Web Push to a recipient with the channel open (off by default; the push itself is unchanged). New port method `Inbox.getConversation`, new `LiveInbox` port.
  - `missiv` (Node.js) and `@missiv/bun`: serve the live inbox channel.
  - `@missiv/common`: the channel's wire (`INBOX_WS_PATH`, `INBOX_WS_PROTOCOL`, `INBOX_CLOSE_SESSION_EXPIRED`, `InboxSyncSchema`, `InboxServerFrame`, `inboxConversationKey`).
  - `@missiv/client`: `openConversationList` and `openOneConversation` run on one shared socket (`openInboxChannel`) and no longer poll; breaking: their `pollingInterval` is removed (`retryDelayMs` and `createWebSocket` are new). `API.getSession`. On cf-worker, which has no live channel yet, the stores update only when opened again.

- ab69a57: missiv on delegated-identity 0.2's key sets (ADR-0004 decision 1): an account registers, per domain, a key set (an Ed25519 signing key and an X25519 encryption key, derived from `@etherplay/connect`'s origin key, so every device of the account has the same) with the wallet's ownership signature of it. Breaking, and the database starts empty (the 0.6 schema, `0001_v0_6`; a 0.5 database fails to migrate).

  - `register` takes `keySet` and `ownershipSignature` (was `signature`, over a secp256k1 key) and must be signed by the key set's signing key; a key set or key registered for another account or domain is refused (409), a replayed registration too.
  - `DomainUser` carries `keySet`, `keyRef` and `ownershipSignature` (was `publicKey` and `signature`); `getKeySet {domain, keyRef}` returns any registered key set, current or replaced.
  - Every request, the room login included, is signed with delegated-identity's Ed25519 envelope by the signing key; `@missiv/common` no longer re-exports delegated-identity's helpers (import them from `delegated-identity`).
  - Messages keep 0.5's per-copy format: each copy signed with the sender's Ed25519 key (`signMessageCopy`, `verifyMessageCopy`, replacing `recoverMessageCopySigner`) and encrypted under the X25519 agreement of the two key sets. A message names its sender's `senderKeyRef` and carries `senderKeySet` (was `senderPublicKey`).
  - `@missiv/client`: the account is `{address, keySet, savedPublicKeyPublicationSignature?}` (`@etherplay/connect`'s signed-in account), `register(ownershipSignature?)` defaults to the saved signature, `otherUser.keySet` replaces `otherUser.publicKey`, `verifyKeySet` checks a key set against its wallet.

- f7e0ee5: The missiv message format (ADR-0004 decisions 2 and 3, ADR-0006 "The message"): one ciphertext per message, signed once. Not yet stored or sent by the server (that is the next release step); the per-copy format keeps working meanwhile.

  - `@missiv/common`: the `Message` type and its zod schemas (`MessageToSendSchema`, `MessageSchema`), the signing payload (`messageSigningPayload`, `signMessage`, `verifyMessage`: Ed25519 over `missiv message` with the content's SHA-256), `pairwise-v1` (`pairwiseKeyID`, `encryptPairwise`, `decryptPairwise`: HKDF-SHA256 of the X25519 shared secret, AES-256-GCM), through WebCrypto when `crypto.subtle` exists and `@noble` otherwise, pinned by test vectors; `newULID`.
  - `@missiv/client`: `composeMessage` (`pairwise-v1`), `composeIntroduction` (`clear`) and `openMessage`, which fetches the sender's key set by `senderKeyRef` through `getKeySet`. Breaking: the per-copy reader is renamed `openMessageCopy` (and `OpenedMessage` of a copy `OpenedMessageCopy`).
  - `@missiv/server`: its ULIDs come from `@missiv/common`.

- 57b5d26: Sessions (ADR-0004 decision 5, ADR-0006): `POST /api/session {domain}`, a request signed by the signing key of the caller's current key set in the domain, answers `{token, expiresAt, keyRef}`, an HMAC-SHA256 token (`SESSION_SECRET`) valid an hour. Every route but `register` and `sendMessage` now takes `Authorization: Bearer <token>` instead of a request signature (a signed request there is refused 401), and checks it without reading the database. Breaking.

  - The server needs `SESSION_SECRET`: every route that authenticates its caller is refused (403 `forbidden`) while it is unset. `SESSION_SECRET_PREVIOUS` keeps tokens of a rotated-out secret valid until they expire.
  - A replayed session request is refused (409), as a replayed registration or send.
  - `@missiv/client`'s `API` opens a session per domain and signing key on its own, renews it five minutes before it expires and opens a new one once when a token is refused (`unauthenticated`); `openSession` opens one explicitly. Calls keep their signature (`{privateKey}`).
  - CORS allows the `Authorization` header.

- eeff070: A heartbeat on every missiv socket (the live inbox channel and the rooms), so an idle socket that a proxy or a mobile network dropped silently is noticed and replaced.

  - `@missiv/common`: the heartbeat's wire (`HEARTBEAT_PING`, `HEARTBEAT_PONG`, `HEARTBEAT_INTERVAL_MS` 30 s, `HEARTBEAT_TIMEOUT_MS` 10 s, `HEARTBEAT_IDLE_INTERVALS` 3, `HEARTBEAT_CLOSE_TIMEOUT` 4002 with `HEARTBEAT_TIMEOUT_REASON` `heartbeat-timeout`).
  - `@missiv/client`: `openInboxChannel` and `openRoom` send the text frame `ping` every interval and, when no frame arrives within the timeout, close the socket `heartbeat-timeout` and reconnect with their backoff (then sync, or log in again). New options `heartbeatIntervalMs` and `heartbeatTimeoutMs`, also on `openConversationList` and `openOneConversation`.
  - `@missiv/server`: the live inbox's sockets and the rooms answer `ping` with `pong` (ahead of a sync and of a room's rate limiter), and on Node.js and Bun a socket that sent nothing for three intervals (90 s) is closed `heartbeat-timeout`. A client from before this release sends no ping, so against an upgraded Node.js or Bun server its idle socket is closed every 90 s and reconnects: upgrade `@missiv/client` together with the server.
  - cf-worker (a deployment): the Inbox and Room Durable Objects answer `ping` by WebSocket auto-response, which neither wakes the object nor bills its duration.

- 72dd105: Direct messaging on the 0.6 API and store ports (ADR-0005, ADR-0006). Breaking: 0.5's messaging routes, actions and the per-copy format are removed, and `0002_v0_6_conversations` replaces the message tables.

  - `@missiv/server`: the store ports `KeyDirectory`, `ConversationStore` and `Inbox` (`Stores`, `services.getStores`), and one SQL implementation over `remote-sql` (`createSQLStores`) for libSQL, bun:sqlite and D1: one row per message under a per-conversation seq, one inbox row per member with `lastSeq` / `lastReadSeq`. `POST /api/messages/send` stores a message authorized by the session token and its own Ed25519 signature against the sender's current key set (no request signature, no replay set), its messageID within 10 minutes of the server's clock (else `stale`, with the server's time); a retry answers the stored seq, another signature under the same messageID is `conflict`. A send is one transaction of five statements whatever the history. `/api/private/listMessages` (`after` / `before` by seq), `listConversations` (by status, from the inbox index), `accept`, `reject` (blocks the other member in the domain; their messages are acknowledged and stored hidden from you), `unblock`, `markRead {seq}`. `RemoteSQLStorage` and the `Storage` type are gone.
  - `@missiv/common`: the 0.6 actions and responses (`ActionSendMessage` with a `MessageToSend`, `ActionListMessages`, `ActionListConversations`, `ActionAccept`, `ActionReject`, `ActionMarkRead`), `Conversation` with `status`, `lastSeq`, `lastReadSeq`, `lastMessageAt`, `isUnread`, `membersOfConversationID`, `MESSAGE_ID_WINDOW_MS`, the `stale` error code, `ulidTime`, `ulidAt`. Removed: the copy signature (`signMessageCopy`, `verifyMessageCopy`, `messageCopyMessage`) and 0.5's conversation actions.
  - `@missiv/client`: the `API`'s `sendMessage` (on the session), `listMessages`, `listConversations`, `accept`, `reject`, `unblock`, `markRead`; the conversation store fetches only what is after the last seq it has and sends `pairwise-v1` messages, composing a `stale` one again under the server's time; the list counts unread from `lastReadSeq`. Removed: `encryptedCopies`, `clearCopies`, `openMessageCopy`.
  - `@missiv/bun`: declares Bun 1.3.13 or later; `createBunServer`; its tests (the store contract on bun:sqlite, the platform's boot) run under `bun test`.

- 197bb22: A switchable inbox transport: direct messages can be delivered on the live inbox socket (as before) or by polling a cheap "changed since", and a client in `auto` falls back from one to the other.

  - `@missiv/common`: the inbox version, `Conversation.version` (the version at which the row last changed), `INBOX_CHANGES_PATH`, `INBOX_TRANSPORTS`, `ActionInboxChangesSchema` and `ResponseInboxChanges` (`{version, unchanged: true}` or `{version, conversations, hasMore}`).
  - `@missiv/server`: `POST /api/inbox/changes {domain, since}` on a session token, new port method `Inbox.changes` (SQL: migration `0003_inbox_version`, a `version` column on `Inbox`), `INBOX_TRANSPORTS` (`socket,poll` by default; a transport left out answers 404; `poll` alone for several Node.js or Bun instances behind one load balancer). On Node.js and Bun an unchanged poll is answered from the process's memory, with no database read, while the socket is offered (`createInboxVersionCache`). Accept, reject and markRead that change nothing no longer write.
  - `@missiv/client`: `openInboxChannel` (and `openConversationList`, `openOneConversation`) take `transport: 'socket' | 'poll' | 'auto'` (default `auto`) and `pollIntervalMs` (default 5 s); `auto` polls after three sockets in a row failed and tries the socket again every minute. New `API.inboxChanges`.
  - cf-worker (a deployment): the Inbox Durable Object keeps the version with its rows (an existing object gets the column on its next start) and answers a poll from its own storage. Polling still costs a Worker and a Durable Object request per poll; the socket stays the cheaper transport there.

### Patch Changes

- Updated dependencies [5ea6e6c]
- Updated dependencies [3def73c]
- Updated dependencies [ab69a57]
- Updated dependencies [f7e0ee5]
- Updated dependencies [57b5d26]
- Updated dependencies [eeff070]
- Updated dependencies [72dd105]
- Updated dependencies [197bb22]
  - @missiv/common@0.6.0

## 0.4.1

### Patch Changes

- Updated dependencies [43d28cb]
  - @missiv/common@0.5.0

## 0.4.0

Published as `@missiv/client` from 0.4.0 (formerly `missiv-client`, which stops at 0.3.x and is deprecated).

### Minor Changes

- f048b28: missiv 0.4.0: the reworked protocol, server and client (S3-15; a 0.x minor, not yet 1.0, by the user's choice). What changed since 0.3, in one place: every request is signed with delegated-identity's envelope (server origin, route, timestamp, body hash) and a key acts only in the domain it is registered for; the `DEV`/`FAKE:` paths, the all-zero registration and `_initDB` are gone, the admin API needs `ADMIN_TOKEN`; the schema is numbered migrations (`migrate()`, or `wrangler d1 migrations apply`), and 0.4 starts from an empty database (a database of 0.3 or earlier is not migrated); profiles are per domain; conversation IDs are derived by the server, recipients' keys checked, lists and messages paged by cursor; rejecting blocks; a newer key replaces the older; rooms run on nodejs and bun in process and the gated room is enforced; a new direct message is pushed through push-notification-server (`PUSH_SERVER_URL`, `PUSH_TOKENS`); each copy carries its sender's signature, checked by the reading client with the sender's ownership proof; the client verifies every key, sends in clear only when asked, opens each copy on its own, and its stores share one lifecycle. Errors are `{error: {code, message}}` under their status. missiv-client now depends on missiv-common (it was a peer dependency), and the packages depend on each other with `^`, so an app installs `missiv-client@^0.4` alone. (The root has `prettier-plugin-svelte`, so `changeset version` can format missiv-client's changelog.) See each package's earlier entries for the detail.
- 02bece9: No backdoors, a key bound to its domain, and migrations.

  - The `DEV` flag is gone, and with it `FAKE:` request authentication and the all-zero registration signature. `/api/admin/db-reset` needs `Authorization: Bearer <ADMIN_TOKEN>` and refuses every request when `ADMIN_TOKEN` is unset. `?_initDB=true` is gone. An internal error's cause and stack reach the caller only with `EXPOSE_ERRORS=true`. The bun platform's default env no longer sets `DEV=true`.
  - A key acts only in the domain it is registered for: an action naming another domain is a 403.
  - The profile is per domain (`name`, `description` on the domain user); the global `Users` table, `/user/getUser` and `/user/getCompleteUser` are replaced by `/user/getDomainUser` (`{domainUser}`); `domainUsername` and `domainDescription` are gone.
  - The schema is numbered migration files (`packages/server/src/schema/migrations`), applied by `migrate(db)` (exported) at every platform's start, and on cf-worker by `wrangler d1 migrations apply` from the same files. Message fields are columns, message IDs are ULIDs (strings). 0.4 starts from an empty database: a database of 0.3 or earlier is not migrated.
  - missiv-client's `API` signs every request with a delegate key (`{privateKey}`); `clear()` became `adminReset(token)`.

- a373e78: Conversations the server keeps honest, reject as block, and key replacement.

  - A send's members are its recipients, the sender's own copy included; its `conversationID` must be `conversationIDOf(members)` (exported by missiv-common: the pair's ID for two, keccak256 of the sorted addresses otherwise), or it is a 400. An encrypted copy for a recipient must name that recipient's registered key (else 409); a clear copy names no key (`toPublicKey` is optional there, and stored as null).
  - Rejecting a conversation of two blocks its other member in the domain: nothing they send reaches you, in any conversation, until `/private/unblock`.
  - `getMessages` and the conversation lists take `limit` (at most 100) and `before`, and answer a `cursor` when there are older items; messages come newest first.
  - Registering a new key for the same wallet and domain replaces the old one (which stops authenticating; messages encrypted to it stay readable only by it); a key registered for another account or domain is a 409.

- 920cd88: Every signature is delegated-identity's request envelope. A request's `SIGNATURE` header is `signRequest`'s (`<timestamp>:<signature>:<recovery>`, over the server's origin, the method and path, the timestamp and the body's hash, EIP-191-hashed) and the server refuses one outside 60 s or for another server, route or body (`SERVER_ORIGIN` sets the origin the server expects behind a rewriting proxy). A signed `sendMessage` or `register` is refused if replayed within its window. The room login signs the same envelope around its challenge (`GET`, the room's path). Registration names the app's origin (`appOrigin`, whose host is the domain), which the ownership signature is checked against and which the domain user keeps, so a client can verify the proof itself; missiv-client's registration store takes it as `appOrigin` (the page's origin by default). missiv-server's own raw-body recovery (`utils/signature.ts`) is gone.
- 6879061: One schema source and typed errors. The request schemas are zod schemas in missiv-common, with their types inferred from them; missiv-server validates against them (an invalid body is a 400 `invalid_request`). Every error answers `{error: {code, message, details?}}` under its code's status (400, 401, 403, 404, 409, 429, 500), and missiv-client's `API` throws a `MissivAPIError` carrying both. Removed: the unused Hono client export (`createClient`, `Client`), the `/api/public/ws` echo route and `/api/public/` (so a platform without WebSockets can build the app), CORS credentials, and dead code (`utils/response.ts`, `css2ts.cjs`, the Room's `requireLogin` and `DEBUG` branch, nodejs's `migrate.ts`). `ConversationMessage` now declares the `signature` the server returns.
- 2903279: missiv-client's stores rebuilt on one lifecycle (S3-14). `activeStore` (in `utils/lifecycle.ts`) runs a store's work only while it has subscribers and only for the registration's current account: a change of account stops the run and starts another, the last unsubscription stops it, and a stopped run cannot write the store; `poll` repeats a fetch while the run lives. It replaces the copied `derivedWithStartStopNotifier` and the `running`/`fetching` flags, and fixes what they broke: the conversation list polls again (it fetched once) and counts requests (`numUnaccepted`: not accepted) apart from unread accepted conversations (they were inverted); a conversation closed while fetching stops polling; `markAsAcceptedAndRead` accepts once per newer message instead of on every poll; the room reconnects a lost socket with backoff, with a fresh challenge and a new login, and stops listening to a socket it closed. Every server error reaches the store: a store's `error` carries the server's `code`, `register` and `edit` reject with the `MissivAPIError` and set it, and a room message the room refuses (rate-limited, too long, not logged in, not authorized) is marked `failed` with the room's error instead of staying pending. Breaking: `openOneConversation` takes no `account` (the registration's account is the reader) and its state's `conversationID` is undefined while `Idle`; `ChatUser` is `{address, id}`, one per session; each store takes an optional `fetch`, and `openRoom` a `createWebSocket` and a `reconnectDelayMs`. Room messages carry no `signature` field any more (the server attributes them to the session, ADR-0002), and every room error has a `code`. The demo app's conversation panel sends an introduction in clear only on an explicit button, shows a copy it cannot open as such, and its svelte-check error is fixed; `svelte-check` now runs in missiv-client's build, so the verify fails on a type error.
- d021bbc: The client trusts no key it has not verified (S3-12). Each copy of a message now carries its own `signature`, the sender's delegate key over a `missiv message v1` EIP-191 message naming its domain, namespace, conversation, type, sender, recipient, key and content hash (`signMessageCopy`, `recoverMessageCopySigner` in missiv-common); the top-level `signature` of `sendMessage` is gone. The server stores each copy's signature and the sender's ownership proof of its key (`senderOwnershipSignature`, `senderAppOrigin`) with it, and checks neither: the reader does. missiv-client checks every key against its wallet's ownership proof (`verifyDomainUser`, `verifyOwnership`), refuses to encrypt to a key that fails, never sends in clear unless asked (`sendIntroduction`), binds the scope and both keys as the ciphertext's associated data, and opens each copy on its own (`openMessage`), into its text or an `unverified` or `undecryptable` error, so one bad copy no longer stops a thread. The registration store is `Registered` only when the server's record is this signer's key, proven by this wallet; otherwise it is `Unregistered` with `otherKey`.

### Patch Changes

- 5121400: The docs describe missiv 0.4 as built: CONTEXT.md's vocabulary (delegate key, ownership proof, domain user, request signature, copy signature, introduction, block, push) and its untrusted relay as it now holds, `docs/architecture.md` (the packages, the configuration: `ADMIN_TOKEN`, `SERVER_ORIGIN`, `PUSH_SERVER_URL`, `PUSH_TOKENS`, `EXPOSE_ERRORS`, `CHAIN_<id>`, `DB`; `createNodeServer`, `createInProcessRooms`, the migrations), ADR-0003 for the trust model and its known limits, and a README for missiv-client and each platform. The review's observations are discharged (their fixes landed), two new ones record what is still open (bun and cf-worker not run since the rework; the room rate limiter refusing a quick burst), and the backlog tasks `per-message-signature-over-ciphertext` and `frontend-send-message-error-handling` are cancelled as superseded by the S3c items that built them.
- Updated dependencies [f048b28]
- Updated dependencies [02bece9]
- Updated dependencies [a373e78]
- Updated dependencies [920cd88]
- Updated dependencies [6879061]
- Updated dependencies [2903279]
- Updated dependencies [d021bbc]
- Updated dependencies [c3821ce]
  - missiv-common@0.4.0

## 0.3.0

### Minor Changes

- release v0.1.x

### Patch Changes

- Updated dependencies
  - missiv-common@0.1.0

## 0.0.14

### Patch Changes

- new
- Updated dependencies
  - missiv-common@0.0.10
