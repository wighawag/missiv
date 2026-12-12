---
title: Member handles in missiv (common, server on SQL and Cloudflare, client)
slug: member-handles
spec: member-handles
blockedBy: []
covers: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18]
---

## What to build

A member of a conversation is an account and an app-chosen handle (ADR-0008): the 1:1 conversationID names the two members (`<greater>,<lesser>`), the signed header carries `senderHandle`, inbox rows, statuses, read points and blocks are keyed by member (a block names a member or a whole account), two handles of one account may talk, pushes name the handles, and the client checks a sender handle against the app's resolver and merges a handle's threads across transfers. Driven in place by the missiv/member-handles session (human-relayed go-ahead, 2026-12-11), as one task: the format change crosses every package at once.

## Acceptance criteria

- [x] `@missiv/common`: `Member` and its written form, `conversationIDOf` of two members and `membersOfConversationID` (refusing the same member twice and any other form), `senderHandle` in the message and its signing payload (new test vectors), `block` / `unblock` with handles, handle filters, push handles
- [x] Server, SQL: migration `0006_member_handles`, rows and blocks by member, the send still one transaction of six key lookups (asserted with the query plans), same-account conversations accepted and unpushed, member and account blocks, the reply lifting only a member block, sync healing per row
- [x] Cloudflare: storage generation 2, the Inbox object's rows, receipts and blocks by member, block versions per Inbox, same-account receipts applied in place; the store contract and the Durable Object tests pass on the Workers runtime
- [x] Client: handles on `composeMessage` / `composeIntroduction` / `openMessage` (`senderHandleStatus` from the app's `HandleResolver`), `openOneConversation` and `openConversationList` by handle, `handleTimeline`, the sync split at `MAX_SYNC_CONVERSATIONS`
- [x] The store contract on libSQL, bun:sqlite and Durable Objects; `test/client-server` end to end (`member-handles.test.ts`); the verify gate green with bun
- [x] ADR-0008; ADR-0006 marked amended; `CONTEXT.md`, `docs/architecture.md`; a changeset
