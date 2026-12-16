/**
 * Single-flight lease and per-post send claims.
 *
 * Cron Triggers can start a second invocation while one is still running
 * (a duplicate dispatch, or a retry). Workers KV is eventually consistent and
 * has no compare-and-swap, so two of those invocations can both read an empty
 * send log and both deliver. This object is the lock: requests to one id are
 * serialized, and its storage is strongly consistent.
 *
 * One instance ("cron") coordinates the whole bot. Send claims live here for
 * two days; KV keeps a mirror so the existing `sent:<post>` keys stay readable.
 */
import { DurableObject } from "cloudflare:workers";
import type { Env } from "./env";

export const RUN_LOCK_NAME = "cron";
/** Long enough that a crashed run's lease expires before the next cron is blocked for good. */
export const RUN_LEASE_MS = 4 * 60 * 1000;
/** Claims older than this are dropped. Delivery retries give up after 60 minutes. */
const CLAIM_TTL_MS = 2 * 24 * 60 * 60 * 1000;
/**
 * How long a processed Telegram update_id is remembered. Telegram retries a
 * webhook that was slow or non-200 for about a day; two days covers that
 * window with margin. KV can't compare-and-swap, so the claim lives here.
 */
export const UPDATE_DEDUPE_TTL_MS = 2 * 24 * 60 * 60 * 1000;

interface Lease {
  token: string;
  until: number;
}

interface SendRecord {
  /** Last time this post's claim was touched (ms). */
  at: number;
  chats: Record<string, string>;
}

export interface RunLock {
  tryAcquire(now: number, ttlMs: number): Promise<string | null>;
  release(token: string): Promise<void>;
  claim(postId: string, chatIds: string[], prior: Record<string, string>, now: number): Promise<string[]>;
  record(postId: string, updates: Record<string, string | null>, now: number): Promise<void>;
  getLog(postId: string): Promise<Record<string, string>>;
  heartbeat(): Promise<number>;
  markHeartbeat(now: number): Promise<void>;
  /** True when this caller is the first to process `updateId` inside the TTL. */
  claimUpdate(updateId: number, now: number): Promise<boolean>;
  /** Drop a claim so a failed attempt can be retried. */
  releaseUpdate(updateId: number): Promise<void>;
  reset(): Promise<void>;
  stateGet(key: string, now: number): Promise<StateEntry | null>;
  statePut(key: string, entry: StateEntry): Promise<void>;
  stateList(prefix: string, now: number): Promise<{ name: string; metadata: unknown }[]>;
  stateImported(flag: string): Promise<boolean>;
  stateImport(flag: string, entries: { name: string; entry: StateEntry }[]): Promise<void>;
  stats(now: number, ttls: StatsTtls): Promise<ActivityStats>;
}

/**
 * Bot state formerly kept in Workers KV (meta, subscribers, analysis, quota
 * and alert markers...). DO storage writes do not count against KV's
 * 1,000/day free write limit. `value: null` is a tombstone: the key was
 * deleted here, so the legacy KV copy must not be read again.
 */
export interface StateEntry {
  value: string | null;
  metadata?: unknown;
  /** ms; absent = no expiry. */
  expiresAt?: number;
}

const stateKey = (key: string) => `kv:${key}`;

/** How long a deleted key's tombstone is kept (longer than any legacy KV TTL). */
export const TOMBSTONE_TTL_MS = 31 * 24 * 60 * 60 * 1000;

/** Counts in the last 24 hours, 7 days and 30 days. */
export interface Windowed {
  d1: number;
  d7: number;
  d30: number;
}

/** TTLs the stats need to turn an expiry back into a write time. */
export interface StatsTtls {
  sentMs: number;
  analysisMs: number;
  tombstoneMs: number;
}

/**
 * Activity for the admin /stats command, computed inside the object in one
 * call so the webhook stays within its subrequest budget. Times are
 * recovered from each entry's expiry minus its TTL.
 */
export interface ActivityStats {
  /** New subscribers (only those that carry `since` in their metadata). */
  joined: Windowed;
  /** Subscriber keys deleted: /stop, bot removed, or a blocked chat. */
  left: Windowed;
  /** Posts whose send log was written. */
  posts: Windowed;
  /** Delivery outcomes over the last 30 days, by status. */
  deliveries: Record<string, number>;
  /** Posts analyzed in the last 7 days, by impact ("none" when untagged). */
  impact: Record<string, number>;
  /** Posts analyzed in the last 7 days, by translator. */
  providers: Record<string, number>;
  /** Gemini models whose free daily quota is used up right now. */
  quotaExhausted: string[];
  /** Last successful run (ms), 0 if none. */
  heartbeat: number;
}

