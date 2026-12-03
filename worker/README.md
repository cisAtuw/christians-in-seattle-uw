# cisuw-push: reminder Worker

The Cloudflare Worker behind the site's meeting reminders, organizer console and contact form. `src/index.js` is the code deployed as `cisuw-push` (https://cisuw-push.christiansinseattle.workers.dev).

## What it does

- **Reminders.** A cron trigger at 15 and 45 minutes past every hour reads the weekly schedule from `https://cisuw.com/data/weekly-schedule.js` and finds gatherings that start 45 minutes later (±5 minutes). Each subscriber of that kind of gathering gets one Web Push.
- **Empty ("tickle") pushes.** The push carries no payload. It only wakes the device; the service worker (`sw.js`) then fetches the text from `GET /pending?h=<hash>`. The message is written a moment before the push, so a room changed in the console minutes earlier is still correct, and no site redeploy is needed.
- **Never twice.** Each (subscriber, gathering, date) pair is recorded for 2 hours after it is sent, so a repeated cron run skips it.
- **Self-cleaning.** Subscriptions the push service rejects with 404 or 410 are deleted.
- **Time zone.** All schedule math is done in `America/Los_Angeles` with `Intl`, so daylight-saving changes don't shift reminders.
- **Saturday heads-up.** Between 12:05 and 12:25 on Saturday, if organizers left a note for Sunday worship, worship subscribers get "Tomorrow at 10:00 AM" plus the note.
- **Privacy.** A subscription is stored under the SHA-256 hash of its push endpoint. There are no accounts or cookies. The contact form's rate limit is keyed by a hash of the IP address.

## API

| Method | Path | Auth | Purpose |
|---|---|---|---|
| GET | `/health` | – | Liveness check |
| GET | `/vapid-public` | – | VAPID public key for `pushManager.subscribe` (key pair is created once and kept in KV) |
| POST | `/subscribe` | – | Save a subscription, language (`en`/`zh`) and up to 10 gathering kinds |
| POST | `/unsubscribe` | – | Delete a subscription |
| GET | `/pending?h=` | – | Message waiting for one subscriber (called by the service worker) |
| POST | `/contact` | – | Newcomer form; 1 submission per IP per minute; honeypot field |
| GET | `/overrides` | – | Room changes, cancellations and notes the site shows this week |
| POST | `/admin/override` | token | Set or clear a room, cancellation or note for one date |
| POST | `/admin/broadcast` | token | Send a one-off message to every subscriber in their language |
| POST | `/admin/leads`, `/admin/lead-delete` | token | Read and remove contact-form submissions |
| POST | `/admin/stats` | token | Subscriber counts by gathering kind |

Only `https://cisuw.com` and `https://www.cisuw.com` (and a local preview port) get CORS access.

## Configuration (Cloudflare dashboard)

| Setting | Value |
|---|---|
| Cron trigger | `15,45 * * * *` |
| KV binding | `PUSH` (subscriptions, pending messages, overrides, leads, VAPID keys) |
| Secret | `ADMIN_TOKEN` (organizer console); admin endpoints refuse every request if it is missing |
| Compatibility date | 2026-10-26 |

Because the cron only runs at :15 and :45, a gathering must start on the hour or half hour to get a reminder. A test checks this against the live `data/weekly-schedule.js`.

## Tests

```bash
npm run test:worker   # from the repository root; Node 22, no dependencies
```

41 tests (`test/http.test.mjs`, `test/cron.test.mjs`) call the Worker's real `fetch` and `scheduled` handlers with an in-memory KV namespace and a stubbed `fetch` that serves the schedule and records each push. They cover CORS, subscription validation, the pending-message flow, the contact form and its rate limit, every admin endpoint and its token check, the VAPID token (the ES256 signature is verified with the public key), the ±5-minute reminder window, de-duplication, 404/410 cleanup, overrides and cancellations, both daylight-saving changes in 2026, KV pagination and the Saturday heads-up. They run in CI on every pull request.
