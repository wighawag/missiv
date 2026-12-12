---
'@missiv/client': minor
---

A room store says when the newest page has loaded (task `room-history-loaded`). `openRoom`'s connected state gains `historyLoaded: boolean`: false from each socket open until the newest page the room sends (on opening; in a gated room on the admission) is opened and shown, an empty room's included; in a gated room false again from its own `quit` (a logout or a demotion) until the next admission's page. Live messages, presence and `loadOlder` pages leave it as it is. `hasOlder` is now published with the page it describes (a live message opened first no longer publishes the page's `hasOlder` before its messages). `loadOlder()` is a no-op until `historyLoaded`, and a page it asked for that a newer newest page overtook (a demotion and re-admission meanwhile) is dropped, `loadingOlder` ending with that newest page. A reader waits for `historyLoaded` instead of a quiet period, then trusts `hasOlder`.
