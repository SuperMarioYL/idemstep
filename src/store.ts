import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import type { IdemKey } from "./key.js";

export type StepStatus = "pending" | "committed";

/**
 * The record bound to a single idempotency key. Mirrors the primitive in the
 * spec: a side-effecting browser step that has been (or is being) executed.
 */
export interface StepRecord {
  key: IdemKey;
  /** Human label of the wrapped step, e.g. "place_order". */
  label: string;
  status: StepStatus;
  /** Cached return value of the wrapped fn, replayed on a duplicate call. */
  result?: unknown;
  /**
   * method+host+path+body-hash of the outbound transactional request, set by
   * the proxy when it first observes the request for this key. The proxy uses
   * it to suppress a later duplicate.
   */
  requestSig?: string;
  /** Cached HTTP response, so the proxy can replay it on a suppressed dupe. */
  cachedResponse?: CachedResponse;
  createdAt: number;
  committedAt?: number;
  /**
   * In-flight promise for the *first* `idemStep` call that is currently running
   * `fn` for this key. Concurrent same-key callers await this instead of
   * re-running `fn`, so a side effect fires exactly once even under a race.
   * Never persisted (a promise has no meaning across process restarts).
   */
  inflight?: Promise<unknown>;
}

export interface CachedResponse {
  status: number;
  /**
   * Response headers to replay on a suppressed duplicate. Values may be arrays
   * for headers permitted multiple values (notably `set-cookie`): Node's http
   * module collects those into a string[], and collapsing them into one joined
   * string would mangle multi-cookie responses on the replay path (per RFC 6265
   * a comma-joined Set-Cookie cannot be reliably split because cookie values
   * may contain commas). The proxy's `res.setHeader` / `res.writeHead` emit
   * one header line per array element, so the array is preserved end-to-end.
   */
  headers: Record<string, string | string[]>;
  /** Base64-encoded body so binary responses survive JSON-file persistence. */
  bodyBase64: string;
}

export interface IdemStoreOptions {
  /** JSON-file backing so records survive a process restart. */
  filePath?: string;
  /**
   * Time-to-live for a *committed* key, in milliseconds. After a key has been
   * committed for longer than `ttlMs`, it is treated as expired: lookups skip
   * it and a re-run with the same key is a genuinely new action (exactly like
   * Stripe's idempotency window). Omit (or `0`) to keep keys forever — the
   * v0.1 behaviour. A `pending` record is never expired by TTL; an in-flight
   * action always settles first.
   */
  ttlMs?: number;
  /**
   * Fail-loud sink invoked the FIRST time a durable-store error surfaces —
   * both at load (a {@link IdemStore.loadError} or a repaired
   * `cachedResponse`) and, critically, mid-session when a {@link IdemStore.persist}
   * first fails (EACCES / ENOSPC / ENOENT during operation). The message is the
   * human-facing body (already prefixed `WARNING — …`); the caller stamps the
   * `idemstep <label>:` prefix and a newline. Without this the v0.6.0
   * "fail-loud" promise was unfulfilled for a RUNNING proxy: persistError was
   * checked once at startup (before any mutation, always undefined) and never
   * re-checked, so a failing disk silently dropped persists and the next
   * restart loaded a stale file — a same-key retry was forwarded as a NEW
   * action (double-submit) with zero operator visibility. Omit for a silent
   * store (e.g. tests that assert the {@link IdemStore.persistError} field
   * directly).
   */
  onError?: (message: string) => void;
}

/**
 * The idempotency store. In-memory by default; pass `filePath` to opt into a
 * JSON-file backing so records survive a process restart (the only durable
 * option in v0.x — Redis/Postgres are explicitly out of scope). Pass `ttlMs`
 * to expire committed keys after a window so the store does not grow unbounded
 * across a long-running agent session.
 */