const DAY_MS = 24 * 60 * 60 * 1000;

function bump(w: Windowed, at: number, now: number): void {
  const age = now - at;
  if (age < 0 || age > 30 * DAY_MS) return;
  w.d30 += 1;
  if (age <= 7 * DAY_MS) w.d7 += 1;
  if (age <= DAY_MS) w.d1 += 1;
}

const windowed = (): Windowed => ({ d1: 0, d7: 0, d30: 0 });

function parse<T>(value: string | null): T | null {
  if (value === null) return null;
  try {
    return JSON.parse(value) as T;
  } catch {
    return null;
  }
}

const sentKey = (postId: string) => `sent:${postId}`;

export class Coordinator extends DurableObject<Env> implements RunLock {
  async tryAcquire(now: number, ttlMs: number): Promise<string | null> {
    await this.prune(now);
    const lease = await this.ctx.storage.get<Lease>("lease");
    if (lease && lease.until > now) return null;
    const token = crypto.randomUUID();
    await this.ctx.storage.put("lease", { token, until: now + ttlMs } satisfies Lease);
    return token;
  }

  async release(token: string): Promise<void> {
    const lease = await this.ctx.storage.get<Lease>("lease");
    if (lease?.token === token) await this.ctx.storage.delete("lease");
  }

  /**
   * Chats this caller may send to. `prior` is the KV mirror (imported on
   * first use so a deploy doesn't resend posts KV already recorded).
   * Entries already present — including "sending" — are not returned.
   */
  async claim(
    postId: string,
    chatIds: string[],
    prior: Record<string, string>,
    now: number,
  ): Promise<string[]> {
    const key = sentKey(postId);
    return this.ctx.storage.transaction(async (txn) => {
      const current = (await txn.get<SendRecord>(key)) ?? { at: now, chats: {} };
      const chats = { ...prior, ...current.chats };
      const todo = [...new Set(chatIds)].filter((id) => id && !chats[id]);
      if (!todo.length) {
        if (!Object.keys(current.chats).length && Object.keys(prior).length) {
          await txn.put(key, { at: now, chats } satisfies SendRecord);
        }
        return [];
      }
      for (const id of todo) chats[id] = "sending";
      await txn.put(key, { at: now, chats } satisfies SendRecord);
      return todo;
    });
  }

  /** `null` releases a chat so a later run can send it. Anything else is final. */
  async record(postId: string, updates: Record<string, string | null>, now: number): Promise<void> {
    const key = sentKey(postId);
    await this.ctx.storage.transaction(async (txn) => {
      const current = (await txn.get<SendRecord>(key)) ?? { at: now, chats: {} };
      const chats = { ...current.chats };
      for (const [id, status] of Object.entries(updates)) {
        if (status === null || status === "") delete chats[id];
        else chats[id] = status;
      }
      await txn.put(key, { at: now, chats } satisfies SendRecord);
    });
  }

  async getLog(postId: string): Promise<Record<string, string>> {
    return (await this.ctx.storage.get<SendRecord>(sentKey(postId)))?.chats ?? {};
  }

  async heartbeat(): Promise<number> {
    return (await this.ctx.storage.get<number>("heartbeat")) ?? 0;
  }

  async markHeartbeat(now: number): Promise<void> {
    await this.ctx.storage.put("heartbeat", now);
  }

  async claimUpdate(updateId: number, now: number): Promise<boolean> {
    const key = `upd:${updateId}`;
    return this.ctx.storage.transaction(async (txn) => {
      const at = await txn.get<number>(key);
      if (at !== undefined && now - at < UPDATE_DEDUPE_TTL_MS) return false;
      await txn.put(key, now);
      return true;
    });
  }

  async releaseUpdate(updateId: number): Promise<void> {
    await this.ctx.storage.delete(`upd:${updateId}`);
  }

  async stateGet(key: string, now: number): Promise<StateEntry | null> {
    const entry = await this.ctx.storage.get<StateEntry>(stateKey(key));
    if (!entry) return null;
    if (entry.expiresAt !== undefined && entry.expiresAt <= now) return { value: null };
    return entry;
  }

  async statePut(key: string, entry: StateEntry): Promise<void> {
    await this.ctx.storage.put(stateKey(key), entry);
  }

