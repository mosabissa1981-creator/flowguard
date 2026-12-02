import "server-only";

import { put } from "@vercel/blob";
import { promises as fs } from "node:fs";
import path from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";

/**
 * Tiny key/value persistence for FlowGuard state, built to stay inside free tiers.
 *
 * Backends (first that is configured wins):
 *  1. "redis"  – Upstash Redis REST (KV_REST_API_URL/TOKEN, STORAGE_KV_REST_API_URL/TOKEN, UPSTASH_REDIS_REST_URL/TOKEN or any *_KV_REST_API_URL pair, set by the
 *                Vercel Marketplace Upstash integration). Durable, global. All hot state lives here.
 *  2. "local"  – SHADOW_LOCAL_DIR (local tests).
 *  3. "blob"   – Vercel Blob "lite": NO list()/head() ever. Reads fetch the blob by its known URL (a simple op),
 *                at most every BLOB_READ_GAP_MS per key per instance. Only tier "rare" values are written
 *                (logged picks, watches, study snapshots), write-on-change, with a hard per-instance daily
 *                write cap (BLOB_WRITES_PER_DAY, default 25). Hot state stays in memory.
 *  4. "memory" – per instance only.
 *
 * Every read is served from an in-memory copy first (maxAgeMs). Writes are skipped when the JSON is unchanged.
 * Values > 1 KB are gzip+base64 encoded in Redis (bandwidth: free tier is 10 GB/month). Reads accept both forms, so
 * values written before this threshold changed (plain JSON) stay readable, and older code reads the gz: form too.
 */

export type KvTier = "hot" | "rare";
export type KvBackend = "redis" | "local" | "blob" | "memory";

type MemEntry = { at: number; value: unknown; json: string | null; persistedJson: string | null; lastWriteAt: number; lastReadAt: number };

const mem = new Map<string, MemEntry>();
const DEFAULT_MAX_AGE_MS = 15_000;
const BLOB_READ_GAP_MS = 5 * 60_000;
/** Was 32 KB; 1 KB cuts the many 2–32 KB paper / lane-book / study docs ~4–6x on every read and write. */
const GZIP_OVER = 1024;

function env(name: string): string {
  return process.env[name]?.trim() ?? "";
}

