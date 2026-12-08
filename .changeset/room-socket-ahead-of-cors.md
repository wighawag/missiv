---
'@missiv/server': patch
'missiv': patch
'@missiv/bun': patch
---

The public room's WebSocket upgrade (`/api/public/room/:name/ws`) is mounted ahead of the CORS middleware, as the inbox's is. Behind it, the middleware rebuilt the 101 answer, which Cloudflare refuses (a RangeError, so every room socket on the cf-worker answered 500).
