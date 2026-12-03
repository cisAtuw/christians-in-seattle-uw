// Test doubles for the Cloudflare runtime: an in-memory Workers KV namespace and a fetch stub
// that serves the weekly schedule and records every Web Push request.
export const SITE_SCHEDULE = "https://cisuw.com/data/weekly-schedule.js";

export class MemoryKV {
  constructor(pageSize = 2) {
    this.map = new Map();
    this.ttl = new Map();
    this.pageSize = pageSize; // small pages so list() pagination is exercised
  }
  async get(key, type) {
    if (!this.map.has(key)) return null;
    const v = this.map.get(key);
    return type === "json" ? JSON.parse(v) : v;
  }
  async put(key, value, opts) {
    this.map.set(key, String(value));
    if (opts && opts.expirationTtl) this.ttl.set(key, opts.expirationTtl);
  }
  async delete(key) {
    this.map.delete(key);
    this.ttl.delete(key);
  }
  async list({ prefix = "", cursor } = {}) {
    const names = [...this.map.keys()].filter((k) => k.startsWith(prefix)).sort();
    const start = cursor ? Number(cursor) : 0;
    const keys = names.slice(start, start + this.pageSize).map((name) => ({ name }));
    const next = start + this.pageSize;
    return next < names.length ? { keys, list_complete: false, cursor: String(next) } : { keys, list_complete: true };
  }
  keys(prefix) {
    return [...this.map.keys()].filter((k) => k.startsWith(prefix));
  }
}

// Same format as data/weekly-schedule.js on the site (an ES module exporting an array).
export function scheduleJs(events) {
  return "// generated\nexport const weeklySchedule = [\n" + events.map((e) => "  " + JSON.stringify(e) + ",").join("\n") + "\n];\n";
}

export function installFetch({ schedule = [], pushStatus = {} } = {}) {
  const pushes = [];
  const scheduleFetches = { count: 0 };
  globalThis.fetch = async (input, init = {}) => {
    const url = typeof input === "string" ? input : input.url;
    if (url === SITE_SCHEDULE) {
      scheduleFetches.count++;
      return new Response(scheduleJs(schedule), { status: 200 });
    }
    pushes.push({ url, method: init.method, headers: init.headers, body: init.body });
    return new Response(null, { status: pushStatus[url] || 201 });
  };
  return { pushes, scheduleFetches };
}

export function env(kv = new MemoryKV(), extra = {}) {
  return Object.assign({ PUSH: kv, ADMIN_TOKEN: "test-admin-token-123" }, extra);
}

export function req(path, { method = "GET", body, origin, headers = {} } = {}) {
  const h = new Headers(headers);
  if (origin) h.set("Origin", origin);
  if (body !== undefined) h.set("Content-Type", "application/json");
  return new Request("https://cisuw-push.example.workers.dev" + path, {
    method,
    headers: h,
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
  });
}

export function subscription(n) {
  return { endpoint: "https://push.example.com/send/" + n, keys: { p256dh: "p" + n, auth: "a" + n } };
}

export async function sha256hex(text) {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(d)).map((x) => x.toString(16).padStart(2, "0")).join("");
}

// Runs the cron handler the way Cloudflare does and waits for the work it hands to waitUntil.
export async function runCron(worker, e, isoUtc) {
  const waits = [];
  await worker.scheduled({ scheduledTime: Date.parse(isoUtc) }, e, { waitUntil: (p) => waits.push(p) });
  return (await Promise.all(waits))[0];
}

export function b64uDecode(str) {
  const p = str.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((str.length + 3) % 4);
  return Uint8Array.from(atob(p), (c) => c.charCodeAt(0));
}
