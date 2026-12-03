// Cisuw reminder Worker: stores push subscriptions in KV and sends a reminder
// 45 minutes before each weekly gathering. Plain "tickle" web push (no payload):
// the service worker fetches the message text from /pending right after the push.
const SITE = "https://cisuw.com";
const TZ = "America/Los_Angeles";
const LEAD_MIN = 45;
const SUBJECT = "mailto:christiansinseattle@uw.edu";
const ALLOWED = ["https://cisuw.com", "https://www.cisuw.com", "http://localhost:8131"];

function cors(req, extra) {
  const o = req.headers.get("Origin");
  const h = Object.assign({ "Vary": "Origin" }, extra || {});
  if (o && ALLOWED.indexOf(o) >= 0) {
    h["Access-Control-Allow-Origin"] = o;
    h["Access-Control-Allow-Methods"] = "GET,POST,OPTIONS";
    h["Access-Control-Allow-Headers"] = "Content-Type";
  }
  return h;
}
function json(req, obj, status) {
  return new Response(JSON.stringify(obj), { status: status || 200, headers: cors(req, { "Content-Type": "application/json" }) });
}

const b64u = {
  enc(buf) {
    const b = new Uint8Array(buf); let s = "";
    for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i]);
    return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  },
  dec(str) {
    const p = str.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((str.length + 3) % 4);
    const s = atob(p); const out = new Uint8Array(s.length);
    for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
    return out;
  }
};

async function sha256hex(text) {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(d)).map((x) => x.toString(16).padStart(2, "0")).join("");
}

async function getVapid(env) {
  const saved = await env.PUSH.get("vapid", "json");
  if (saved) return saved;
  const kp = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const pub = b64u.enc(await crypto.subtle.exportKey("raw", kp.publicKey));
  const jwk = await crypto.subtle.exportKey("jwk", kp.privateKey);
  const rec = { publicKey: pub, privateJwk: jwk };
  await env.PUSH.put("vapid", JSON.stringify(rec));
  return rec;
}

