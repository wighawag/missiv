---
'@missiv/server': patch
---

The push of a new message is tried again for longer: for 50 seconds, or 25 where the work runs after the response (`ServerOptions.waitUntil`: Cloudflare allows 30), waiting 1 s, 2 s, 4 s and so on. It was three retries in 6 seconds, less than the time Google's push service can refuse a new device that works (410, seen for up to 8 seconds), and the notification was lost.

- A `Retry-After` longer than that wait is followed; one past the time left becomes a last try at its end.
- Every try has the same `Idempotency-Key` and the last starts within the minute push-notification-server holds a push it may have sent, so a push whose answer to missiv was lost is not sent again. One the push service accepted without answering push-notification-server in 5 seconds can be, as before: its `tag` makes it replace the first on screen.
- A try that gets no answer is ended after 10 seconds. It could wait for minutes.
- `createHTTPPushNotifier` takes `retryForMs` (50 seconds by default); `retries` has no limit by default, it was 3, and `retryDelayMs` doubles at each retry. A `getPushNotifier` of your own on Cloudflare: give it `PUSH_RETRY_FOR_MS_AFTER_RESPONSE`.
