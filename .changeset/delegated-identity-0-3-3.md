---
'@missiv/common': patch
'@missiv/server': patch
'@missiv/client': patch
---

Depend on delegated-identity ^0.3.3: no identity-chain RPC URL reaches a log past its origin. An RPC URL with credentials (`user:password@`) in `IDENTITY_CHAINS`, or in a `CHAIN_<chainId>` it names, is now refused, failing every request that checks a proof until it is fixed: put an API key in the URL's path or query instead.
