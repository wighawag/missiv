---
title: Member handles, one thread per pair of an app's identities
slug: member-handles
---

> Launch snapshot, records intent at creation, NOT maintained. Current truth: `docs/adr/` (decisions, here ADR-0008) + the code; remaining work: `work/tasks/ready/` tasks.

## Problem Statement

An app whose accounts hold several identities cannot use missiv's inbox as its inbox. conquest's players are empires (`(owner << 96) + subID`, plan D11 in conquest-bootstrap-spikes), one account may hold any number in the infinite world, and an empire's owner or controller can change. missiv's conversations are between accounts, so:

- an account's empires share one thread with each other account, one inbox row, one request, one block, one read receipt and one push per pair of accounts;
- two empires of the same account cannot message each other (`membersOfConversationID` refuses an account with itself);
- conquest's adapter (`spikes/3-messages/src/missiv-broker.ts`, FINDINGS "Spike 3c") puts the empires inside the encrypted content, so each empire's reader lists, downloads and decrypts every message of its account and keeps its own;
- when an empire moves to another account, nothing tells a counterpart reading the old conversation that the empire is now someone else.

## Solution

A member of a conversation becomes an account plus an app-chosen **handle** (conquest: the empire id), as decided in ADR-0008. A 1:1 conversation is between two members, its conversationID still names both, so the server stays lookup-free. Every per-member structure (inbox rows, status, read points, blocks) is keyed by the member; the inbox, settings, live channel and send budget stay per account. Two handles of one account can talk. missiv never proves a handle: the app gives missiv's client a resolver of who holds a handle, and the client marks false claims and shows transfers. A transfer starts a new thread, which the client merges with the old one in the counterpart's view, with a marker.

## User Stories

1. As a player holding several empires, I want one thread per pair of empires, so that each empire's diplomacy is separate.
2. As a player, I want to open the inbox of one of my empires, so that I see only its conversations, requests and unread counts.
3. As a player, I want an inbox across all my empires too, so that I see everything that is new.
4. As a player, I want my two empires to be able to message each other, so that a game which treats them as separate actors works.
5. As a player, I want a message from my own other empire to arrive accepted and unread, without a push, so that it is neither a request nor a notification to my own device.
6. As a player, I want to reject a thread with one empire and stop hearing from that empire in any of my empires, so that one rejection is enough.
7. As a player, I want to block a whole account, so that a spammer creating new empires (a transaction each) does not reach me again.
8. As a player, I want my reply to an empire I had blocked to lift that block, as replies do today, but never an account block, which only an explicit unblock lifts.
9. As a player, I want read receipts per thread between two empires, under my account's existing read-receipt setting.
10. As a player, I want a push to open the thread of the right empire, so that tapping it lands where the message is.
11. As a player reading a conversation with empire X, I want to see the moment X passed to another account, so that I know who I was talking to before and after.
12. As a player, I want a message claiming to be from empire X, sent by an account that does not hold X (or no longer held it when the server stored it), to be marked, so that I am not fooled.
13. As a player whose empire was transferred away, I want my old threads kept, read-only for that empire, with a note that I no longer hold it.
14. As the new holder of an empire, I start with no history of its conversations (encrypted to the previous holder), and the app says so.
15. As an app without identities inside accounts, I want to keep using missiv with empty handles and nothing else to change.
16. As an app developer, I want to give missiv's client a resolver of who holds a handle, so that verification and transfer markers use my chain's truth, never the missiv server's.
17. As a client with very many threads open, I want a sync of more than 1000 conversations split into several frames, so that my socket is never closed for it.
18. As an operator, I want no chain read added to the send path and no new configuration, so that handles cost what ADR-0008's consequences say and nothing more.

### Autonomy notes

