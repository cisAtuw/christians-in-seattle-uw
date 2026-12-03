// Cron side of the Worker: 45-minute reminders, de-duplication, dead-subscription cleanup,
// organizer overrides, daylight-saving changes and the Saturday heads-up for Sunday worship.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import worker from "../src/index.js";
import { MemoryKV, env, req, installFetch, subscription, sha256hex, runCron } from "./helpers.mjs";

const SCHEDULE = [
  { id: "reading-zh-2-1800", day: 2, start: "18:00", end: "19:00", kind: "reading-zh", title: { en: "Chinese Bible Study", zh: "中文查经" }, place: { en: "Suzzallo 334", zh: "Suzzallo 334" } },
  { id: "worship-0-1000", day: 0, start: "10:00", end: "12:00", kind: "worship", title: { en: "Sunday Worship", zh: "主日聚会" }, place: { en: "Church", zh: "教会" } },
];
// Tuesday 2026-12-01 18:00 PST = 2026-12-02 02:00 UTC, so the reminder is due at 01:15 UTC.
const TUE_REMINDER = "2026-12-02T01:15:00Z";

let kv, e, net;
beforeEach(() => {
  kv = new MemoryKV();
  e = env(kv);
  net = installFetch({ schedule: SCHEDULE });
});
async function subscribe(n, kinds, lang = "en") {
  await worker.fetch(req("/subscribe", { method: "POST", body: { subscription: subscription(n), kinds, lang } }), e);
  return sha256hex(subscription(n).endpoint);
}
const pending = async (hash) => kv.get("pending:" + hash, "json");

test("sends the reminder 45 minutes ahead, only to subscribers of that kind", async () => {
  const en = await subscribe(1, ["reading-zh"], "en");
  const zh = await subscribe(2, ["reading-zh"], "zh");
  await subscribe(3, ["worship"]);
  const [stats] = await runCron(worker, e, TUE_REMINDER);
  assert.deepEqual(stats, { due: 1, sent: 2, removed: 0, skipped: 1 });
  assert.deepEqual(net.pushes.map((p) => p.url).sort(), [subscription(1).endpoint, subscription(2).endpoint]);
  assert.equal((await pending(en)).body, "Starts in 45 minutes, at 6:00 PM · Suzzallo 334");
  assert.equal((await pending(zh)).title, "中文查经");
  assert.equal((await pending(zh)).body, "将在 45 分钟后开始，18:00 · Suzzallo 334");
});

test("pending messages expire after an hour", async () => {
  const h = await subscribe(1, ["reading-zh"]);
  await runCron(worker, e, TUE_REMINDER);
  assert.equal(kv.ttl.get("pending:" + h), 3600);
});

test("matches events within 5 minutes of the 45-minute mark and no further", async () => {
  await subscribe(1, ["reading-zh"]);
  const due = async (iso) => (await runCron(worker, env(new MemoryKV()), iso))[0].due;
  assert.equal(await due("2026-12-02T01:10:00Z"), 1); // 50 minutes before
  assert.equal(await due("2026-12-02T01:20:00Z"), 1); // 40 minutes before
  assert.equal(await due("2026-12-02T01:09:00Z"), 0); // 51 minutes before
  assert.equal(await due("2026-12-02T01:21:00Z"), 0); // 39 minutes before
});

test("a second cron run for the same meeting never sends twice", async () => {
  const h = await subscribe(1, ["reading-zh"]);
  await runCron(worker, e, TUE_REMINDER);
  const [again] = await runCron(worker, e, "2026-12-02T01:20:00Z");
  assert.equal(again.sent, 0);
  assert.equal(net.pushes.length, 1);
  assert.equal(kv.ttl.get("sent:sub:" + h + ":reading-zh-2-1800:2026-12-01"), 7200);
});

test("subscriptions the push service rejects with 404 or 410 are deleted", async () => {
  await subscribe(1, ["reading-zh"]);
  await subscribe(2, ["reading-zh"]);
  net = installFetch({ schedule: SCHEDULE, pushStatus: { [subscription(1).endpoint]: 410, [subscription(2).endpoint]: 404 } });
  const [stats] = await runCron(worker, e, TUE_REMINDER);
  assert.equal(stats.removed, 2);
  assert.equal(kv.keys("sub:").length, 0);
  assert.equal(kv.keys("sent:").length, 0); // nothing recorded as delivered
});

test("other push errors keep the subscription", async () => {
  await subscribe(1, ["reading-zh"]);
  net = installFetch({ schedule: SCHEDULE, pushStatus: { [subscription(1).endpoint]: 500 } });
  await runCron(worker, e, TUE_REMINDER);
  assert.equal(kv.keys("sub:").length, 1);
});

test("a room override set in the console is used with no redeploy", async () => {
  const h = await subscribe(1, ["reading-zh"]);
  await worker.fetch(req("/admin/override", { method: "POST", body: { token: e.ADMIN_TOKEN, date: "2026-12-01", id: "reading-zh-2-1800", room: "338", note: { en: "Bring a Bible", zh: "请带圣经" } } }), e);
  await runCron(worker, e, TUE_REMINDER);
  assert.equal((await pending(h)).body, "Starts in 45 minutes, at 6:00 PM · Suzzallo 338\nBring a Bible");
});

