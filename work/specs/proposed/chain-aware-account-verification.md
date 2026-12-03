---
title: Chain-aware account verification (ownership proofs of contract accounts, on one identity chain per domain)
slug: chain-aware-account-verification
needsAnswers: true
---

> Launch snapshot, records intent at creation, NOT maintained. Current truth: `docs/adr/` (decisions) + the code; remaining work: `work/tasks/` tasks. Source plan: etherplay-connect `plans/chain-aware-account-verification.md` (main, d50bf7a), with `plans/post-quantum-readiness.md` and `plans/erc1271-and-safe-sign-in.md`.

<!-- open-questions -->

## Open questions

1. **delegated-identity's final API** (being built by session `pq/delegated-identity`): the exact `verifyAccount` result type, whether a refusal says the account had code (asked; missiv can wrap `getCode` otherwise), the shape of `jsonRpcChainReader`, `createVerificationCache` and the `IDENTITY_CHAINS` parser it ships, and the release version. Not a human question: answered by that release.

<!-- /open-questions -->

## Problem Statement

missiv accepts "key set K speaks for account A" only when the wallet's ownership proof `ecrecover`s to A (delegated-identity's `recoverAccount`): on the server at `register`, in the client before it encrypts to a key set and whenever it opens a message. That works only while the account's authority is one secp256k1 key. A Safe, a 4337 or 7702 account, a frame-transaction account, and every post-quantum account is an address with code, whose signature can only be checked on a chain with ERC-1271 `isValidSignature`. Such accounts cannot use missiv at all today.

## Solution

Every ownership-proof check in missiv calls delegated-identity's `verifyAccount(proof, {chain, policy})`, where `chain` is a `ChainReader` (`getCode`, `call`) over the **identity chain** of the proof's domain: one chain per app domain, chosen by whoever deploys the server or the app, never by the client or the proof. Without a configured chain nothing changes: `verifyAccount` without `chain` is today's `ecrecover`, so existing deployments keep EOA-only behaviour exactly. With a chain, an address without code is still checked by `ecrecover`, an address with code decides alone through ERC-1271 (ERC-6492 for one not yet deployed), and an RPC failure is a distinct `unavailable`, answered 503, never "forbidden".

## User Stories

1. As a Safe (or any contract-account) owner, I want to register my key set with missiv in a domain whose identity chain is configured, so that I can message from my Safe.
2. As a missiv user, I want a contract account's key set checked against the domain's identity chain before my client encrypts to it, so that my messages reach only keys the account authorized.
3. As a reader, I want messages from a contract account verified against its current on-chain authority, so that a key the account has removed cannot keep speaking for it.
4. As a reader, I want old messages from a contract account that has since rotated keys shown as "authorized by this account at block B, revoked since", proven on chain, not lumped with forgeries.
5. As an operator, I want to configure one identity chain per domain on the server (a chain ID per domain, the RPC as for contract-gated rooms), so that no client can choose the chain a proof is checked on.
6. As an operator of an existing deployment, I want nothing to change when I configure nothing, so that upgrading missiv is safe.
7. As a user, I want an RPC outage to answer "try again" (503 `unavailable`), never "forbidden", so that I am not told my account is not mine because a node is down.
8. As an app developer, I want to hand missiv's client the app's identity chain (a `ChainReader`, or an RPC URL), so that the client checks proofs on the chain the app trusts, not one the server names.
9. As an operator, I want the cache durations named as the revocation latency they are, and configurable, so that I can trade RPC load against how fast a removed owner loses access.
10. As a post-quantum account owner, I want the `eth_call` that checks my signature to carry a gas limit large enough for a post-quantum verifier, so that my proof is not refused for running out of gas.

### Autonomy notes

- `humanOnly`: omitted. Agent-taskable once the open questions are answered.
- `needsAnswers: true`: question 1 is the human's (asked); question 2 is answered by the delegated-identity release.

## Implementation Decisions

### Configuration (server)

Aligned with the conventions pq/orchestrator set for missiv, push-notification-server and the trigger service (2026-12-03), so the three behave the same:

