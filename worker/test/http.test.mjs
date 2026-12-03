// HTTP API of the reminder Worker: CORS, subscriptions, pending messages, the contact form
// and the token-protected organizer endpoints.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import worker from "../src/index.js";
import { MemoryKV, env, req, installFetch, subscription, sha256hex, b64uDecode } from "./helpers.mjs";

const TOKEN = "test-admin-token-123";
let kv, e, net;
beforeEach(() => {
  kv = new MemoryKV();
  e = env(kv);
  net = installFetch();
});
const call = async (path, opts) => {
  const res = await worker.fetch(req(path, opts), e);
  const text = await res.text();
  return { status: res.status, headers: res.headers, body: text ? JSON.parse(text) : null };
};
const admin = (path, body = {}) => call(path, { method: "POST", body: Object.assign({ token: TOKEN }, body) });

// ---- CORS ----
test("CORS: an allowed origin gets Access-Control-Allow-Origin", async () => {
  const r = await call("/health", { origin: "https://cisuw.com" });
  assert.equal(r.headers.get("Access-Control-Allow-Origin"), "https://cisuw.com");
  assert.equal(r.headers.get("Vary"), "Origin");
});

test("CORS: other origins get no allow header", async () => {
  const r = await call("/health", { origin: "https://evil.example" });
  assert.equal(r.headers.get("Access-Control-Allow-Origin"), null);
});

test("CORS: preflight OPTIONS returns 204 with allowed methods", async () => {
  const res = await worker.fetch(req("/subscribe", { method: "OPTIONS", origin: "https://www.cisuw.com" }), e);
  assert.equal(res.status, 204);
  assert.equal(res.headers.get("Access-Control-Allow-Methods"), "GET,POST,OPTIONS");
});

test("unknown routes return 404 and a malformed JSON body returns 500 without details", async () => {
  assert.equal((await call("/nope")).status, 404);
  const r = await call("/subscribe", { method: "POST", body: "{not json" });
  assert.equal(r.status, 500);
  assert.deepEqual(r.body, { error: "server error" });
});

// ---- VAPID ----
test("VAPID key pair is generated once, stored in KV and reused", async () => {
  const a = (await call("/vapid-public")).body.publicKey;
  const b = (await call("/vapid-public")).body.publicKey;
  assert.equal(a, b);
  assert.equal(b64uDecode(a).length, 65); // uncompressed P-256 point
  assert.ok((await kv.get("vapid", "json")).privateJwk);
});

// ---- Subscriptions ----
test("subscribe stores the subscription under a SHA-256 hash of its endpoint", async () => {
  const s = subscription(1);
  const r = await call("/subscribe", { method: "POST", body: { subscription: s, lang: "zh", kinds: ["worship", "hike"] } });
  const hash = await sha256hex(s.endpoint);
  assert.deepEqual(r.body, { ok: true, h: hash });
  const saved = await kv.get("sub:" + hash, "json");
  assert.equal(saved.lang, "zh");
  assert.deepEqual(saved.kinds, ["worship", "hike"]);
  assert.equal(kv.keys("sub:").some((k) => k.includes("push.example.com")), false); // endpoint never used as a key
});

test("subscribe rejects missing keys and non-HTTPS endpoints", async () => {
  const noKeys = { endpoint: "https://push.example.com/x" };
  const http = { endpoint: "http://push.example.com/x", keys: { p256dh: "p", auth: "a" } };
  assert.equal((await call("/subscribe", { method: "POST", body: { subscription: noKeys } })).status, 400);
  assert.equal((await call("/subscribe", { method: "POST", body: { subscription: http } })).status, 400);
  assert.equal(kv.keys("sub:").length, 0);
});

test("subscribe normalizes language and keeps at most 10 string kinds", async () => {
  const kinds = [1, "a", "b", "c", "d", "e", "f", "g", "h", "i", "j", "k", null];
  await call("/subscribe", { method: "POST", body: { subscription: subscription(2), lang: "fr", kinds } });
  const saved = await kv.get("sub:" + (await sha256hex(subscription(2).endpoint)), "json");
  assert.equal(saved.lang, "en");
  assert.deepEqual(saved.kinds, ["a", "b", "c", "d", "e", "f", "g", "h", "i", "j"]);
});