/** Upstash REST creds: explicit names first, then any custom-prefixed Marketplace pair (e.g. STORAGE_KV_REST_API_URL). */
function redisConf(): { url: string; token: string } | null {
  const pairs: Array<[string, string]> = [
    ["KV_REST_API_URL", "KV_REST_API_TOKEN"],
    ["STORAGE_KV_REST_API_URL", "STORAGE_KV_REST_API_TOKEN"],
    ["UPSTASH_REDIS_REST_URL", "UPSTASH_REDIS_REST_TOKEN"],
  ];
  for (const k of Object.keys(process.env).sort()) {
    const m = /^(.+_)KV_REST_API_URL$/.exec(k);
    if (m) pairs.push([k, `${m[1]}KV_REST_API_TOKEN`]);
    const u = /^(.+_)REDIS_REST_URL$/.exec(k);
    if (u) pairs.push([k, `${u[1]}REDIS_REST_TOKEN`]);
  }
  for (const [uk, tk] of pairs) {
    const url = env(uk);
    const token = env(tk);
    if (url && token && /^https:\/\//.test(url)) return { url: url.replace(/\/$/, ""), token };
  }
  return null;
}

/** Name (never value) of the env var pair in use, for diag. */
export function kvCredSource(): string | null {
  const c = redisConf();
  if (!c) return null;
  for (const k of Object.keys(process.env)) if (env(k).replace(/\/$/, "") === c.url && /REST/.test(k)) return k;
  return "unknown";
}

function blobToken(): string {
  return env("BLOB_READ_WRITE_TOKEN");
}

export function kvBackend(): KvBackend {
  if (redisConf()) return "redis";
  if (env("SHADOW_LOCAL_DIR")) return "local";
  if (blobToken()) return "blob";
  return "memory";
}

// ---------------------------------------------------------------------------
// Daily op accounting + guards (per instance; Redis also keeps a global sampled counter).
// ---------------------------------------------------------------------------
type OpDay = { day: string; redisCmds: number; redisErrors: number; blobReads: number; blobWrites: number; blobSkipped: number; reported: number; redisCapWarned?: boolean };
let ops: OpDay = { day: "", redisCmds: 0, redisErrors: 0, blobReads: 0, blobWrites: 0, blobSkipped: 0, reported: 0 };
let redisFailUntil = 0;
let lastRedisError = "";
let lastRedisErrorAt = 0;
let redisConsecutiveErrors = 0;
let blobDownUntil = 0;
let lastBlobError = "";

function utcDay(): string {
  return new Date().toISOString().slice(0, 10);
}

// Sampled bandwidth meter: approximate bytes sent + received per key family, flushed with the sampled op counter (no extra
// round trips) into one hash per UTC day, so the next quota scare can be read instead of estimated (kvHealth / admin diag).
const BYTES_KEY = (day: string) => `flowguard/ops/redis-bytes-${day}`;
let famBytes = new Map<string, number>();

/** "flowguard/tape/2026-12-01/b07.json" → "flowguard/tape/D/bN.json"; "spread:q:NVDA261224C00180000" → "spread:q:X". */
function keyFamily(key: string): string {
  return key
    .replace(/\d{4}-\d{2}-\d{2}/g, "D")
    .replace(/[A-Z.]{1,6}\d{6}[CP]\d{8}/g, "X")
    .replace(/grok-gex-dex-rows-D-[A-Z.]+/g, "grok-gex-dex-rows-D-T")
    .replace(/\d+/g, "N")
    .slice(0, 80);
}

function meterBytes(commands: (string | number)[][], results: unknown[] | null) {
  try {
    commands.forEach((c, i) => {
      const key = typeof c[1] === "string" ? c[1] : "";
      if (!key || key.startsWith("flowguard/ops/")) return;
      let n = 0;
      for (const a of c) n += String(a).length;
      const r = results?.[i];
      if (typeof r === "string") n += r.length;
      else if (Array.isArray(r)) for (const x of r) n += String(x).length;
      const f = keyFamily(key);
      famBytes.set(f, (famBytes.get(f) ?? 0) + n);
    });
  } catch {
    /* metering must never break a read/write */
  }
}

function opDay(): OpDay {
  const d = utcDay();
  if (ops.day !== d) ops = { day: d, redisCmds: 0, redisErrors: 0, blobReads: 0, blobWrites: 0, blobSkipped: 0, reported: 0 };
  return ops;
}

function capNum(name: string, dflt: number): number {
  const raw = env(name);
  const v = Number(raw);
  return raw && Number.isFinite(v) && v >= 0 ? v : dflt;
}
const blobWriteCap = () => capNum("BLOB_WRITES_PER_DAY", 25);
const blobReadCap = () => capNum("BLOB_READS_PER_DAY", 300);
const redisCmdCap = () => capNum("REDIS_CMDS_PER_INSTANCE_DAY", 8000);

/** True when state survives across instances/cold starts (Redis healthy, or local dir). */
export function kvDurable(): boolean {
  const b = kvBackend();
  if (b === "local") return true;
  if (b !== "redis") return false;
  return Date.now() >= redisFailUntil && opDay().redisCmds < redisCmdCap();
}

export function kvStats() {
  const o = opDay();
  return {
    backend: kvBackend(),
    credEnv: kvCredSource(),
    durable: kvDurable(),
    instanceOpsToday: { ...o, reported: undefined },
    caps: { blobWritesPerDay: blobWriteCap(), blobReadsPerDay: blobReadCap(), redisCmdsPerInstanceDay: redisCmdCap() },
    redisError: Date.now() < redisFailUntil ? lastRedisError : null,
    lastRedisError: lastRedisError ? { message: lastRedisError, at: new Date(lastRedisErrorAt).toISOString(), consecutive: redisConsecutiveErrors } : null,
    blobError: lastBlobError || null,
    blobDown: Date.now() < blobDownUntil,
  };
}

// ---------------------------------------------------------------------------
// Redis REST
// ---------------------------------------------------------------------------
async function redis(commands: (string | number)[][]): Promise<unknown[] | null> {
  const conf = redisConf();
  if (!conf || Date.now() < redisFailUntil) return null;
  const o = opDay();
  if (o.redisCmds + commands.length > redisCmdCap()) {
    if (!o.redisCapWarned) {
      o.redisCapWarned = true;
      console.warn(`[kv] Redis per-instance daily command cap reached (${redisCmdCap()}); memory only until UTC midnight.`);
    }
    return null;
  }
  o.redisCmds += commands.length;
  // Sampled global counter (one extra command per 100).
  const sample = Math.floor(o.redisCmds / 100) > o.reported;
  let batch: (string | number)[][] = commands;
  if (sample) {
    o.reported = Math.floor(o.redisCmds / 100);
    batch = [...commands, ["INCRBY", `flowguard/ops/redis-${o.day}`, 100], ["EXPIRE", `flowguard/ops/redis-${o.day}`, 3 * 86400]];
    // Byte meter: top families only (bounded extra commands per 100).
    const sorted = [...famBytes.entries()].sort((a, b) => b[1] - a[1]);
    const top = sorted.slice(0, 8);
    famBytes = new Map(sorted.slice(8)); // the rest waits for the next flush
    if (top.length) {
      for (const [f, n] of top) batch.push(["HINCRBY", BYTES_KEY(o.day), f, n]);
      batch.push(["EXPIRE", BYTES_KEY(o.day), 10 * 86400]);
    }
  }
  const body = JSON.stringify(batch);
  // Large tape buckets: allow more time than tiny GET/SET round trips.
  const timeoutMs = Math.min(12_000, 4000 + Math.ceil(body.length / 100_000) * 1000);
  try {
    const res = await fetch(`${conf.url}/pipeline`, {
      method: "POST",
      headers: { Authorization: `Bearer ${conf.token}`, "Content-Type": "application/json" },
      body,
      cache: "no-store",
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw Object.assign(new Error(`HTTP ${res.status}`), { status: res.status });
    const out = (await res.json()) as { result?: unknown; error?: string }[];
    const err = out.find((r) => r.error);
    if (err) throw new Error(String(err.error).slice(0, 160));
    redisConsecutiveErrors = 0;
    const results = out.slice(0, commands.length).map((r) => r.result);
    meterBytes(commands, results);
    return results;
  } catch (e) {
    o.redisErrors += 1;
    redisConsecutiveErrors += 1;
    lastRedisError = (e instanceof Error ? e.message : String(e)).slice(0, 200);
    lastRedisErrorAt = Date.now();
    const status = (e as { status?: number }).status ?? 0;
    // One slow/failed call (timeout, blip) must not flip the whole instance to "not durable" (which pauses
    // LLM features); back off only on auth/rate-limit errors or a run of failures.
    if (status === 401 || status === 403 || status === 429 || redisConsecutiveErrors >= 3) redisFailUntil = Date.now() + 30_000;
    console.error(`[kv] redis error (${redisConsecutiveErrors} in a row, ${body.length}B, ${timeoutMs}ms timeout): ${lastRedisError}`);
    return null;
  }
}

function encode(json: string): string {
  if (json.length <= GZIP_OVER) return json;
  const gz = `gz:${gzipSync(json).toString("base64")}`;
  return gz.length < json.length ? gz : json;
}

function decode(raw: string): unknown {
  const text = raw.startsWith("gz:") ? gunzipSync(Buffer.from(raw.slice(3), "base64")).toString("utf8") : raw;
  return JSON.parse(text);
}

// ---------------------------------------------------------------------------
// Blob lite (no list/head; known-URL reads)
// ---------------------------------------------------------------------------
function blobUrl(key: string): string | null {
  const token = blobToken();
  const storeId = token.split("_")[3] ?? "";
  return storeId ? `https://${storeId}.private.blob.vercel-storage.com/${key}` : null;
}

function noteBlobError(e: unknown) {
  lastBlobError = (e instanceof Error ? e.message : String(e)).slice(0, 200);
  // Suspended / over quota: stop touching Blob for 6 h on this instance (failed calls can still count).
  if (/suspend|quota|limit|forbidden|403/i.test(lastBlobError)) blobDownUntil = Date.now() + 6 * 3600_000;
  console.error(`[kv] blob error: ${lastBlobError}`);
}

async function blobRead(key: string): Promise<{ found: boolean; value: unknown } | null> {
  const url = blobUrl(key);
  if (!url || Date.now() < blobDownUntil) return null;
  const o = opDay();
  if (o.blobReads >= blobReadCap()) return null;
  o.blobReads += 1;
  try {
    const res = await fetch(url, { headers: { Authorization: `Bearer ${blobToken()}` }, cache: "no-store", signal: AbortSignal.timeout(5000) });
    if (res.status === 404) return { found: false, value: null };
    if (!res.ok) throw new Error(`blob GET HTTP ${res.status}`);
    return { found: true, value: await res.json() };
  } catch (e) {
    noteBlobError(e);
    return null;
  }
}

async function blobWrite(key: string, json: string): Promise<boolean> {
  if (!blobToken() || Date.now() < blobDownUntil) return false;
  const o = opDay();
  if (o.blobWrites >= blobWriteCap()) {
    o.blobSkipped += 1;
    if (o.blobSkipped === 1) console.warn(`[kv] Blob daily write cap reached (${blobWriteCap()}); skipping writes until UTC midnight.`);
    return false;
  }
  o.blobWrites += 1;
  try {
    await put(key, json, { access: "private", contentType: "application/json", addRandomSuffix: false, allowOverwrite: true, cacheControlMaxAge: 60 });
    return true;
  } catch (e) {
    noteBlobError(e);
    return false;
  }
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------
function localFile(key: string): string {
  return path.join(env("SHADOW_LOCAL_DIR"), key.replace(/[\\/]/g, "__"));
}

/**
 * Read a JSON value. Served from memory when younger than maxAgeMs (default 15 s).
 * `blobFallback` (Redis mode): on a Redis miss, try the legacy Blob object once per instance and copy it in.
 */
export async function kvGet<T>(key: string, opts: { maxAgeMs?: number; fresh?: boolean; blobFallback?: boolean } = {}): Promise<T | null> {
  const now = Date.now();
  const hit = mem.get(key);
  const maxAge = opts.fresh ? 0 : (opts.maxAgeMs ?? DEFAULT_MAX_AGE_MS);
  if (hit && now - hit.lastReadAt < maxAge) return (hit.value as T) ?? null;
  const backend = kvBackend();
  const keep = (value: unknown, json: string | null) => {
    mem.set(key, { at: now, value, json, persistedJson: json, lastWriteAt: hit?.lastWriteAt ?? 0, lastReadAt: now });
    return (value as T) ?? null;
  };
  if (backend === "redis") {
    const out = await redis([["GET", key]]);
    if (!out) {
      if (hit) hit.lastReadAt = now; // back off; serve memory
      return (hit?.value as T) ?? null;
    }
    const raw = out[0];
    if (typeof raw === "string") {
      try {
        const value = decode(raw);
        return keep(value, JSON.stringify(value));
      } catch {
        return (hit?.value as T) ?? null;
      }
    }
    if (hit && hit.persistedJson === null && hit.json !== null) {
      // Written locally but not yet persisted (Redis was down): keep it.
      hit.lastReadAt = now;
      return hit.value as T;
    }
    if (opts.blobFallback && blobToken() && !hit) {
      const legacy = await blobRead(key);
      if (legacy?.found) {
        await kvSet(key, legacy.value, { tier: "rare" });
        return (legacy.value as T) ?? null;
      }
    }
    return keep(hit?.value ?? null, hit?.json ?? null);
  }
  if (backend === "local") {
    try {
      const value = JSON.parse(await fs.readFile(localFile(key), "utf8"));
      return keep(value, JSON.stringify(value));
    } catch {
      return (hit?.value as T) ?? null;
    }
  }
  if (backend === "blob") {
    // Known-URL read at most every BLOB_READ_GAP_MS per key per instance; never list/head.
    if (hit && now - hit.lastReadAt < Math.max(maxAge, BLOB_READ_GAP_MS)) return (hit.value as T) ?? null;
    const r = await blobRead(key);
    if (!r) {
      if (hit) hit.lastReadAt = now;
      else mem.set(key, { at: now, value: null, json: null, persistedJson: null, lastWriteAt: 0, lastReadAt: now });
      return (hit?.value as T) ?? null;
    }
    if (!r.found) return keep(hit?.value ?? null, hit?.json ?? null);
    // Prefer a newer local write that has not reached Blob.
    if (hit && hit.json !== hit.persistedJson && hit.at > now - BLOB_READ_GAP_MS) {
      hit.lastReadAt = now;
      return hit.value as T;
    }
    return keep(r.value, JSON.stringify(r.value));
  }
  return (hit?.value as T) ?? null;
}

/** Read many keys in pipelined batches (Redis); other backends fall back to kvGet. Always fresh. */
export async function kvGetMany<T>(keys: string[], batchSize = 8): Promise<Array<T | null>> {
  if (kvBackend() !== "redis") return Promise.all(keys.map((k) => kvGet<T>(k, { fresh: true })));
  const out: Array<T | null> = new Array(keys.length).fill(null);
  for (let i = 0; i < keys.length; i += batchSize) {
    const slice = keys.slice(i, i + batchSize);
    const res = await redis(slice.map((k) => ["GET", k]));
    slice.forEach((k, j) => {
      const now = Date.now();
      const hit = mem.get(k);
      const raw = res?.[j];
      if (typeof raw === "string") {
        try {
          const value = decode(raw);
          const json = JSON.stringify(value);
          mem.set(k, { at: now, value, json, persistedJson: json, lastWriteAt: hit?.lastWriteAt ?? 0, lastReadAt: now });
          out[i + j] = value as T;
          return;
        } catch {
          /* fall through */
        }
      }
      out[i + j] = (hit?.value as T) ?? null;
    });
  }
  return out;
}

/**
 * Write a JSON value. Memory is updated immediately; the backend only when the JSON changed and
 * (optionally) at most every minGapMs. Blob mode persists tier "rare" only. Returns true when persisted.
 */
export async function kvSet(key: string, value: unknown, opts: { tier?: KvTier; ttlSec?: number; minGapMs?: number } = {}): Promise<boolean> {
  const now = Date.now();
  const json = JSON.stringify(value);
  const prev = mem.get(key);
  const entry: MemEntry = {
    at: now,
    value,
    json,
    persistedJson: prev?.persistedJson ?? null,
    lastWriteAt: prev?.lastWriteAt ?? 0,
    lastReadAt: now,
  };
  mem.set(key, entry);
  if (entry.persistedJson === json) return true; // unchanged
  if (opts.minGapMs && now - entry.lastWriteAt < opts.minGapMs) return false; // throttled; memory holds it
  const backend = kvBackend();
  let ok = false;
  if (backend === "redis") {
    const cmd: (string | number)[] = ["SET", key, encode(json)];
    if (opts.ttlSec) cmd.push("EX", Math.round(opts.ttlSec));
    ok = (await redis([cmd])) != null;
  } else if (backend === "local") {
    try {
      await fs.mkdir(env("SHADOW_LOCAL_DIR"), { recursive: true });
      await fs.writeFile(localFile(key), json);
      ok = true;
    } catch {
      ok = false;
    }
  } else if (backend === "blob") {
    if ((opts.tier ?? "hot") === "rare") ok = await blobWrite(key, json);
  }
  if (ok) {
    entry.persistedJson = json;
    entry.lastWriteAt = now;
  }
  return ok;
}

/** Atomic float counter (Redis); memory elsewhere. Returns the new total. */
export async function kvIncrFloat(key: string, by: number, ttlSec: number): Promise<number> {
  if (kvBackend() === "redis") {
    const out = await redis([["INCRBYFLOAT", key, by], ["EXPIRE", key, ttlSec]]);
    if (out) {
      const v = Number(out[0]);
      mem.set(key, { at: Date.now(), value: v, json: String(v), persistedJson: String(v), lastWriteAt: Date.now(), lastReadAt: Date.now() });
      return v;
    }
  }
  const cur = Number(mem.get(key)?.value ?? 0) + by;
  mem.set(key, { at: Date.now(), value: cur, json: String(cur), persistedJson: null, lastWriteAt: 0, lastReadAt: Date.now() });
  if (kvBackend() === "local") await kvSet(key, cur);
  return cur;
}

export async function kvGetNumber(key: string, maxAgeMs = 10_000): Promise<number> {
  const v = await kvGet<number | string>(key, { maxAgeMs });
  const n = Number(v ?? 0);
  return Number.isFinite(n) ? n : 0;
}

/** SET NX EX lock (Redis). Without Redis there is no cross-instance lock: returns true. */
export async function kvSetNx(key: string, value: string, ttlSec: number): Promise<boolean> {
  if (kvBackend() !== "redis") return true;
  const out = await redis([["SET", key, value, "NX", "EX", Math.max(1, Math.round(ttlSec))]]);
  if (!out) return true; // Redis down: do not block work (each instance falls back to memory)
  return out[0] === "OK";
}

export async function kvDel(key: string): Promise<void> {
  mem.delete(key);
  if (kvBackend() === "redis") await redis([["DEL", key]]);
}

/** Admin diagnostic: set+get round trip on the active backend (no secrets). */
export async function kvHealth() {
  const t0 = Date.now();
  const key = "flowguard/health-check";
  const stamp = new Date().toISOString();
  mem.delete(key);
  const wrote = await kvSet(key, { stamp }, { tier: "hot", ttlSec: 3600 });
  mem.delete(key);
  const back = kvBackend() === "blob" ? null : await kvGet<{ stamp?: string }>(key, { fresh: true });
  let globalRedisOpsToday: number | null = null;
  let globalRedisBytesToday: Record<string, number> | null = null;
  if (kvBackend() === "redis") {
    const out = await redis([["GET", `flowguard/ops/redis-${utcDay()}`]]);
    globalRedisOpsToday = out ? Number(out[0] ?? 0) : null;
    globalRedisBytesToday = await kvHgetAll(BYTES_KEY(utcDay())).catch(() => null);
  }
  return {
    ...kvStats(),
    roundTrip: kvBackend() === "blob" ? "skipped (blob lite never writes hot keys)" : wrote && back?.stamp === stamp ? "ok" : "failed",
    globalRedisOpsToday,
    /** Sampled approx. bytes by key family today (flushed every 100 commands per instance; unflushed tails are lost, so a floor). */
    globalRedisBytesToday,
    ms: Date.now() - t0,
  };
}

/** Admin diagnostic for the legacy Blob store: one known-URL GET (simple op) + optional one put. */
export async function blobProbe(opts: { write?: boolean } = {}) {
  const key = "flowguard/shadow/puts-book.json";
  const savedDown = blobDownUntil;
  blobDownUntil = 0;
  const read = await blobRead(key);
  let write: string = "skipped";
  if (opts.write) write = (await blobWrite("flowguard/health-probe.json", JSON.stringify({ at: new Date().toISOString() }))) ? "ok" : `error: ${lastBlobError}`;
  if (!read && !blobDownUntil) blobDownUntil = savedDown;
  return { read: read ? (read.found ? "ok (found)" : "ok (404)") : `error: ${lastBlobError}`, write };
}

/** Hash counters (UW usage meter). Memory-only when Redis is not configured. */
const memHash = new Map<string, Record<string, number>>();
export async function kvHincrMany(key: string, deltas: Record<string, number>, ttlSec: number): Promise<boolean> {
  const entries = Object.entries(deltas).filter(([, n]) => n);
  if (entries.length === 0) return true;
  if (kvBackend() !== "redis") {
    const h = memHash.get(key) ?? {};
    for (const [f, n] of entries) h[f] = (h[f] ?? 0) + n;
    memHash.set(key, h);
    return true;
  }
  const cmds: (string | number)[][] = entries.map(([f, n]) => ["HINCRBY", key, f, n]);
  cmds.push(["EXPIRE", key, ttlSec]);
  return (await redis(cmds)) != null;
}

export async function kvHgetAll(key: string): Promise<Record<string, number>> {
  if (kvBackend() !== "redis") return { ...(memHash.get(key) ?? {}) };
  const out = await redis([["HGETALL", key]]);
  const arr = (out?.[0] as string[] | null) ?? [];
  const res: Record<string, number> = {};
  for (let i = 0; i + 1 < arr.length; i += 2) res[arr[i]] = Number(arr[i + 1]) || 0;
  return res;
}
