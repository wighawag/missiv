---
title: Member handles, so an app whose accounts hold several identities gets one thread per pair of identities
type: idea
status: incubating
created: 2026-12-11
---

# Raised by conquest's messaging spike; the human asked for this note (2026-12-11)

conquest (the game, being bootstrapped on the jolly-roger template tree) sends its infinite world's diplomacy over missiv. Its players are EMPIRES, not accounts: an empire id is `(owner << 96) + subID`, and one account may hold several empires (conquest plan D11, `maxEmpiresPerAccount` unbounded in the infinite world). missiv's conversations are between ACCOUNTS, so two empires of one account share every thread that account has.

The conquest adapter works around it today (conquest-bootstrap-spikes `main` 3a87958, `spikes/3-messages/src/missiv-broker.ts`, FINDINGS "Spike 3c"): the empires ride inside the encrypted content (`{fromEmpire, to, cycle, text}`), the reader checks the claimed empire against the account missiv verified as the sender (the game knows on chain which account owns or controls an empire), and keeps only what is addressed to the empire it reads for. That routes correctly, but missiv itself sees one thread per pair of accounts: its inbox, unread counts, requests, accept and block, read receipts and pushes all mix the empires of an account. The conquest plan records it as an open question (conquest-bootstrap-spikes `docs/plans/conquest-bootstrap.md`, OQ3).

## The idea: a HANDLE per member

An opaque, app-chosen label inside an account (conquest: the empire id), naming WHICH of the account's identities a member of a conversation is. missiv proves the account, as now; it does not prove the handle. The app checks that the account may speak for the handle (conquest: on chain). So the trust model of ADR-0003 is unchanged: the server still relays, the client still verifies the account, and the handle is the app's claim, checked by the app.

What it would touch:

- **The conversationID stays self-describing.** It is not a hash for 1:1: `getConversationID` is the two lowercase addresses concatenated, and the server reads the members back from it without a lookup (`membersOfConversationID`, `packages/common/src/index.ts:448`; `otherMemberOf`, `packages/server/src/api/conversation.ts:10`). With handles it would become a form that still names its members, for example the two `address:handle` pairs in a fixed order, so every send stays lookup-free. A conversation without handles keeps today's form.
- **The handle is signed.** It joins the message header (`messageHeaderLines`: the signing payload, and `pairwise-v1`'s HKDF info and AES-GCM associated data), so a message cannot be moved to another handle's thread. That is a new scheme version (say `pairwise-v2`), not only a new field.
- **Listing by handle.** `listConversations` (and the live inbox) filterable by the reader's handle, so the app shows one empire's inbox; per-handle unread counts follow from the per-conversation rows that already exist.
- **Blocking per account as well as per handle.** A spammer opens new identities for free (a new empire is a transaction), so blocking must still be possible at the account level; per-handle blocking is the finer option.
- **Pushes** keep naming the account (the device is the account's); the payload can carry the handle so the app opens the right thread.

## Out of scope on purpose (first draft; see the human's answers above, which overrule the first item)

- **Two handles of ONE account talking to each other.** `membersOfConversationID` refuses an account with itself, and inbox rows, per-member status, `lastReadSeq` and read receipts, blocking and the push's not-the-sender rule are all keyed by (domain, account). Allowing it would key all of them by (account, handle), for a conversation with nothing to keep secret (it is the same person). conquest refuses it client-side and would keep doing so.
- **Group messages.** A faction is a group of empires; today the adapter sends one DM per member account because missiv has no encrypted groups (`sender-key-v1`, `mls-v1` reserved). When groups land, their members would naturally be (account, handle) pairs too, so the two designs should agree on the member form.

## The human's answers (2026-12-11, after the first draft)

- **missiv has zero users: no backward compatibility and no versioning are needed.** The conversationID form and the message header can simply change; no `pairwise-v2`, no migration of old conversations.
- **Two empires of the same account messaging each other should work.** "Out of scope on purpose" above is overruled: the cost (per-member structures keyed by (account, handle) instead of (domain, account)) is to be weighed in the design, not avoided by refusing the case.
- **An empire can move to another account** (D11: `Empire{owner, controller, avatarID}`; ownership or control can change hands). That is acceptable, but a user looking at a past conversation must be made aware of such a change. This is the hardest design question here, because the handle (the empire) is stable while the account behind it changes:
  - If a thread is keyed by `(account, handle)` pairs, a transfer starts a NEW thread; the old one stays the old account's, and its messages were encrypted to the old account's key set, so the new holder cannot read them anyway. The "be aware" is then the app showing that the empire's previous thread was with another account.
  - If a thread is keyed by handles alone (the identity the user thinks in), missiv must learn who currently stands behind a handle to route, encrypt and authorize, which means an app-provided resolver (like ADR-0007's identity chain, here the game's contract), and each message records the account that sent or received it so the history can show "from this point, empire X is held by another account". Old messages stay readable only by the account they were encrypted to.
  - Either way, what a new holder may see of the old history, and what the other side is told, is a product decision to take with the human.

## Alternatives considered

- **A namespace per pair of identities.** No missiv change, but the conversation list is per namespace, so an app would have to list across an unbounded set of namespaces.
- **Keep routing in the content** (what conquest does now). No missiv change; missiv's own inbox, requests, blocking and receipts stay per account pair. Acceptable if conquest's diplomacy view reads through its adapter and never shows missiv's raw inbox; the question is open on conquest's side (does the infinite world have its own in-game diplomacy view, or only a link to the DM panel).

## Open questions

- Whether any other app on missiv has the same need (a game where one wallet holds several characters, a marketplace where one account runs several shops). If conquest is the only one, routing in the content may be enough.
- The handle's form and limits (length, charset), and whether a domain declares that it uses handles.
- Migration: existing conversations keep the handle-less form; a thread with handles is a different conversation.