export class IdemStore {
  private readonly records = new Map<IdemKey, StepRecord>();
  private readonly filePath?: string;
  private readonly ttlMs: number;
  /**
   * Set when {@link load} could not recover the store file (a truncated or
   * partial JSON file left by a crash mid-persist, or a top level that is not a
   * record array). The store starts clean in that case, but the hosted / proxy
   * CLI logs this on startup so an operator knows exactly-once state was reset
   * — fail-loud, not fail-open. A silent reset would let a same-key retry be
   * forwarded as a new action (a double-submit) with zero operator visibility,
   * breaking exactly-once on the durable path. `undefined` when no file was
   * loaded or the file was valid.
   */
  loadError?: Error;
  /**
   * Set when {@link persist} could not write the store file (EACCES on a
   * read-only/unwritable store dir, ENOSPC on a full disk, ENOENT on a
   * misconfigured/missing --store path). The in-memory Map remains the source
   * of truth and lookups/commits keep working — fail-soft, not fail-hard — so
   * a durable-write failure never surfaces as a system-error rejection through
   * `idemStep` (whose `commit` lives inside the try and would otherwise re-throw
   * a disk error instead of resolving with fn's result). The hosted / proxy CLI
   * surfaces this on the first occurrence so an operator learns dedup state is
   * not being durably recorded. `undefined` once a subsequent persist succeeds
   * (the transient disk issue cleared).
   */
  persistError?: Error;
  /**
   * Keys whose persisted `cachedResponse` was malformed on load (missing
   * `bodyBase64`, `status`, or `headers` — e.g. a hand-edited or half-written
   * store file) and was REPAIRED by clearing the field so a same-key retry
   * forwards fresh instead of crashing `replay()` with a `TypeError` out of
   * `Buffer.from(undefined, "base64")`. The record itself is kept (it remains
   * committed), so the proxy's dedup check (`existing.status === "committed"
   * && existing.cachedResponse`) falls through to forward fresh and
   * `setCachedResponse` repopulates a valid shape. Surfaced via the hosted /
   * proxy CLI's `warnIfStoreErrors` so an operator learns a half-written
   * record was repaired — fail-loud, not fail-open. Empty when no repair was
   * needed.
   */
  repairedCachedResponseKeys: string[] = [];

  /**
   * Fail-loud sink wired via {@link IdemStoreOptions.onError}. Set BEFORE
   * {@link load} runs in the constructor so load-time errors surface too.
   */
  private readonly onError?: (message: string) => void;

  constructor(options: IdemStoreOptions = {}) {
    this.filePath = options.filePath;
    this.ttlMs = options.ttlMs && options.ttlMs > 0 ? options.ttlMs : 0;
    this.onError = options.onError;
    if (this.filePath && existsSync(this.filePath)) {
      this.load();
    }
  }

  /**
   * Whether a committed record has aged past the configured TTL. Always false
   * when no TTL is set or the record is still `pending` (in-flight work must
   * settle before it can expire).
   */
  private isExpired(record: StepRecord, now: number = Date.now()): boolean {
    if (this.ttlMs <= 0) return false;
    if (record.status !== "committed") return false;
    const since = record.committedAt ?? record.createdAt;
    return now - since >= this.ttlMs;
  }

  /**
   * Look up a record by its idempotency key. A committed record that has aged
   * past the TTL is dropped and treated as absent, so the next call for that
   * key runs anew.
   */
  get(key: IdemKey): StepRecord | undefined {
    const record = this.records.get(key);
    if (!record) return undefined;
    if (this.isExpired(record)) {
      this.records.delete(key);
      this.persist();
      return undefined;
    }
    return record;
  }

  /** Whether a non-expired committed record exists for this key. */
  isCommitted(key: IdemKey): boolean {
    return this.get(key)?.status === "committed";
  }

  /**
   * Create a `pending` record for a key if none exists, returning the record.
   * If one already exists it is returned untouched — the caller decides what
   * to do based on its status.
   */
  begin(key: IdemKey, label: string): StepRecord {
    const existing = this.records.get(key);
    if (existing) return existing;
    const record: StepRecord = {
      key,
      label,
      status: "pending",
      createdAt: Date.now(),
    };
    this.records.set(key, record);
    this.persist();
    return record;
  }