async function vapidHeader(env, endpoint) {
  const v = await getVapid(env);
  const aud = new URL(endpoint).origin;
  const head = b64u.enc(new TextEncoder().encode(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const claims = b64u.enc(new TextEncoder().encode(JSON.stringify({ aud: aud, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: SUBJECT })));
  const key = await crypto.subtle.importKey("jwk", v.privateJwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, new TextEncoder().encode(head + "." + claims));
  return "vapid t=" + head + "." + claims + "." + b64u.enc(sig) + ", k=" + v.publicKey;
}

async function sendTickle(env, sub) {
  const res = await fetch(sub.endpoint, {
    method: "POST",
    headers: { "Authorization": await vapidHeader(env, sub.endpoint), "TTL": "1800", "Urgency": "high" }
  });
  return res.status;
}

// ---- Schedule ----
function ptParts(date) {
  const f = new Intl.DateTimeFormat("en-US", { timeZone: TZ, weekday: "short", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  const o = {};
  f.formatToParts(date).forEach((p) => { o[p.type] = p.value; });
  const day = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(o.weekday);
  return { day: day, ymd: o.year + "-" + o.month + "-" + o.day, minutes: Number(o.hour) * 60 + Number(o.minute) };
}

async function loadSchedule() {
  const res = await fetch(SITE + "/data/weekly-schedule.js", { cf: { cacheTtl: 300 } });
  const text = await res.text();
  const a = text.indexOf("["), z = text.lastIndexOf("]");
  const body = text.slice(a, z + 1).replace(/,\s*\]$/, "]");
  return JSON.parse(body);
}

function dueEvents(schedule, now) {
  // events starting between LEAD-5 and LEAD+5 minutes from now (cron runs every 15 minutes)
  const target = new Date(now.getTime() + LEAD_MIN * 60000);
  const p = ptParts(target);
  return schedule.filter((e) => {
    if (e.day !== p.day) return false;
    const m = Number(e.start.slice(0, 2)) * 60 + Number(e.start.slice(3, 5));
    return Math.abs(m - p.minutes) <= 5;
  }).map((e) => Object.assign({ date: p.ymd }, e));
}

function fmtTime(hhmm, lang) {
  let h = Number(hhmm.slice(0, 2)); const m = hhmm.slice(3, 5);
  if (lang === "zh") return hhmm;
  const ap = h >= 12 ? "PM" : "AM"; h = h % 12 || 12;
  return h + ":" + m + " " + ap;
}
function loc(v, lang) { return v && typeof v === "object" ? (v[lang] || v.en || "") : (v || ""); }

function buildMessage(ev, lang, ovr) {
  ovr = ovr || {};
  const title = loc(ev.title, lang);
  let place = ovr.room ? (/^\d{3}$/.test(String(ovr.room).trim()) ? "Suzzallo " + String(ovr.room).trim() : String(ovr.room)) : loc(ev.place, lang);
  const note = ovr.note ? (typeof ovr.note === "object" ? (ovr.note[lang] || ovr.note.en || "") : String(ovr.note)) : "";
  if (ovr.cancel) {
    const c = lang === "zh" ? "今天取消：" + title : "Canceled today: " + title;
    return { title: c, body: note, url: "events.html" };
  }
  const when = lang === "zh" ? "将在 " + LEAD_MIN + " 分钟后开始，" + fmtTime(ev.start, lang) : "Starts in " + LEAD_MIN + " minutes, at " + fmtTime(ev.start, lang);
  let body = place ? when + " · " + place : when;
  if (note) body += "\n" + note;
  return { title: title, body: body, url: "events.html" };
}

async function getOvr(env, date, id) {
  return (await env.PUSH.get("ovr:" + date + ":" + id, "json")) || null;
}
async function listOvr(env) {
  const out = {}; let cursor;
  do {
    const page = await env.PUSH.list({ prefix: "ovr:", cursor: cursor });
    for (const k of page.keys) { const v = await env.PUSH.get(k.name, "json"); if (v) out[k.name.slice(4)] = v; }
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  return out;
}
// Save the evening-before heads-up for the Sunday gathering (sent Saturday noon PT).
async function runWeekInfo(env, now) {
  const p = ptParts(now);
  if (p.day !== 6 || p.minutes < 12 * 60 + 5 || p.minutes > 12 * 60 + 25) return { weekinfo: 0 };
  const sun = ptParts(new Date(now.getTime() + 24 * 3600 * 1000));
  const schedule = await loadSchedule();
  const ev = schedule.find((e) => e.kind === "worship");
  if (!ev) return { weekinfo: 0 };
  const ovr = await getOvr(env, sun.ymd, ev.id);
  if (!ovr || !ovr.note) return { weekinfo: 0 };
  const stats = { weekinfo: 0 };
  let cursor;
  do {
    const page = await env.PUSH.list({ prefix: "sub:", cursor: cursor });
    for (const k of page.keys) {
      const sub = await env.PUSH.get(k.name, "json");
      if (!sub || !sub.kinds || sub.kinds.indexOf("worship") < 0) continue;
      const dedupe = "sent:week:" + k.name + ":" + sun.ymd;
      if (await env.PUSH.get(dedupe)) continue;
      const lang = sub.lang === "zh" ? "zh" : "en";
      const m = buildMessage(ev, lang, ovr);
      const when = lang === "zh" ? "明天 " + fmtTime(ev.start, lang) : "Tomorrow at " + fmtTime(ev.start, lang);
      m.body = when + (m.body ? "\n" + m.body.split("\n").slice(1).join("\n") : "");
      if (ovr.cancel) { m.body = m.body || ""; }
      await env.PUSH.put("pending:" + k.name.slice(4), JSON.stringify(m), { expirationTtl: 3600 });
      const st = await sendTickle(env, sub.subscription);
      if (st === 404 || st === 410) { await env.PUSH.delete(k.name); continue; }
      await env.PUSH.put(dedupe, "1", { expirationTtl: 86400 });
      stats.weekinfo++;
    }
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  return stats;
}

async function broadcast(env, title, body, lang_texts) {
  const stats = { sent: 0, removed: 0 };
  let cursor;
  do {
    const page = await env.PUSH.list({ prefix: "sub:", cursor: cursor });
    for (const k of page.keys) {
      const sub = await env.PUSH.get(k.name, "json");
      if (!sub) continue;
      const lang = sub.lang === "zh" ? "zh" : "en";
      const t = lang_texts && lang_texts[lang] ? lang_texts[lang] : { title: title, body: body };
      await env.PUSH.put("pending:" + k.name.slice(4), JSON.stringify({ title: t.title, body: t.body || "", url: "events.html" }), { expirationTtl: 3600 });
      const st = await sendTickle(env, sub.subscription);
      if (st === 404 || st === 410) { await env.PUSH.delete(k.name); stats.removed++; continue; }
      stats.sent++;
    }
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  return stats;
}

async function runReminders(env, now) {
  const schedule = await loadSchedule();
  const due = dueEvents(schedule, now);
  const stats = { due: due.length, sent: 0, removed: 0, skipped: 0 };
  if (!due.length) return stats;
  let cursor;
  do {
    const page = await env.PUSH.list({ prefix: "sub:", cursor: cursor });
    for (const k of page.keys) {
      const sub = await env.PUSH.get(k.name, "json");
      if (!sub) continue;
      for (const ev of due) {
        if (!sub.kinds || sub.kinds.indexOf(ev.kind) < 0) { stats.skipped++; continue; }
        const dedupe = "sent:" + k.name + ":" + ev.id + ":" + ev.date;
        if (await env.PUSH.get(dedupe)) continue;
        const hash = k.name.slice(4);
        const ovr = await getOvr(env, ev.date, ev.id);
        await env.PUSH.put("pending:" + hash, JSON.stringify(buildMessage(ev, sub.lang === "zh" ? "zh" : "en", ovr)), { expirationTtl: 3600 });
        const status = await sendTickle(env, sub.subscription);
        if (status === 404 || status === 410) { await env.PUSH.delete(k.name); stats.removed++; break; }
        await env.PUSH.put(dedupe, "1", { expirationTtl: 7200 });
        stats.sent++;
      }
    }
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  return stats;
}

// ---- HTTP ----
export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors(req) });
    try {
      if (url.pathname === "/health") return json(req, { ok: true });
      if (url.pathname === "/vapid-public") return json(req, { publicKey: (await getVapid(env)).publicKey });
      if (url.pathname === "/pending" && req.method === "GET") {
        const h = url.searchParams.get("h") || "";
        if (!/^[0-9a-f]{64}$/.test(h)) return json(req, { error: "bad" }, 400);
        const msg = await env.PUSH.get("pending:" + h, "json");
        return json(req, msg || { title: "Christians in Seattle at UW", body: "", url: "events.html" });
      }
      if (url.pathname === "/subscribe" && req.method === "POST") {
        const b = await req.json();
        const s = b && b.subscription;
        if (!s || typeof s.endpoint !== "string" || !s.keys || !/^https:\/\//.test(s.endpoint)) return json(req, { error: "bad subscription" }, 400);
        const kinds = Array.isArray(b.kinds) ? b.kinds.filter((x) => typeof x === "string").slice(0, 10) : [];
        const hash = await sha256hex(s.endpoint);
        await env.PUSH.put("sub:" + hash, JSON.stringify({ subscription: s, lang: b.lang === "zh" ? "zh" : "en", kinds: kinds, created: Date.now() }));
        return json(req, { ok: true, h: hash });
      }
      if (url.pathname === "/unsubscribe" && req.method === "POST") {
        const b = await req.json();
        if (b && typeof b.endpoint === "string") await env.PUSH.delete("sub:" + (await sha256hex(b.endpoint)));
        return json(req, { ok: true });
      }
            if (url.pathname === "/contact" && req.method === "POST") {
        const b = await req.json();
        const clean = (v, n) => String(v == null ? "" : v).replace(/[\u0000-\u001f]/g, " ").trim().slice(0, n);
        const name = clean(b && b.name, 80), contact = clean(b && b.contact, 120);
        if (!name || !contact || (b && b._honey)) return json(req, { error: "bad" }, 400);
        const ip = req.headers.get("CF-Connecting-IP") || "x";
        const rl = "rl:" + (await sha256hex(ip)).slice(0, 16);
        if (await env.PUSH.get(rl)) return json(req, { error: "slow down" }, 429);
        await env.PUSH.put(rl, "1", { expirationTtl: 60 });
        const id = String(Date.now()) + "-" + Math.random().toString(36).slice(2, 7);
        await env.PUSH.put("lead:" + id, JSON.stringify({ id: id, at: new Date().toISOString(), name: name, contact: contact, method: clean(b.method, 40), interest: clean(b.interest, 60), lang: b.lang === "zh" ? "zh" : "en" }), { expirationTtl: 400 * 86400 });
        return json(req, { ok: true });
      }
if (url.pathname === "/overrides" && req.method === "GET") return json(req, await listOvr(env));
      if (url.pathname.startsWith("/admin/") && req.method === "POST") {
        const b = await req.json();
        if (!env.ADMIN_TOKEN || !b || typeof b.token !== "string" || b.token.length < 12 || b.token !== env.ADMIN_TOKEN) return json(req, { error: "forbidden" }, 403);
        if (url.pathname === "/admin/override") {
          if (!/^\d{4}-\d{2}-\d{2}$/.test(b.date || "") || !/^[a-z0-9-]{3,40}$/.test(b.id || "")) return json(req, { error: "bad" }, 400);
          const rec = {};
          if (b.room) rec.room = String(b.room).slice(0, 60);
          if (b.cancel) rec.cancel = true;
          if (b.note) rec.note = typeof b.note === "object" ? { en: String(b.note.en || "").slice(0, 200), zh: String(b.note.zh || "").slice(0, 200) } : String(b.note).slice(0, 200);
          const key = "ovr:" + b.date + ":" + b.id;
          if (!Object.keys(rec).length) await env.PUSH.delete(key);
          else await env.PUSH.put(key, JSON.stringify(rec), { expirationTtl: 21 * 86400 });
          return json(req, { ok: true, rec: rec });
        }
        if (url.pathname === "/admin/broadcast") {
          const t = b.texts && b.texts.en && b.texts.zh ? b.texts : null;
          if (!t && !b.title) return json(req, { error: "bad" }, 400);
          return json(req, Object.assign({ ok: true }, await broadcast(env, String(b.title || "").slice(0, 80), String(b.body || "").slice(0, 200), t)));
        }
                if (url.pathname === "/admin/leads") {
          const leads = []; let cursor;
          do { const page = await env.PUSH.list({ prefix: "lead:", cursor: cursor }); for (const k of page.keys) { const v = await env.PUSH.get(k.name, "json"); if (v) leads.push(v); } cursor = page.list_complete ? undefined : page.cursor; } while (cursor);
          leads.sort((x, y) => y.at.localeCompare(x.at));
          return json(req, { leads: leads });
        }
        if (url.pathname === "/admin/lead-delete") {
          if (!/^\d+-[a-z0-9]+$/.test(b.id || "")) return json(req, { error: "bad" }, 400);
          await env.PUSH.delete("lead:" + b.id);
          return json(req, { ok: true });
        }
if (url.pathname === "/admin/stats") {
          let n = 0, cursor; const kinds = {};
          do { const page = await env.PUSH.list({ prefix: "sub:", cursor: cursor }); for (const k of page.keys) { n++; const sub = await env.PUSH.get(k.name, "json"); ((sub && sub.kinds) || []).forEach((x) => { kinds[x] = (kinds[x] || 0) + 1; }); } cursor = page.list_complete ? undefined : page.cursor; } while (cursor);
          return json(req, { subscribers: n, kinds: kinds });
        }
      }
      return json(req, { error: "not found" }, 404);
    } catch (err) {
      return json(req, { error: "server error" }, 500);
    }
  },
  async scheduled(event, env, ctx) {
    ctx.waitUntil(Promise.all([runReminders(env, new Date(event.scheduledTime)), runWeekInfo(env, new Date(event.scheduledTime))]));
  }
};
