---
title: Chain-aware account verification in missiv (server and client)
slug: chain-aware-account-verification
spec: chain-aware-account-verification
blockedBy: []
covers: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]
---

## What to build

Prerequisite in another repo (not expressible in `blockedBy`): delegated-identity 0.3.0 (`verifyAccount`, `jsonRpcChainReader`, `createVerificationCache`, `parseIdentityChains`, `atBlock`).

Every ownership-proof check of missiv on delegated-identity's `verifyAccount`, with the app origin's identity chain: the server's `register`, a session's opening and a room login (contract accounts checked again), the client's `verifyDomainUser` / `verifyKeySet` / `openMessage`. Configuration per the shared conventions (`IDENTITY_CHAINS`, `IDENTITY_POLICY`, `IDENTITY_CALL_GAS`, the three TTLs), `unavailable` as 503, `verifiedAtBlock` recorded by the server, and the reader's "authorized at block B, revoked since" verdict the human chose. Decisions: ADR-0007.

## Acceptance criteria

- [x] With no identity chain configured, every existing test passes untouched and a contract account is refused as before
- [x] With a chain: a wallet registers by `ecrecover`, a contract account whose code accepts the proof registers (its `verifiedAtBlock` recorded), one whose code refuses it is 403, an unreadable or misconfigured chain (down, wrong chain id, `CHAIN_<chainId>` unset) is 503 `unavailable`
- [x] A session's opening and a room login refuse a contract account that no longer accepts its key set, and record a later block for one that does
- [x] An ownership signature of 1,500+ bytes registers (opaque bytes up to 49,152)
- [x] The client verifies a contract account only with the app's chain, throws `IdentityChainUnavailableError` when the chain cannot be read, and opens a message from a rotated contract account with `senderKeyRevoked: {authorizedAtBlock}` (archive) or `{}` (pruned node)
- [x] The store contract suite covers `recordVerification` / `verifiedAtBlock` on every implementation (libSQL, D1 on the Workers runtime)
- [x] ADR-0007; ADR-0003 and ADR-0004 amended; `CONTEXT.md`, `docs/architecture.md`, READMEs; a changeset

## Decisions

Recorded in ADR-0007 with their alternatives, plus JSDoc at the code:

1. The server checks a contract account's stored proof again at a session's opening and a room login, only where a chain is configured (revocation latency: the proof TTL plus a session's hour); a send is not checked again.
2. The check at a session's opening runs before the replay set records the request, so a retry after a 503 is not refused as a replay.
3. `verifiedAtBlock` is the latest block the code accepted the key set at (raised by each check, replaced on re-registration with a new proof), not the first: the reader's archive read is then as recent as possible.
4. The client keeps `ecrecover` verdicts for the page's life, as before, but never caches a verdict that came from the chain beyond delegated-identity's cache, nor an opened message when a chain is given (a revocation must show).
5. The client shows no date for block B: a `ChainReader` reads no block header; the UI has the block number.
6. `OwnershipSignatureSchema` replaces the generic hex schema (capped at 1,024 characters) for ownership signatures, up to delegated-identity's `MAX_INIT_CODE_SIZE`.
7. Tests run delegated-identity's real JSON-RPC reader against a scripted chain on a loopback port (`test/client-server/test/fake-chain.ts`, contract accounts as 1-of-1 Safes with a rotatable owner); the ERC-1271 helper itself is tested against a real EVM with real Safes in delegated-identity.