  /**
   * Mark a key committed and (when `result` is given) cache the wrapped fn's
   * result. Committing a record that is *already* committed is a no-op that
   * returns the existing record untouched — a committed action is final, so a
   * stray second commit (e.g. a raced upstream response under a drifted-body
   * retry, or the wrapper's commit landing after the proxy's network-commit on
   * a shared store) must never re-stamp the result or `committedAt`.
   *
   * Committing a key with *no* record is also a no-op (returns `undefined`),
   * consistent with the other mutators ({@link setResult}/{@link setRequestSig}
   * /{@link setCachedResponse}/{@link setInflight}). This matters on the
   * documented shared-store path: when the proxy's upstream errors, `forward`'s
   * `fail()` calls `store.delete(commit.idemKey)` BEFORE the wrapper's `fn`
   * resolves; if `fn` then handles the 502 gracefully and returns a result
   * without throwing, the wrapper's later `store.commit(key, result)` would
   * land on a missing record. Throwing here (as v0.4.0 did) surfaced an
   * internal "no pending record" invariant and made `idemStep` reject instead
   * of returning `fn`'s result; no-op-ing keeps that race quiet. `idemStep`
   * follows this with `store.setResult(key, result)` (also a no-op on a missing
   * record), so all three cases work: separate-store pending (commit +
   * publish), shared-store proxy-committed (commit no-ops, `setResult`
   * publishes `fn`'s real result), shared-store proxy-deleted (both no-op,
   * return `fn`'s result).
   *
   * `result` is optional so the proxy can commit a key WITHOUT setting a result
   * (its network-commit is bookkeeping, not the user-facing return value); the
   * wrapper then publishes `fn`'s real return value via {@link setResult}.
   */
  commit(key: IdemKey, result?: unknown): StepRecord | undefined {
    const record = this.records.get(key);
    if (!record) return undefined;
    if (record.status === "committed") return record;
    record.status = "committed";
    if (result !== undefined) record.result = result;
    record.committedAt = Date.now();
    // The in-flight handle is deliberately KEPT: the proxy commits a key the
    // moment the upstream response lands, i.e. while `fn` is still running, so
    // dropping the handle here would leave a same-key duplicate between that
    // network-commit and the wrapper's setResult with a committed record whose
    // result is still undefined — the duplicate took the committed fast path and
    // replayed `undefined`. The owning wrapper clears the handle after it
    // publishes fn's real result (or on its reject path), so a settled record
    // never retains the promise.
    this.persist();
    return record;
  }

  /**
   * Update the cached `result` on an ALREADY-COMMITTED record. The wrapper
   * calls this after `fn` resolves so that, on the shared-store path (wrapper +
   * proxy sharing one JSON-file store), the proxy's network-commit — which
   * commits WITHOUT a result — does not leave `result` undefined: a same-key
   * retry replays `fn`'s real return value instead of the proxy's internal
   * bookkeeping. A no-op when the record is missing or still `pending` (the
   * pending case is {@link commit}'s job). This deliberately bypasses the
   * committed-no-op in {@link commit}: it is the one legitimate post-commit
   * publish.
   */
  setResult(key: IdemKey, result: unknown): void {
    const record = this.records.get(key);
    if (!record || record.status !== "committed") return;
    record.result = result;
    this.persist();
  }

  /**
   * Record the in-flight promise for the call currently running `fn` for this
   * key. Concurrent same-key callers can await it (see {@link getInflight})
   * instead of firing the side effect a second time. Not persisted.
   */
  setInflight(key: IdemKey, promise: Promise<unknown>): void {
    const record = this.records.get(key);
    if (!record) return;
    record.inflight = promise;
  }

  /** The in-flight promise for a key, if a call is mid-flight; else undefined. */
  getInflight(key: IdemKey): Promise<unknown> | undefined {
    return this.records.get(key)?.inflight;
  }

