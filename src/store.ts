/**
 * Bot state. Stored in the Coordinator Durable Object through a KV-shaped
 * adapter (do-kv.ts); legacy Workers KV keys are only read, never written.
 *
 * Keys:
 *   meta                    cursor (lastSeen, sentAhead), posts in progress,
 *                           heartbeat, source-failure counter, menu fingerprint
 *   sub:<chatId>            one key per subscriber; forum topic, join time and
 *                           /settings in metadata
 *   recent-posts            the last sent posts, for /last
 *   sent:<postId>           mirror of the send claim in the Coordinator
 *                           Durable Object: { chatId: status }. The object
 *                           is what makes a send exactly-once; this key is
 *                           written once per post per run for operators and
 *                           for a deploy that still has claims only in KV.
 *                           Expires after 30 days.
 *   analysis:<postId>       cached translation + tags, so a resumed post is
 *                           sent with the exact same text. Expires after 7 days.
 *   gemini-quota:<model>    exists while that model's daily free quota is used
 *                           up; expires at the quota reset (midnight Pacific).
 *   gemini-error:<postId>   every failed Gemini attempt for that post: when it
 *                           first failed and each attempt's reason, per model.
 *                           Expires after 7 days. Read with
 *                           `npm run gemini-errors`.
 *   alert:<kind>            exists while that alert is muted (TTL = repeat window)
 *
 * Why claims live in the Durable Object: KV is eventually consistent and
 * cannot compare-and-swap. Two overlapping runs can both read an empty
 * `sent:<post>` and both deliver. The object reserves each chat before the
 * send. A failed reservation sends nothing. A failed mirror write leaves
 * the object holding "sending" or the final status, which counts as
 * delivered — at most once, never twice. The KV key is a mirror of that.
 *
 * Subscribers are one key each: the webhook (adding) and the cron (removing
 * dead chats) never write the same key, so neither overwrites the other.
 *
 * Every write goes through write(): any failure becomes a KvWriteError, which
 * stops the run's sends immediately (see broadcast.ts).
 */
import { type ActivityStats, RUN_LOCK_NAME, type RunLock, TOMBSTONE_TTL_MS } from "./coordinator";
import { DoKV } from "./do-kv";
import type { Env } from "./env";
import type { Cursor } from "./posts";
import { type Prefs, parsePrefs, type StoredPrefs, storePrefs } from "./prefs";
import type { Post } from "./sources";
import type { PostAnalysis } from "./tagging";
import type { SendStatus } from "./telegram";

/** A KV write or delete failed (quota exhausted, rate limit, outage). */
export class KvWriteError extends Error {
  constructor(what: string, cause: unknown) {
    super(`KV write failed (${what}): ${cause instanceof Error ? cause.message : String(cause)}`);
    this.name = "KvWriteError";
  }
}

/** "sending" = reserved by a run that may or may not have finished the send. */
export type LogStatus = SendStatus | "sending";
export type SendLog = Record<string, LogStatus>;

export interface Meta extends Cursor {
  v: 1;
  /** Posts started but not finished: postId → first attempt (ms). */
  pending: Record<string, number>;
  /** Fingerprint of the bot menu last applied to Telegram. */
  menu: string;
  /**
   * End of the last successful run recorded in KV (ms). Refreshed at most
   * once an hour. The fresh heartbeat is the Durable Object copy, written
   * every successful run.
   */
  lastSuccess: number;
  /** Consecutive runs in which no post source could be reached. */
  sourceFailures: number;
  /**
   * Textless media posts already committed to one digest message.
   * Set before the send so a retry uses the same set and cannot include
   * a post that arrived later (that would deliver the earlier ones twice).
   */
  openDigest: string[];
  /** Cursor `lastSeen` for which a real gap alert was already sent. */
  lastGapCursor?: string;
}

export const emptyMeta = (): Meta => ({
  v: 1,
  lastSeen: "",
  sentAhead: [],
  pending: {},
  menu: "",
  lastSuccess: 0,
  sourceFailures: 0,
  openDigest: [],
});

export interface Subscriber {
  chatId: string;
  threadId: string | null;
  /** Set only when the chat changed something in /settings. */
  prefs?: Prefs;
}

interface SubscriberMeta {
  thread?: string | null;
  since?: number;
  /** /settings, compact (see prefs.ts); absent for the defaults. */
  p?: StoredPrefs;
}