  async stateList(prefix: string, now: number): Promise<{ name: string; metadata: unknown }[]> {
    const rows = await this.ctx.storage.list<StateEntry>({ prefix: stateKey(prefix) });
    const out: { name: string; metadata: unknown }[] = [];
    for (const [k, e] of rows) {
      if (e.value === null || (e.expiresAt !== undefined && e.expiresAt <= now)) continue;
      out.push({ name: k.slice(3), metadata: e.metadata });
    }
    return out;
  }

  async stateImported(flag: string): Promise<boolean> {
    return (await this.ctx.storage.get(`imported:${flag}`)) === true;
  }

  /** One-time import of legacy KV keys. Never overwrites a key (or tombstone) already here. */
  async stateImport(flag: string, entries: { name: string; entry: StateEntry }[]): Promise<void> {
    await this.ctx.storage.transaction(async (txn) => {
      if ((await txn.get(`imported:${flag}`)) === true) return;
      for (const { name, entry } of entries) {
        if ((await txn.get(stateKey(name))) === undefined) await txn.put(stateKey(name), entry);
      }
      await txn.put(`imported:${flag}`, true);
    });
  }

  async stats(now: number, ttls: StatsTtls): Promise<ActivityStats> {
    const out: ActivityStats = {
      joined: windowed(),
      left: windowed(),
      posts: windowed(),
      deliveries: {},
      impact: {},
      providers: {},
      quotaExhausted: [],
      heartbeat: await this.heartbeat(),
    };
    const live = (e: StateEntry) => e.expiresAt === undefined || e.expiresAt > now;

    for (const [, e] of await this.ctx.storage.list<StateEntry>({ prefix: stateKey("sub:") })) {
      if (e.value === null) {
        if (e.expiresAt !== undefined && live(e)) bump(out.left, e.expiresAt - ttls.tombstoneMs, now);
        continue;
      }
      const since = (e.metadata as { since?: unknown } | undefined)?.since;
      if (typeof since === "number") bump(out.joined, since, now);
    }

    for (const [, e] of await this.ctx.storage.list<StateEntry>({ prefix: stateKey("sent:") })) {
      if (e.expiresAt === undefined || !live(e)) continue;
      const at = e.expiresAt - ttls.sentMs;
      bump(out.posts, at, now);
      if (now - at > 30 * DAY_MS) continue;
      for (const status of Object.values(parse<Record<string, string>>(e.value) ?? {})) {
        out.deliveries[status] = (out.deliveries[status] ?? 0) + 1;
      }
    }

    for (const [, e] of await this.ctx.storage.list<StateEntry>({ prefix: stateKey("analysis:") })) {
      if (e.expiresAt === undefined || !live(e)) continue;
      if (now - (e.expiresAt - ttls.analysisMs) > 7 * DAY_MS) continue;
      const a = parse<{ impact?: string | null; provider?: string }>(e.value);
      if (!a) continue;
      const impact = a.impact || "none";
      const provider = a.provider || "failed";
      out.impact[impact] = (out.impact[impact] ?? 0) + 1;
      out.providers[provider] = (out.providers[provider] ?? 0) + 1;
    }

    for (const [k, e] of await this.ctx.storage.list<StateEntry>({ prefix: stateKey("gemini-quota:") })) {
      if (e.value !== null && live(e)) out.quotaExhausted.push(k.slice(stateKey("gemini-quota:").length));
    }
    return out;
  }

  /** Test helper. Wipes the lease, claims and heartbeat. */
  async reset(): Promise<void> {
    await this.ctx.storage.deleteAll();
  }

  private async prune(now: number): Promise<void> {
    try {
      const stale: string[] = [];
      const claims = await this.ctx.storage.list<SendRecord>({ prefix: "sent:" });
      const claimCutoff = now - CLAIM_TTL_MS;
      for (const [key, value] of claims) if ((value?.at ?? 0) < claimCutoff) stale.push(key);
      const updates = await this.ctx.storage.list<number>({ prefix: "upd:" });
      const updateCutoff = now - UPDATE_DEDUPE_TTL_MS;
      for (const [key, at] of updates) if ((at ?? 0) < updateCutoff) stale.push(key);
      const state = await this.ctx.storage.list<StateEntry>({ prefix: "kv:" });
      for (const [key, e] of state) if (e?.expiresAt !== undefined && e.expiresAt <= now) stale.push(key);
      if (stale.length) await this.ctx.storage.delete(stale);
    } catch (err) {
      console.warn("Coordinator prune failed:", err instanceof Error ? err.message : String(err));
    }
  }
}