  /** Clear the in-flight handle for a key (e.g. when its `fn` rejected). */
  clearInflight(key: IdemKey): void {
    const record = this.records.get(key);
    if (record) record.inflight = undefined;
  }

  /**
   * Attach the outbound request signature observed by the proxy. Refuses to
   * mutate an already-committed record: once a key is committed its `requestSig`
   * binds the one logical action it stands for, and a same-key retry carrying a
   * drifted body must NOT be allowed to overwrite it (that would corrupt the
   * cached record and let the proxy re-forward upstream). Returns whether the
   * signature was written.
   */
  setRequestSig(key: IdemKey, requestSig: string): boolean {
    const record = this.records.get(key);
    if (!record) return false;
    if (record.status === "committed") return false;
    record.requestSig = requestSig;
    this.persist();
    return true;
  }

  /** Cache the HTTP response so the proxy can replay it on a duplicate. */
  setCachedResponse(key: IdemKey, response: CachedResponse): void {
    const record = this.records.get(key);
    if (!record) return;
    record.cachedResponse = response;
    this.persist();
  }

  /**
   * Find a committed record whose `requestSig` matches the given signature.
   * This is the lookup the proxy performs on every outbound request to decide
   * "have I already let this exact transactional request through?".
   */
  findCommittedBySig(requestSig: string): StepRecord | undefined {
    const now = Date.now();
    for (const record of this.records.values()) {
      if (
        record.status === "committed" &&
        record.requestSig === requestSig &&
        !this.isExpired(record, now)
      ) {
        return record;
      }
    }
    return undefined;
  }

  /** Drop a single key (mostly useful in tests). */
  delete(key: IdemKey): boolean {
    const ok = this.records.delete(key);
    if (ok) this.persist();
    return ok;
  }

  /** Remove every record. */
  clear(): void {
    this.records.clear();
    this.persist();
  }

  /**
   * Sweep every committed record that has aged past the TTL and return how many
   * were removed. A no-op (returns `0`) when no TTL is configured. Call this
   * periodically from a long-running agent to keep the store — and its JSON
   * file — bounded; lookups already expire keys lazily, but `prune()` reclaims
   * memory for keys that are never looked up again.
   */
  prune(): number {
    if (this.ttlMs <= 0) return 0;
    const now = Date.now();
    let removed = 0;
    for (const [key, record] of this.records) {
      if (this.isExpired(record, now)) {
        this.records.delete(key);
        removed += 1;
      }
    }
    if (removed > 0) this.persist();
    return removed;
  }

  /** Snapshot of all records (read-only view). */
  all(): StepRecord[] {
    return [...this.records.values()];
  }