/** A sent post, kept for /last. */
export interface RecentPost {
  id: string;
  impact: string | null;
  categories: string[];
  message: string;
}
/** How many recent posts /last can pick from (after a chat's filters). */
export const RECENT_POSTS_KEPT = 10;
const RECENT_KEY = "recent-posts";

function subscriberFrom(chatId: string, metadata: SubscriberMeta | null | undefined): Subscriber {
  const sub: Subscriber = { chatId, threadId: metadata?.thread ?? null };
  if (metadata?.p) sub.prefs = parsePrefs(metadata.p);
  return sub;
}

const DAY_S = 24 * 60 * 60;
export const SENT_TTL_S = 30 * DAY_S;
export const ANALYSIS_TTL_S = 7 * DAY_S;
export const GEMINI_ERROR_TTL_S = 7 * DAY_S;
/** Attempts kept per post (newest last). */
const GEMINI_ERROR_MAX_ATTEMPTS = 20;

export interface PendingRepair {
  post: Post;
  dryRun: boolean;
  subscriberCount: number;
  sentAt: number;
  attempts: number;
  messages: Record<string, { threadId: string | null; messageIds: number[] }>;
}

export interface GeminiFailureRecord {
  postId: string;
  /** First failed attempt (ms) — the retry window counts from here. */
  firstFailureAt: number;
  attempts: { at: number; error: string }[];
  /** Set once the post went out in English. */
  gaveUpAt?: number;
}
/** KV's minimum expirationTtl. */
const MIN_TTL_S = 60;

/**
 * Default: state in the Coordinator Durable Object, with read-only fallback
 * to legacy KV keys (see do-kv.ts). Passing `kv` uses that namespace directly
 * (tests).
 */
export function openStore(env: Env, kv?: KVNamespace): Store {
  const lock = env.COORDINATOR.getByName(RUN_LOCK_NAME);
  return new Store(kv ?? (new DoKV(lock, env.STATE) as unknown as KVNamespace), lock);
}

export class Store {
  /** KV writes made through this Store (for logs and tests). */
  writes = 0;

  constructor(
    private readonly kv: KVNamespace,
    private readonly lock: RunLock,
  ) {}

  tryAcquire(now: number, ttlMs: number): Promise<string | null> {
    return this.lock.tryAcquire(now, ttlMs);
  }

  /**
   * First delivery of this Telegram update_id wins for the dedupe window.
   * Stored in the Coordinator, not KV: two overlapping webhook attempts can
   * both read "not seen" from KV and both send.
   */
  claimUpdate(updateId: number, now: number): Promise<boolean> {
    return this.lock.claimUpdate(updateId, now);
  }

  releaseUpdate(updateId: number): Promise<void> {
    return this.lock.releaseUpdate(updateId);
  }

  release(token: string): Promise<void> {
    return this.lock.release(token);
  }

  heartbeat(): Promise<number> {
    return this.lock.heartbeat();
  }

  markHeartbeat(now: number): Promise<void> {
    return this.lock.markHeartbeat(now);
  }

  /**
   * Chats this run may send this post to. KV's mirror counts as already
   * sent (so existing claims survive the move to the Durable Object) and
   * is imported into the object on first claim.
   */
  async claimSends(postId: string, chatIds: string[], now: number): Promise<string[]> {
    const prior = await this.getSendLog(postId);
    return this.lock.claim(postId, chatIds, prior, now);
  }

  /** Record outcomes in the object, then mirror the full log to KV. */
  async recordSends(postId: string, updates: Record<string, string | null>, now: number): Promise<void> {
    await this.lock.record(postId, updates, now);
    await this.putSendLog(postId, (await this.lock.getLog(postId)) as SendLog);
  }

  private async write(what: string, op: () => Promise<void>): Promise<void> {
    try {
      await op();
      this.writes += 1;
    } catch (err) {
      throw new KvWriteError(what, err);
    }
  }

  async getMeta(): Promise<Meta> {
    const raw = await this.kv.get<Partial<Meta>>("meta", "json");
    if (!raw) return emptyMeta();
    const meta = { ...emptyMeta(), ...raw };
    if (!Array.isArray(meta.openDigest)) meta.openDigest = [];
    if (meta.v !== 1) throw new Error(`Unsupported state version ${String(meta.v)}`);
    return meta;
  }