The design is settled with the human (ADR-0008); no open question blocks tasking. Not flagged `humanOnly`: the tasks are ordinary code and test work. The cross-repo follow-ups (push-notification-server's payload, conquest's adapter, jolly-roger's DM panel) are outside this repo and are listed in Further Notes, not tasked here.

## Implementation Decisions

- **Member and ID (`@missiv/common`).** A `Member` type `{account, handle}` with its string form (`0x<40 hex>` or `0x<40 hex>.<handle>`, the handle `[0-9A-Za-z_-]{0,64}`); `conversationIDOf` of two members (`<greater>,<lesser>`, refusing two identical members) and `membersOfConversationID` parsing it back; the keccak form for more than two members removed (groups are refused until their own spec, and their IDs will be chosen, ADR-0008 decision 9). The `ConversationIDSchema` length follows (215 at most).
- **Message.** `senderHandle` beside `sender`; the payload line `senderHandle: <handle>` after `sender:`; `pairwise-v1` unchanged otherwise (same name, no version), its info being those lines; between two handles of one account the keyID is the account's keyRef twice. New test vectors for both.
- **Send (`@missiv/server`).** The members parsed from the ID; (`sender`, `senderHandle`) must be one; the other is the recipient. The block check: the recipient account blocks the sender's account, or the sender member. Same-account conversation: the recipient row starts accepted, `pushTo` excludes it. A message the sender sends lifts its own member block of the recipient member (set before this message), never an account block.
- **Actions.** `accept`, `reject`, `markRead` gain the acting member's handle (default empty). `reject` blocks the other member. A block action for a member or a whole account (`handle` absent = the account) and `unblock` of exactly the named entry; blocking one's own account refused. `listConversations` gains an optional `handle`; its cursor names the row's handle too, since an all-handles list may hold both rows of one conversation. `Conversation` (rows, frames, polled changes) carries its `handle`.
- **SQL stores.** The `Inbox` key gains `handle`; the list index gains a handle-first twin (both kept: per handle and across handles); `Blocks` gains `blockedHandle` with a sentinel (for example `*`, outside the handle charset) for an account block, since SQLite keys treat NULLs as distinct; `hiddenFrom` stays the recipient account (an account never blocks itself). The migrations may be rewritten rather than appended: missiv has no deployment to migrate (ADR-0008).
- **Cloudflare.** The Inbox object stays per (domain, account), rows keyed by (handle, namespace, conversationID); a same-account conversation sends both rows' updates to that one object. The Conversation object's copy of block states covers both members' account and member blocks; an account block propagates to every Conversation object the blocker shares with any handle of that account (found from its rows' conversationIDs, which name the members), a member block to those with that member. Object names are the JSON of their key, as now.
- **Live channel and polling.** The sync key is unchanged (`namespace:conversationID`, the ID now carrying `,` and `.` but no `:`); a sync answers every row of the account in that conversation (two for a same-account one). The client's `sync()` splits more than `MAX_SYNC_CONVERSATIONS` into several frames, each with its `ready`.
- **Push.** The notifier's payload gains `senderHandle` and `recipientHandle`.
- **Client (`@missiv/client`).** `composeMessage` takes the sender's and the recipient's handles; the stores key rows by (conversation, handle) and take a handle filter. An optional app-provided handle resolver (shape to settle in the task: who holds a handle now, and the holdings with their start and end times when known) used by `openMessage` to mark a message whose sender account did not hold its `senderHandle` at its `serverTimestamp` (or does not now, when no history is given), and by a view that merges a counterpart handle's threads across accounts in time order with transfer markers, read-only for a former holder's thread. Without a resolver, handles are shown unchecked.
- **Docs.** CONTEXT.md gains **member** and **handle** and its conversation, block, inbox, read receipt and push entries are updated; architecture.md's Sending, Read receipts and Cloudflare sections follow; ADR-0006 is marked amended by ADR-0008.

## Testing Decisions

- The store contract suite (`packages/server/test/store-contract.ts`), on libSQL, bun:sqlite and Cloudflare's Durable Objects alike: rows per member, the handle filter and the all-handles list with its cursor, a same-account conversation (two rows, one account, accepted, unread), member and account blocks (hidden, the reply lifting only the member block, propagation on Cloudflare), and the send's statement count still asserted (with the block check's extra key in the same statement).
- `message.test.ts`'s pinned vectors regenerated for the new payload line and the new ID form; the parser's refusals (identical members, a bad handle, a `:` in the ID).
- `test/client-server`: two accounts with two empires each, through `@missiv/client`: per-empire inboxes, a same-account thread, a rejection and an account block, a push payload naming handles (with a fake notifier), a resolver marking a false claim and a post-transfer message, and the merged view across a transfer.
- The client's `sync()` chunking at the frame cap (unit test of the channel).
- The load harness's 0.6 adapter keeps running (handles empty), so the numbers can be compared with `work/notes/findings/load-0-6-sql-stores.md` and `load-cloudflare-durable-objects.md`.

## Out of Scope

- Encrypted groups (`sender-key-v1`, `mls-v1`) and faction chat: their own spec, under ADR-0008 decision 9 (the same member; a chosen group ID with a stored member list; a transfer is a remove and an add). No schema is prepared for them here.
- Any server-side knowledge of who holds a handle (rejected in ADR-0008).
- Per-handle blocking on the blocker's side, per-handle settings, per-handle send budgets.
- The cross-repo changes listed below.

## Further Notes

- Downstream, after this lands: push-notification-server accepts (or passes through) the two handle fields; conquest's adapter (`missiv-broker.ts`) uses handles instead of routing in the content and stops refusing same-account messages, its resolver the empire's owner or controller on chain with the transfer events, and writes empire ids as 64 hex characters; jolly-roger's `with/messaging` shows members with their handles and takes the app's resolver.
- Source of the design: the human's session of 2026-12-11 with missiv/member-handles, from the idea note `work/notes/ideas/member-handles-for-per-identity-threads.md` (dischargeable once this spec and ADR-0008 are accepted).