test("unsubscribe deletes the stored subscription", async () => {
  await call("/subscribe", { method: "POST", body: { subscription: subscription(3), kinds: ["worship"] } });
  await call("/unsubscribe", { method: "POST", body: { endpoint: subscription(3).endpoint } });
  assert.equal(kv.keys("sub:").length, 0);
});

// ---- Pending message (fetched by the service worker after an empty push) ----
test("pending rejects anything that is not a 64-char hex hash", async () => {
  assert.equal((await call("/pending?h=abc")).status, 400);
  assert.equal((await call("/pending?h=" + "G".repeat(64))).status, 400);
});

test("pending returns the stored message, or a generic one when none is waiting", async () => {
  const h = "a".repeat(64);
  assert.equal((await call("/pending?h=" + h)).body.title, "Christians in Seattle at UW");
  await kv.put("pending:" + h, JSON.stringify({ title: "Bible Study", body: "Starts soon", url: "events.html" }));
  assert.equal((await call("/pending?h=" + h)).body.title, "Bible Study");
});

// ---- Contact form ----
test("contact stores a cleaned lead with a 400-day expiry", async () => {
  const r = await call("/contact", {
    method: "POST",
    body: { name: "  Ann\u0007Lee  ", contact: "ann@example.com", method: "Email", interest: "Bible study", lang: "zh" },
    headers: { "CF-Connecting-IP": "203.0.113.5" },
  });
  assert.equal(r.status, 200);
  const [key] = kv.keys("lead:");
  const lead = await kv.get(key, "json");
  assert.equal(lead.name, "Ann Lee");
  assert.equal(lead.lang, "zh");
  assert.equal(kv.ttl.get(key), 400 * 86400);
});

test("contact rejects empty fields and filled honeypot", async () => {
  assert.equal((await call("/contact", { method: "POST", body: { name: "", contact: "x" } })).status, 400);
  assert.equal((await call("/contact", { method: "POST", body: { name: "Bot", contact: "x", _honey: "1" } })).status, 400);
  assert.equal(kv.keys("lead:").length, 0);
});

test("contact rate-limits one IP to one submission a minute, keyed by a hash of the IP", async () => {
  const send = () => call("/contact", { method: "POST", body: { name: "A", contact: "a@x.com" }, headers: { "CF-Connecting-IP": "198.51.100.7" } });
  assert.equal((await send()).status, 200);
  assert.equal((await send()).status, 429);
  const [rl] = kv.keys("rl:");
  assert.equal(kv.ttl.get(rl), 60);
  assert.equal(rl.includes("198.51.100.7"), false);
});

// ---- Organizer endpoints ----
test("admin endpoints reject missing, short and wrong tokens", async () => {
  for (const token of [undefined, "short", "wrong-token-value-xyz"]) {
    const r = await call("/admin/stats", { method: "POST", body: { token } });
    assert.equal(r.status, 403);
  }
});

test("admin endpoints are closed when no ADMIN_TOKEN secret is configured", async () => {
  e = env(kv, { ADMIN_TOKEN: undefined });
  assert.equal((await admin("/admin/stats")).status, 403);
});

test("override: set a room for one gathering, read it back, then clear it", async () => {
  const r = await admin("/admin/override", { date: "2026-12-06", id: "worship-0-1000", room: "334" });
  assert.deepEqual(r.body, { ok: true, rec: { room: "334" } });
  assert.equal(kv.ttl.get("ovr:2026-12-06:worship-0-1000"), 21 * 86400);
  assert.deepEqual((await call("/overrides")).body, { "2026-12-06:worship-0-1000": { room: "334" } });
  await admin("/admin/override", { date: "2026-12-06", id: "worship-0-1000" });
  assert.deepEqual((await call("/overrides")).body, {});
});

test("override validates the date and id formats", async () => {
  assert.equal((await admin("/admin/override", { date: "12/06/2026", id: "worship-0-1000", cancel: true })).status, 400);
  assert.equal((await admin("/admin/override", { date: "2026-12-06", id: "../etc", cancel: true })).status, 400);
});