  async putMeta(meta: Meta): Promise<void> {
    await this.write("meta", () => this.kv.put("meta", JSON.stringify(meta)));
  }

  async listSubscribers(): Promise<Subscriber[]> {
    const subs: Subscriber[] = [];
    let cursor: string | undefined;
    do {
      const page = await this.kv.list<SubscriberMeta>({ prefix: "sub:", cursor });
      for (const key of page.keys) subs.push(subscriberFrom(key.name.slice(4), key.metadata));
      cursor = page.list_complete ? undefined : page.cursor;
    } while (cursor);
    return subs.sort((a, b) => a.chatId.localeCompare(b.chatId));
  }

  async getSubscriber(chatId: string): Promise<Subscriber | null> {
    const { value, metadata } = await this.kv.getWithMetadata<SubscriberMeta>(`sub:${chatId}`);
    return value === null ? null : subscriberFrom(chatId, metadata);
  }

  /**
   * Subscribe, or update the topic. Thread and settings live in metadata, so
   * listSubscribers needs no per-key reads. `since` (first subscribe, for the
   * admin stats) and the settings are kept on a repeated /start; `prefs`
   * replaces the settings (a group that moved to a new chat id keeps them).
   * A subscriber from before `since` existed stays without one, so it is
   * never counted as new.
   */
  async putSubscriber(
    chatId: string,
    threadId: string | null,
    now: number = Date.now(),
    prefs?: Prefs,
  ): Promise<void> {
    const { value, metadata } = await this.kv.getWithMetadata<SubscriberMeta>(`sub:${chatId}`);
    const since = value === null ? now : metadata?.since;
    const stored = prefs ? storePrefs(prefs) : value === null ? undefined : metadata?.p;
    const meta: SubscriberMeta = { thread: threadId };
    if (typeof since === "number") meta.since = since;
    if (stored) meta.p = stored;
    await this.write("subscriber", () => this.kv.put(`sub:${chatId}`, "1", { metadata: meta }));
  }

  /** Save a subscriber's /settings; false when the chat is not subscribed. */
  async setSubscriberPrefs(chatId: string, prefs: Prefs): Promise<boolean> {
    const current = await this.getSubscriber(chatId);
    if (!current) return false;
    await this.putSubscriber(chatId, current.threadId, Date.now(), prefs);
    return true;
  }

  async getRecentPosts(): Promise<RecentPost[]> {
    const raw = await this.kv.get<RecentPost[]>(RECENT_KEY, "json");
    return Array.isArray(raw) ? raw : [];
  }

  /** Update a kept post in place (after its English was repaired); no-op if it is not kept. */
  async replaceRecentPost(
    id: string,
    message: string,
    impact: string | null,
    categories: string[],
  ): Promise<void> {
    const kept = await this.getRecentPosts();
    if (!kept.some((p) => p.id === id)) return;
    const next = kept.map((p) => (p.id === id ? { id, impact, categories, message } : p));
    await this.write("recent posts", () => this.kv.put(RECENT_KEY, JSON.stringify(next)));
  }

  /** Remember a sent post for /last (newest last, at most RECENT_POSTS_KEPT). */
  async addRecentPost(post: RecentPost): Promise<void> {
    const kept = (await this.getRecentPosts()).filter((p) => p.id !== post.id);
    const next = [...kept, post].slice(-RECENT_POSTS_KEPT);
    await this.write("recent posts", () => this.kv.put(RECENT_KEY, JSON.stringify(next)));
  }

  async deleteSubscriber(chatId: string): Promise<void> {
    await this.write("subscriber delete", () => this.kv.delete(`sub:${chatId}`));
  }

  /** Activity for the admin /stats command (one call to the Durable Object). */
  stats(now: number): Promise<ActivityStats> {
    return this.lock.stats(now, {
      sentMs: SENT_TTL_S * 1000,
      analysisMs: ANALYSIS_TTL_S * 1000,
      tombstoneMs: TOMBSTONE_TTL_MS,
    });
  }

  async getSendLog(postId: string): Promise<SendLog> {
    return (await this.kv.get<SendLog>(`sent:${postId}`, "json")) ?? {};
  }

  async putSendLog(postId: string, log: SendLog): Promise<void> {
    await this.write("send log", () =>
      this.kv.put(`sent:${postId}`, JSON.stringify(log), { expirationTtl: SENT_TTL_S }),
    );
  }

