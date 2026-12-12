---
'@missiv/client': minor
---

A handle resolver can say up to when it knows (task `handle-resolver-known-until`). `HandleResolver.holdings` now answers `{holdings, knownUntil?}` (was the holdings alone): `knownUntil` is how far its source (an indexer, a replica) has synced. A message stored after it gets the new `senderHandleStatus` `pending` (not judged yet), never `not-held`; without `knownUntil`, nothing changes. An app keeps a pending message and opens it again once its resolver advanced (a status is never cached); a resolver with `onAdvance(listener)` lets `openOneConversation` check its pending messages again on its own. `handleTimeline` takes `knownUntil` and marks every message after it `provisional`.