- `IDENTITY_CHAINS`: a list of `<domain>=<chainId>@<rpcUrl>`, at most one per domain, no global default (the shared format, parsed by delegated-identity). missiv's adaptation: `<domain>=<chainId>` without `@<rpcUrl>` takes the RPC from the existing `CHAIN_<chainId>` variable that contract-gated rooms already read, so one chain is configured once. The chainId is mandatory and pinned: checked once with `eth_chainId`; a mismatch, or a listed domain with no RPC, makes every contract-account check of that domain `unavailable` (503) and is logged loudly, never a silent fall back to EOA-only. A domain not listed has no identity chain: today's behaviour (EOA only; a contract account is `not-authorized`).
- `IDENTITY_CALL_GAS`: the gas limit passed on every `eth_call`, default 30,000,000 (post-quantum verifiers such as ETHFALCON / ETHDILITHIUM cost millions; RPC providers cap `eth_call` gas, so the operator's RPC must allow it).
- TTLs, each configurable by env and documented as security parameters: `getCode` 5 min; a positive verification per (chain, address, keyRef) 10 min, **the off-chain revocation latency for contract accounts**; a negative 5 s; `unavailable` never cached. A bounded in-memory cache per process / isolate (delegated-identity's `createVerificationCache`).
- `IDENTITY_POLICY`: global, `ecdsa-accepted` by default (`ecdsa-rejected` once the protocol deactivates ECDSA).

### ChainReader

delegated-identity's `jsonRpcChainReader` (plain JSON-RPC fetch, the explicit gas), never one written in missiv; missiv only wires its env to it, as it does for the cache and the `IDENTITY_CHAINS` parsing. An RPC failure yields `unavailable` (to confirm against the release).

### Server

- **`register`**: `verifyAccount` with the domain's chain replaces `recoverAccount` and the comparison. `malformed` stays `invalid_request`, `not-authorized` stays `forbidden`, `unavailable` is a new error code `unavailable` (503) added to `ERROR_STATUS`.
- **Re-checking a stored proof** (decision made here, to be recorded in the ADR): today the server checks a proof only at `register`; the key set then stays current until replaced. For a contract account that means a removed owner's key set keeps speaking for the account forever. So, **only for a domain with an identity chain**, opening a session (`POST /api/session`) and a room login re-check the current key set's stored proof with `verifyAccount`, through the positive cache. Server revocation latency for a contract account is then the proof TTL plus the session lifetime (an hour); a send is not re-checked (it is authorized by the session token, ADR-0006). With no chain configured nothing is re-checked (an EOA proof is timeless), so the request path is unchanged.
- Caches are per process / per isolate (Cloudflare: module memory, like the directory cache), keyed by chain ID so a configuration change does not reuse another chain's verdicts.
- Schemas, columns and wire formats keep the ownership signature opaque bytes of any length (`String0x`, `TEXT`): a Safe's or a post-quantum signature is longer than 65 bytes. A test registers one.

### Client

- The app passes its identity chain once: `createMissivRegistration({..., identity?: {chain?: ChainReader; policy?}})` (plus a helper making a `ChainReader` from an RPC URL); the stores that take the registration store read it from there. The low-level functions (`verifyOwnership`, `verifyKeySet`, `verifyDomainUser`, `openMessage`) take the same optional options. Never a chain the server names.
- `verifyOwnership`'s permanent cache stays for proofs checked without a chain and for EOA verdicts (timeless). Verdicts that came from a contract account expire as on the server (positive: the proof TTL; negative: seconds); `unavailable` is never cached and is thrown, as a failing `getKeySet` is today: not a verdict on the message, retried later.
- `verifyDomainUser` on a contract account whose proof is refused is `unverifiedKey` as today: the client never encrypts to it.

### The reader ("valid now, not valid when signed")

1271 answers against the account's current state, so after a contract account changes owners or keys its old proofs stop verifying and its old messages would show `unverified`.

Decided by the human (inbox items `h_H4i3t-Fq`, `h_uyqIXOKS`, 2026-12-03): **block-B proof, fallback shows the content with a weaker marker.**

- **The server records B.** Each time the server verifies a contract account's proof with a chain (at `register`, and at each re-check when a session opens or a room login), it records the block number it verified at, on the key set (`verifiedAtBlock`, latest such block; null for an EOA or a domain with no chain), and serves it with the key set (`getDomainUser`, `getKeySet`). A schema change on every store (SQL `KeySets`, D1), additive and nullable.
- **The reader proves "authorized then".** When the sender's account has code, the account refuses the proof now, and the message's own signature verifies under that key set, `openMessage` re-runs the same ERC-1271 check at block B. Valid at B: a distinct verdict, the content shown, marked "authorized by this account at block B, revoked since" (B's timestamp shown as a date). This is proven by the chain: the server choosing B cannot fake it. It needs an archive-capable RPC for anything older than the provider's state window.
- **Fallback** (no B, no archive access, `unavailable` at B, or refused at B): the content shown with a weaker marker, "sent by a key this account no longer authorizes", which for contract accounts trusts the server's check at registration (a narrow exception to ADR-0003, recorded in the new ADR). Never presented as verified.
- **Limit, stated in the ADR and the UI copy:** this proves the KEY was authorized at B, not that the MESSAGE was written before the revocation: a message's time is chosen by its signer, so "sent before revocation" still trusts the server's ordering.
- Needs delegated-identity's `ChainReader` / `verifyAccount` to take a block number, and ideally to report the block a contract verification ran at (asked of `pq/delegated-identity`); otherwise missiv reads `eth_blockNumber` before verifying (B then being a lower bound of the block checked).

### Docs

- A new ADR (`0007`): the identity chain per domain, the order of checks, `unavailable`, the caches as revocation latency, the server's re-check at session opening, `verifiedAtBlock` and the reader's verdicts (proven at B, fallback marker, and the backdating limit).
- ADR-0004 section 1, a dated amendment (2026-12-03): the key set is derived from the origin ENTROPY (`@etherplay/connect-core`'s `deriveOriginKeys`, etherplay-connect PR #48), beside the origin signer, not from the origin signer's private key. Done with this spec.
- `CONTEXT.md`: **identity chain**, the key-set derivation wording, `unavailable`; `docs/architecture.md` where the register and session paths are described; the server README's env list.

## Testing Decisions

- A local chain in tests (anvil or an in-process EVM, whichever delegated-identity's own tests use) with a Safe 1-of-1 deployed, or a minimal ERC-1271 contract whose answer the test can flip; plus a `ChainReader` stub that throws, for `unavailable`.
- Server, through the existing in-process client-server tests: with no `IDENTITY_CHAINS`, every existing test passes untouched (the "nothing changes" story); with a chain: an EOA registers as before; a contract account registers with a valid 1271 proof; a refused proof is 403; an RPC failure is 503 `unavailable`; after the contract stops accepting the proof (owner removed), opening a session is refused once the cache has expired; a proof of 1 KB+ registers.
- Client: `verifyDomainUser` and `openMessage` with a chain: contract account accepted, refused, `unavailable` thrown and not cached, and the reader verdicts: authorized at B and revoked since (a contract whose answer the test flips after B), the fallback marker without B or with B refused, an EOA never affected.
- Cache expiry tested with an injected clock, not sleeps.

## Out of Scope

- A per-domain policy (the policy is global, `IDENTITY_POLICY`).
- Publishing the identity chain from the app (well-known file) instead of configuring it per service: the plan's open question; config is what missiv does for everything else.
- push-notification-server, the trigger service and jolly-roger's configuration: their own sessions.

## Further Notes

- Depends on the delegated-identity minor release with `verifyAccount` (`pq/delegated-identity`).
- Invariants the plan asks review to protect: the publication message names no chain; a proof is checked against a claimed address (`register` carries `action.address`), never only recovered; ownership signatures stay opaque bytes of any length.