  async getAnalysis(postId: string): Promise<PostAnalysis | null> {
    return this.kv.get<PostAnalysis>(`analysis:${postId}`, "json");
  }

  async putAnalysis(postId: string, analysis: PostAnalysis): Promise<void> {
    await this.write("analysis", () =>
      this.kv.put(`analysis:${postId}`, JSON.stringify(analysis), { expirationTtl: ANALYSIS_TTL_S }),
    );
  }

  async getRepair(postId: string): Promise<PendingRepair | null> {
    return this.kv.get<PendingRepair>(`repair:${postId}`, "json");
  }

  async putRepair(repair: PendingRepair): Promise<void> {
    await this.write("repair", () =>
      this.kv.put(`repair:${repair.post.id}`, JSON.stringify(repair), { expirationTtl: GEMINI_ERROR_TTL_S }),
    );
  }

  async deleteRepair(postId: string): Promise<void> {
    await this.write("repair delete", () => this.kv.delete(`repair:${postId}`));
  }

  async listRepairs(): Promise<PendingRepair[]> {
    const out: PendingRepair[] = [];
    let cursor: string | undefined;
    do {
      const page = await this.kv.list({ prefix: "repair:", cursor });
      for (const key of page.keys) {
        const entry = await this.kv.get<PendingRepair>(key.name, "json");
        if (entry) out.push(entry);
      }
      cursor = page.list_complete ? undefined : page.cursor;
    } while (cursor);
    return out.sort((a, b) => a.sentAt - b.sentAt);
  }

  async listGeminiFailures(): Promise<GeminiFailureRecord[]> {
    const out: GeminiFailureRecord[] = [];
    let cursor: string | undefined;
    do {
      const page = await this.kv.list({ prefix: "gemini-error:", cursor });
      for (const key of page.keys) {
        const entry = await this.kv.get<GeminiFailureRecord>(key.name, "json");
        if (entry) out.push(entry);
      }
      cursor = page.list_complete ? undefined : page.cursor;
    } while (cursor);
    return out.sort((a, b) => b.firstFailureAt - a.firstFailureAt);
  }

  async getGeminiFailures(postId: string): Promise<GeminiFailureRecord | null> {
    return this.kv.get<GeminiFailureRecord>(`gemini-error:${postId}`, "json");
  }

  /** Append one failed attempt (always saved, also when the post is later sent in English). */
  async recordGeminiFailure(postId: string, at: number, error: string): Promise<GeminiFailureRecord> {
    const record = (await this.getGeminiFailures(postId)) ?? { postId, firstFailureAt: at, attempts: [] };
    record.attempts = [...record.attempts, { at, error }].slice(-GEMINI_ERROR_MAX_ATTEMPTS);
    await this.putGeminiFailures(record);
    return record;
  }

  async putGeminiFailures(record: GeminiFailureRecord): Promise<void> {
    await this.write("gemini error", () =>
      this.kv.put(`gemini-error:${record.postId}`, JSON.stringify(record), {
        expirationTtl: GEMINI_ERROR_TTL_S,
      }),
    );
  }

  /** Why the model's daily quota is marked used up, or null. */
  async geminiQuotaExhausted(model: string): Promise<string | null> {
    return this.kv.get(`gemini-quota:${model}`);
  }

  async markGeminiQuotaExhausted(model: string, reason: string, seconds: number): Promise<void> {
    await this.write("gemini quota", () =>
      this.kv.put(`gemini-quota:${model}`, reason, {
        expirationTtl: Math.max(MIN_TTL_S, Math.ceil(seconds)),
      }),
    );
  }

  async alertMuted(kind: string): Promise<boolean> {
    return (await this.kv.get(`alert:${kind}`)) !== null;
  }

  async muteAlert(kind: string, seconds: number): Promise<void> {
    await this.write("alert mute", () =>
      this.kv.put(`alert:${kind}`, "1", { expirationTtl: Math.max(MIN_TTL_S, seconds) }),
    );
  }

  async get(key: string): Promise<string | null> {
    return this.kv.get(key);
  }

  async put(key: string, value: string): Promise<void> {
    await this.write(key, () => this.kv.put(key, value));
  }

  async putWithTtl(key: string, value: string, seconds: number): Promise<void> {
    await this.write(key, () => this.kv.put(key, value, { expirationTtl: Math.max(MIN_TTL_S, seconds) }));
  }
}
