---
'@missiv/common': patch
'@missiv/server': patch
'@missiv/client': patch
---

Depend on delegated-identity ^0.3.2. The server's identity-chain reader uses the library's own per-exchange timeout (`timeoutMs`, 10 s) instead of missiv's fetch wrapper: a hung RPC still answers 503 `unavailable`, a contract check making up to three exchanges in a row.