test("a free-text room is shown as typed", async () => {
  const h = await subscribe(1, ["reading-zh"]);
  await kv.put("ovr:2026-12-01:reading-zh-2-1800", JSON.stringify({ room: "Odegaard 220" }));
  await runCron(worker, e, TUE_REMINDER);
  assert.match((await pending(h)).body, /· Odegaard 220$/);
});

test("a canceled week sends a cancellation instead of a reminder", async () => {
  const en = await subscribe(1, ["reading-zh"], "en");
  const zh = await subscribe(2, ["reading-zh"], "zh");
  await kv.put("ovr:2026-12-01:reading-zh-2-1800", JSON.stringify({ cancel: true, note: "Finals week" }));
  await runCron(worker, e, TUE_REMINDER);
  assert.deepEqual(await pending(en), { title: "Canceled today: Chinese Bible Study", body: "Finals week", url: "events.html" });
  assert.equal((await pending(zh)).title, "今天取消：中文查经");
});

test("an override for another date does not leak into this week", async () => {
  const h = await subscribe(1, ["reading-zh"]);
  await kv.put("ovr:2026-12-08:reading-zh-2-1800", JSON.stringify({ cancel: true }));
  await runCron(worker, e, TUE_REMINDER);
  assert.equal((await pending(h)).title, "Chinese Bible Study");
});

test("daylight saving ends: Sunday 10:00 PST is still reminded at 9:15 local", async () => {
  // 2026-11-01: clocks fall back at 2 AM, so 10:00 PST = 18:00 UTC.
  await subscribe(1, ["worship"]);
  assert.equal((await runCron(worker, e, "2026-11-01T17:15:00Z"))[0].sent, 1);
  assert.equal((await runCron(worker, env(new MemoryKV()), "2026-11-01T16:15:00Z"))[0].due, 0); // 9:15 PDT would be wrong
});

test("daylight saving starts: Sunday 10:00 PDT is reminded at 9:15 local", async () => {
  // 2026-03-08: clocks spring forward at 2 AM, so 10:00 PDT = 17:00 UTC.
  await subscribe(1, ["worship"]);
  assert.equal((await runCron(worker, e, "2026-03-08T16:15:00Z"))[0].sent, 1);
  assert.equal((await runCron(worker, env(new MemoryKV()), "2026-03-08T17:15:00Z"))[0].due, 0);
});

test("hours with no gathering send nothing", async () => {
  await subscribe(1, ["reading-zh", "worship"]);
  const [stats] = await runCron(worker, e, "2026-12-02T05:00:00Z");
  assert.deepEqual(stats, { due: 0, sent: 0, removed: 0, skipped: 0 });
  assert.equal(net.pushes.length, 0);
});

test("reminders reach every subscriber across several KV list pages", async () => {
  for (let i = 0; i < 7; i++) await subscribe(i, ["reading-zh"]);
  const [stats] = await runCron(worker, e, TUE_REMINDER);
  assert.equal(stats.sent, 7);
});

// ---- Saturday heads-up for Sunday worship ----
// Saturday 2026-12-05 12:10 PST = 20:10 UTC; Sunday is 2026-12-06.
const SAT_NOON = "2026-12-05T20:10:00Z";

test("Saturday noon: worship subscribers get tomorrow's note", async () => {
  const w = await subscribe(1, ["worship"]);
  await subscribe(2, ["reading-zh"]);
  await kv.put("ovr:2026-12-06:worship-0-1000", JSON.stringify({ note: { en: "Potluck after worship", zh: "聚会后聚餐" } }));
  const [, week] = await runCron(worker, e, SAT_NOON);
  assert.deepEqual(week, { weekinfo: 1 });
  assert.deepEqual(await pending(w), { title: "Sunday Worship", body: "Tomorrow at 10:00 AM\nPotluck after worship", url: "events.html" });
});

test("Saturday heads-up is skipped without a note, outside 12:05–12:25, and on a repeat run", async () => {
  await subscribe(1, ["worship"]);
  assert.deepEqual((await runCron(worker, e, SAT_NOON))[1], { weekinfo: 0 }); // no note yet
  await kv.put("ovr:2026-12-06:worship-0-1000", JSON.stringify({ note: "Potluck" }));
  assert.deepEqual((await runCron(worker, e, "2026-12-05T20:30:00Z"))[1], { weekinfo: 0 }); // 12:30 PST
  assert.deepEqual((await runCron(worker, e, SAT_NOON))[1], { weekinfo: 1 });
  assert.deepEqual((await runCron(worker, e, "2026-12-05T20:20:00Z"))[1], { weekinfo: 0 }); // already sent
});

// ---- Contract with the live site data ----
test("every gathering in data/weekly-schedule.js starts on :00 or :30, so the 15,45 cron reaches it", async () => {
  // The Worker's cron runs at 15 and 45 minutes past the hour and looks 45 minutes ahead (±5).
  const { weeklySchedule } = await import("../../data/weekly-schedule.js");
  assert.ok(weeklySchedule.length > 0);
  for (const ev of weeklySchedule) {
    assert.match(ev.start, /^\d{2}:(00|30)$/, ev.id + " starts at " + ev.start);
    assert.ok(ev.day >= 0 && ev.day <= 6 && ev.kind && ev.id, ev.id + " has day, kind and id");
  }
});