  private persist(): void {
    if (!this.filePath) return;
    // Strip the non-serializable `inflight` promise; it is process-local state.
    const serializable = [...this.records.values()].map(
      ({ inflight: _inflight, ...rest }) => rest,
    );
    const data = JSON.stringify(serializable, null, 2);
    // Atomic write: serialize to a sibling temp file then rename it over the
    // target. `rename` is atomic on POSIX (and on Windows when both paths are
    // on the same volume), so a crash (OOM / SIGKILL / power loss) or disk-full
    // mid-persist cannot leave a truncated or partial store file. Without this
    // — a bare truncate-then-write — a crashed persist would corrupt the file
    // and the next start's load() would silently swallow the parse error and
    // start EMPTY, losing every committed key and letting a same-key retry be
    // forwarded as a new action (a double-submit) with zero operator visibility.
    // `persist()` runs synchronously on every mutation, so the crash window is
    // non-trivial over a long session (notably the hosted proxy's durable path).
    const tmp = `${this.filePath}.tmp`;
    try {
      writeFileSync(tmp, data, "utf8");
      renameSync(tmp, this.filePath);
      // A successful persist clears any prior transient error (the disk issue
      // cleared, e.g. after an operator fixed the --store dir perms).
      if (this.persistError) this.persistError = undefined;
    } catch (err) {
      // Fail-soft, not fail-hard: a disk error (EACCES / ENOSPC / ENOENT on a
      // read-only, full, or missing store dir) must NOT surface as a system-
      // error rejection through idemStep (commit() lives inside the wrapper's
      // try, so an uncaught throw here would be re-thrown by the catch and
      // make idemStep reject with EACCES instead of resolving with fn's result,
      // abandoning the still-correct in-memory record via the catch's
      // store.delete). The in-memory Map is the source of truth; keep serving
      // exactly-once decisions off it and surface the durable-write failure via
      // persistError so the hosted/proxy CLI can warn. A half-written .tmp (if
      // writeFileSync threw mid-write) is left in place — the next persist
      // overwrites it, and the atomic-rename guarantee means the real target is
      // never touched by a failed write (only renameSync mutates the target).
      const wasFailing = this.persistError !== undefined;
      this.persistError = err instanceof Error ? err : new Error(String(err));
      if (!wasFailing) {
        // v0.8.0: surface on the FIRST occurrence DURING operation (fail-loud),
        // not only at startup. Pre-fix the CLI's warnIfStoreErrors ran once
        // before any mutation, so a persistError set here mid-session was never
        // re-checked — a failing disk silently dropped persists and the next
        // restart loaded a stale file with no error, so recently-committed keys
        // were absent and a same-key retry was forwarded as a NEW action (a
        // double-submit). The undefined→set transition fires once per failure
        // episode; a later successful persist clears persistError, so a
        // recovery→re-failure still re-surfaces (the operator re-learns it
        // broke again) rather than going quiet after the first warning.
        this.onError?.(
          `WARNING — durable write failed: ${this.persistError.message} (dedup decisions continue in-memory; fix the --store path to resume durability)`,
        );
      }
    }
  }

  private load(): void {
    if (!this.filePath) return;
    try {
      const raw = readFileSync(this.filePath, "utf8");
      const parsed: unknown = JSON.parse(raw);
      // A valid store file is an array of records. Anything else (an object, a
      // bare value, null) is a shape error: surface it via loadError so the
      // hosted / proxy CLI can warn on startup, then start clean.
      if (!Array.isArray(parsed)) {
        this.loadError = new Error(
          `idemstep store file ${this.filePath} is not a record array (got ${
            parsed === null ? "null" : typeof parsed
          }); starting clean — previously-committed keys were lost`,
        );
        this.onError?.(`WARNING — ${this.loadError.message}`);
        return;
      }
      for (const candidate of parsed) {
        const record = this.sanitizeLoadedRecord(candidate);
        if (record) this.records.set(record.key, record);
      }
      // Surface repaired cachedResponse fields once at load (fail-loud, not
      // fail-open) so an operator learns a half-written/hand-edited record was
      // healed — mirrors the mid-session persistError surfacing.
      if (this.repairedCachedResponseKeys.length > 0) {
        this.onError?.(
          `WARNING — repaired ${this.repairedCachedResponseKeys.length} malformed cachedResponse field(s) (cleared so a same-key retry forwards fresh and repopulates): ${this.repairedCachedResponseKeys.join(", ")}`,
        );
      }
    } catch (err) {
      // A truncated / partial / unparseable store file (exactly what a crash
      // mid-persist left before the atomic-rename fix). Start clean rather than
      // crash, BUT surface the loss via loadError so the hosted / proxy CLI
      // logs it on startup — fail-loud, not fail-open. The v0.4.0 bare `catch
      // {}` returned silently, so an operator never learned that every
      // committed key was gone and a same-key retry would now double-submit.
      this.loadError = err instanceof Error ? err : new Error(String(err));
      this.onError?.(`WARNING — ${this.loadError.message}`);
    }
  }