test("override truncates long notes in both languages", async () => {
  const r = await admin("/admin/override", { date: "2026-12-06", id: "worship-0-1000", note: { en: "x".repeat(500), zh: "中".repeat(500) } });
  assert.equal(r.body.rec.note.en.length, 200);
  assert.equal(r.body.rec.note.zh.length, 200);
});

test("leads are listed newest first and can be deleted by id", async () => {
  await kv.put("lead:1-aaaaa", JSON.stringify({ id: "1-aaaaa", at: "2026-11-01T00:00:00Z", name: "Old" }));
  await kv.put("lead:2-bbbbb", JSON.stringify({ id: "2-bbbbb", at: "2026-11-20T00:00:00Z", name: "New" }));
  await kv.put("lead:3-ccccc", JSON.stringify({ id: "3-ccccc", at: "2026-11-10T00:00:00Z", name: "Mid" }));
  assert.deepEqual((await admin("/admin/leads")).body.leads.map((l) => l.name), ["New", "Mid", "Old"]);
  assert.equal((await admin("/admin/lead-delete", { id: "bad id" })).status, 400);
  await admin("/admin/lead-delete", { id: "2-bbbbb" });
  assert.deepEqual((await admin("/admin/leads")).body.leads.map((l) => l.name), ["Mid", "Old"]);
});

test("stats count subscribers and kinds across KV pages", async () => {
  for (let i = 0; i < 5; i++) {
    await call("/subscribe", { method: "POST", body: { subscription: subscription(i), kinds: i % 2 ? ["worship"] : ["worship", "hike"] } });
  }
  assert.deepEqual((await admin("/admin/stats")).body, { subscribers: 5, kinds: { worship: 5, hike: 3 } });
});

test("broadcast sends each subscriber its own language and removes expired subscriptions", async () => {
  await call("/subscribe", { method: "POST", body: { subscription: subscription(1), lang: "en" } });
  await call("/subscribe", { method: "POST", body: { subscription: subscription(2), lang: "zh" } });
  await call("/subscribe", { method: "POST", body: { subscription: subscription(3), lang: "en" } });
  net = installFetch({ pushStatus: { [subscription(3).endpoint]: 404 } });
  const r = await admin("/admin/broadcast", { texts: { en: { title: "Snow day", body: "No meeting" }, zh: { title: "下雪停课", body: "今天不聚会" } } });
  assert.deepEqual(r.body, { ok: true, sent: 2, removed: 1 });
  const zh = await kv.get("pending:" + (await sha256hex(subscription(2).endpoint)), "json");
  assert.equal(zh.title, "下雪停课");
  assert.equal(kv.keys("sub:").length, 2);
});

test("broadcast requires a title or both language texts", async () => {
  assert.equal((await admin("/admin/broadcast", { texts: { en: { title: "only en" } } })).status, 400);
});

test("pushes carry no payload and a valid VAPID ES256 token for the push service", async () => {
  await call("/subscribe", { method: "POST", body: { subscription: subscription(9) } });
  await admin("/admin/broadcast", { title: "Hello" });
  const [push] = net.pushes;
  assert.equal(push.method, "POST");
  assert.equal(push.body, undefined); // "tickle" push: the text is fetched from /pending
  assert.equal(push.headers.TTL, "1800");
  const m = /^vapid t=([^.]+)\.([^.]+)\.([^,]+), k=(.+)$/.exec(push.headers.Authorization);
  assert.ok(m, "Authorization header has the vapid t=..., k=... form");
  const claims = JSON.parse(new TextDecoder().decode(b64uDecode(m[2])));
  assert.equal(claims.aud, "https://push.example.com");
  assert.equal(claims.sub, "mailto:christiansinseattle@uw.edu");
  assert.ok(claims.exp > Date.now() / 1000 && claims.exp <= Date.now() / 1000 + 12 * 3600 + 5);
  const pub = await crypto.subtle.importKey("raw", b64uDecode(m[4]), { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
  const ok = await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, pub, b64uDecode(m[3]), new TextEncoder().encode(m[1] + "." + m[2]));
  assert.equal(ok, true);
});
