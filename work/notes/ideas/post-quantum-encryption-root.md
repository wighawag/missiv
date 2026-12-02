---
title: Post-quantum encryption needs a non-elliptic-curve key root first, then hybrid X25519 + ML-KEM per conversation
slug: post-quantum-encryption-root
date: 2026-12-02
---

# Raised while comparing missiv with mistcash/pq, the human asked for this note (2026-12-02)

ADR-0004 defers post-quantum and plans a hybrid X25519 + ML-KEM-768 key exchange. Reading it again against mistcash/pq (https://github.com/mistcash/pq, a testnet prototype of post-quantum messaging on a public chain, whose `SECURITY.md` lists what is and is not post-quantum), the blocker is not the algorithm or its cost but where the keys come from.

## Why adding ML-KEM today would not help

- `delegated-identity` derives the X25519 key (and would derive an ML-KEM key) from the origin private key with HKDF (ADR-0004 §1).
- The origin key is `keccak(sign(originKeyMessage(origin)))` over the wallet's secp256k1 key (`work/notes/findings/shared-identity-across-services.md`), and its public key is exposed: it signs requests, push registrations and on-chain delegations. The wallet's public key is exposed too once it has signed or sent a transaction.
- A quantum attacker recovers the origin private key from its public key, re-runs the derivation and gets the ML-KEM private key. Every stored ciphertext is then readable: "harvest now, decrypt later" is not prevented.
- mistcash/pq avoids this for encryption by deriving its keys from a passkey's PRF secret, which no public key reveals. Its own weak link is still the wallet, which authorizes replacing a user's key.

## The decision this needs (the human's)

An encryption root that no elliptic-curve public key reveals. Options:

- **Passkey PRF** (as mistcash): one root per user, syncs with the passkey provider, but passkeys are bound to a domain (RP ID) and losing the passkey loses the history. The provider's sync is not documented as post-quantum.
- **Random device keys**: each device generates its own key, published under the wallet's authorization; multi-device needs per-device envelopes or MLS, which is where the sender-key future already goes.
- Either breaks ADR-0003's "every device of a wallet derives the same key", so it is an ADR of its own.

## The shape once the root exists

- Hybrid X25519 + ML-KEM-768 (as TLS's X25519MLKEM768, Signal's PQXDH, Apple's PQ3), per conversation or per sender-key / MLS epoch, never per message.
- Costs (spec sizes, not measured on missiv): about 1.2 KB more in the publication (ML-KEM-768 public key, 1184 B), about 1.1 KB once per conversation or epoch (ciphertext, 1088 B), nothing per message when the content key is derived from the conversation secret.
- ML-KEM is interactive where static X25519 is not (someone has to send the ciphertext once), so it fits a new `scheme` (`sender-key-v1` / `mls-v1` or a hybrid pairwise one) and the key-envelope table, not `pairwise-v1`.
- No native browser WebCrypto ML-KEM yet as far as known (Node has it experimentally; not verified 2026-12-02), so it runs in JS (for example `@noble/post-quantum`), acceptable at once per conversation.

## Signatures stay Ed25519

A forged signature needs a quantum computer at the time it is forged (there is no "harvest now" for authentication), Ethereum's secp256k1 accounts, which authorize everything here, must migrate first anyway, and ML-DSA-44 costs a 2420 B signature (Ed25519: 64 B) on every message plus a 1312 B public key.

## Triggers to pick this up

1. A decision on a non-elliptic-curve root (above).
2. Building sender keys or MLS, where per-epoch hybrid keys fit naturally.
3. Browsers shipping ML-KEM in WebCrypto.
