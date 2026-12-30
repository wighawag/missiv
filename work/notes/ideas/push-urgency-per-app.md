---
title: Each app chooses which direct messages wake a sleeping phone, and each player may refuse
slug: push-urgency-per-app
date: 2026-12-30
---

# Asked for by the human ("let each game choose later", 2026-12-30), when today's rule went live. Not to be built yet

## Today (`@missiv/server` 0.11.2)

The push of a direct message has urgency `high`, which wakes an Android phone in deep sleep, when the recipient accepted the conversation or wrote in it. A stranger's messages until then are `normal` and wait until the phone wakes. The rule is the same for every app and has no setting: `isAccepted` in `packages/server/src/delivery.ts`, `urgency` in `packages/server/src/push.ts`.

Urgency is only about waking the device. Sound, vibration and "do not disturb" are the phone's.

## Why an app may want another

- A slow game (a turn a day) may not want small talk to wake anyone at night.
- A closed app, whose accounts all know each other, may want a first message to wake too.
- A player may want none of it, whatever the app chose.

## The design I would take

Three parts, each useful without the next. The first is what was asked for.

**1. A policy per app domain, set by the operator of the missiv server.** An env variable beside `PUSH_TOKENS` and in its form: `PUSH_WAKE=<domain>=<policy>,...`

| policy | `high` for |
|---|---|
| `accepted` (the default, today's rule) | a conversation the recipient accepted or wrote in |
| `always` | every message, a stranger's first included |
| `never` | nothing: every push is `normal` |

A domain not listed has the default, so nothing changes for a server that sets nothing. A malformed value fails loudly, as the other variables do. With `never` and `always` the inbox row need not be read before the push.

The page cannot be the one to choose: whoever sends a message can call the API with any value, so a field "wake them" on a message would let a stranger wake phones, which is what the rule prevents. On a server several games share, a game asks its operator, as it already does for its push token.

**2. The player's own choice, "do not wake me".** A field of the existing per-domain settings (`InboxSettings`, `getSettings` / `setSettings`), beside `readReceipts`: `wake: boolean`, true by default. False caps every push to that account at `normal`, whatever the app's policy. It never raises. It belongs to the account in the app, not to one device: a per-device choice would be push-notification-server's, on the subscription.

It needs a migration on SQL (a column of `InboxSettings`) and the same field in Cloudflare's Inbox object, which answers the recipient's row anyway: one call can return both the status and the setting.

**3. The sender's wish, only downwards.** An optional field on the send, such as `quiet: true`, for a message that should not wake anyone ("good game"). The server takes the lower of it and the rule. A wish for more is not offered, not even refused quietly: there is no field for it.

The order is always: the policy decides, then the player's choice and the sender's wish may only lower it.

## To settle when it is built

- Whether `always` should exist. It gives strangers the power to wake phones in that app, and accounts are free to make. The per-account send budget and blocks are the only limits.
- Whether an app wants the policy per namespace (its battle orders apart from its small talk) rather than per domain. A namespace is chosen by the sender, so a policy above `accepted` must never depend on it.
- Whether a handle of an account (one of a player's empires, ADR-0008) needs its own `wake`. Probably not: the device is the person's.
- Rooms push nothing today. If they ever do, the same order applies, with `normal` as the default.

## Outside missiv

"It is your turn" and other game events come from the trigger service or the game's own server, which can already give an `urgency` with each push (`normal` when they give none). This note is about messages between players only.