  /**
   * Validate one element parsed from the JSON-file store. `JSON.parse` only
   * guarantees the file is syntactically valid JSON, not that each element is a
   * well-formed {@link StepRecord} — a hand-edited or half-written file can hold
   * elements missing `key`, with a bogus `status`, persisted as `pending`, or
   * carrying a malformed `cachedResponse` (e.g. missing `bodyBase64`). Returns
   * a clean record, or `undefined` for anything that must be dropped:
   *
   *   - a non-object, or one without a non-empty string `key` (which would
   *     otherwise be keyed under `undefined` and shadow real lookups);
   *   - a record whose `status` is neither `pending` nor `committed`;
   *   - a `pending` record — an in-flight action cannot meaningfully survive a
   *     process restart, and (because TTL/prune only sweep committed records) a
   *     persisted `pending` would otherwise live forever as an un-expirable key.
   *
   * A committed record whose `cachedResponse` is present but malformed (missing
   * `bodyBase64` string, `status` number, or `headers` object) is KEPT with the
   * `cachedResponse` field CLEARED (and the key audited in
   * {@link repairedCachedResponseKeys}). The record stays committed, so the
   * proxy's dedup check (`existing.status === "committed" && existing.cachedResponse`)
   * falls through to forward fresh; `setCachedResponse` then repopulates a valid
   * shape and `commit` no-ops. Without this repair a malformed `cachedResponse`
   * would survive load (committed records are not dropped) and the first same-key
   * retry would crash `replay()` with a `TypeError` out of
   * `Buffer.from(undefined, "base64")`.
   */
  private sanitizeLoadedRecord(candidate: unknown): StepRecord | undefined {
    if (typeof candidate !== "object" || candidate === null) return undefined;
    const rec = candidate as Partial<StepRecord>;
    if (typeof rec.key !== "string" || rec.key.length === 0) return undefined;
    if (rec.status !== "committed" && rec.status !== "pending") return undefined;
    // Drop un-resumable in-flight records; only committed actions are durable.
    if (rec.status === "pending") return undefined;
    const createdAt =
      typeof rec.createdAt === "number" ? rec.createdAt : Date.now();
    // Validate cachedResponse if present: a hand-edited or half-written file can
    // hold a malformed shape (notably missing `bodyBase64`) that survives load
    // (committed records are not dropped) and would crash replay() with a
    // TypeError out of Buffer.from(undefined, "base64") on the first same-key
    // retry. Repair by CLEARING the field — the record stays committed, so the
    // proxy's dedup check requires existing.cachedResponse truthy and falls
    // through to forward fresh; setCachedResponse repopulates a valid shape and
    // commit no-ops. Audit the repair so an operator learns a half-written
    // record was repaired (fail-loud, not fail-open).
    let cachedResponse = rec.cachedResponse;
    if (cachedResponse !== undefined && !isValidCachedResponse(cachedResponse)) {
      this.repairedCachedResponseKeys.push(rec.key);
      cachedResponse = undefined;
    }
    return {
      key: rec.key,
      label: typeof rec.label === "string" ? rec.label : "step",
      status: "committed",
      result: rec.result,
      requestSig: typeof rec.requestSig === "string" ? rec.requestSig : undefined,
      cachedResponse,
      createdAt,
      committedAt:
        typeof rec.committedAt === "number" ? rec.committedAt : createdAt,
    };
  }
}

/**
 * Validate the shape of a persisted {@link CachedResponse}. `JSON.parse` only
 * guarantees syntactic validity — a hand-edited or half-written store file can
 * hold a `cachedResponse` missing `bodyBase64` (the base64 body), `status` (the
 * HTTP status number), or `headers` (the header record). All three are required
 * by `replay()` (`Buffer.from(cached.bodyBase64, "base64")`, `cached.status`,
 * `Object.entries(cached.headers)`); a missing `bodyBase64` crashes with a
 * `TypeError` out of `Buffer.from(undefined, "base64")`.
 */
function isValidCachedResponse(c: unknown): c is CachedResponse {
  if (typeof c !== "object" || c === null) return false;
  const r = c as Partial<CachedResponse>;
  return (
    typeof r.bodyBase64 === "string" &&
    typeof r.status === "number" &&
    typeof r.headers === "object" &&
    r.headers !== null
  );
}
