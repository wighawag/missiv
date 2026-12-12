---
'@missiv/common': minor
'@missiv/server': minor
'@missiv/client': minor
'missiv': minor
'@missiv/bun': minor
---

Member handles (ADR-0008), a breaking change of the 0.6 direct-messaging wire: a member of a conversation is an account and an app-chosen handle (`[0-9A-Za-z_-]{0,64}`, '' for none), so an app whose accounts hold several identities (conquest's empires) gets one thread per pair of identities. The 1:1 conversationID is the two members, the greater first, joined by `,` (`0x…[.handle],0x…[.handle]`); a message carries `senderHandle`, which its signature (and `pairwise-v1`'s key derivation) covers. Inbox rows, statuses, read points and blocks are keyed by member: `listConversations` filters by `handle`, `accept` / `reject` / `markRead` name the acting handle, `block` (new) blocks a member or, with no handle, a whole account, and `unblock` without a handle lifts every block of an account. Two handles of one account may message each other (accepted, unread, never pushed). Pushes name both handles. missiv never proves a handle: `@missiv/client`'s `openMessage` checks a sender handle against the app's `HandleResolver` (`senderHandleStatus`), and `handleTimeline` merges a counterpart's threads with a handle that changed accounts. The client splits a sync of more than 1000 conversations into several frames. Storage: migration `0006_member_handles` makes the direct-messaging tables again (their rows are dropped; the key directory is kept), and the Cloudflare Durable Objects start a new storage generation.
