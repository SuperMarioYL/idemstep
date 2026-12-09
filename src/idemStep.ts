import { IdemStore } from "./store.js";
import type { IdemKey } from "./key.js";

/**
 * Process-wide default store. Most agent scripts run a single context and a
 * single store; advanced callers can pass their own store per call (or share
 * one with the proxy via a JSON-file path).
 */
let defaultStore = new IdemStore();

/** Replace the process default store (e.g. to point it at a JSON file). */
export function setDefaultStore(store: IdemStore): void {
  defaultStore = store;
}

/** The store `idemStep` uses when no explicit store is supplied. */
export function getDefaultStore(): IdemStore {
  return defaultStore;
}

export interface IdemStepOptions {
  /** Store to record/lookup the key in. Defaults to the process store. */
  store?: IdemStore;
}

/**
 * Wrap a side-effecting browser step with exactly-once semantics.
 *
 * The first call for a given `key` runs `fn`, caches its result, and marks the
 * key `committed`. Any later call with the *same* key short-circuits `fn`
 * entirely and replays the cached result — so a self-healing retry that
 * re-drives "place order" never fires the underlying effect twice.
 *
 * @example
 * ```ts
 * await idemStep("place_order", orderKey, () => page.click("#submit"));
 * ```
 *
 * @param label  human label for the step, e.g. "place_order"
 * @param key    stable, client-generated idempotency key for this logical action
 * @param fn     the side-effecting action to run exactly once
 */
export async function idemStep<T>(
  label: string,
  key: IdemKey,
  fn: () => T | Promise<T>,
  options: IdemStepOptions = {},
): Promise<T> {
  const store = options.store ?? defaultStore;

  // Fast path: this logical action already committed — replay, do not re-run.
  // Only a *published* result is replayable. On the shared-store path the proxy
  // commits the key when the upstream response lands (without a result) while
  // `fn` is still running, so a committed record whose result is still
  // undefined must fall through to the in-flight handle below instead of
  // replaying `undefined`.
  const existing = store.get(key);
  if (existing?.status === "committed" && existing.result !== undefined) {
    return existing.result as T;
  }

  // A `pending` record with an in-flight promise means another call for this
  // key is *currently* running `fn`. Coalesce onto it rather than firing the
  // side effect a second time — this is what makes concurrent same-key retries
  // (a self-healing harness re-driving a slow submit) exactly-once. The same
  // handle covers a record the proxy already committed but whose winner has not
  // yet published fn's value: awaiting it replays the real result.
  const inflight = store.getInflight(key);
  if (inflight) {
    return inflight as Promise<T>;
  }

  // Committed with no published result and nothing in flight: `fn`'s own return
  // value was `undefined`, which is the value to replay.
  if (existing?.status === "committed") {
    return existing.result as T;
  }

  // We are the winning call: claim the key, run `fn` exactly once, and publish
  // the in-flight promise so any concurrent caller awaits our result. If `fn`
  // rejects we delete the whole record so an abandoned failed key does not leak
  // a `pending` entry — TTL/prune only sweep committed records, so a leaked
  // pending would otherwise live for the whole session (and on disk, since
  // begin() persisted it). A later retry begins a fresh record via begin().
  store.begin(key, label);
  const run = (async () => {
    try {
      const result = await fn();
      // Commit (separate-store / pending-record path) AND publish the result
      // onto an already-committed record (shared-store path, where the proxy's
      // network-commit lands first and commits WITHOUT a result). Without the
      // setResult, a same-key retry on a shared store would replay `undefined`
      // instead of fn's real return value.
      store.commit(key, result);
      store.setResult(key, result);
      // The result is published: release the in-flight handle so a settled
      // record does not keep the promise alive (commit() deliberately keeps it
      // until now, see IdemStore.commit).
      store.clearInflight(key);
      return result;
    } catch (err) {
      // Release the record before rethrowing — but only while it is still
      // `pending`, mirroring the proxy's upstream-error release (proxy.ts).
      // TTL/prune never sweep a pending record, so an abandoned failed key
      // would otherwise leak for the whole session (begin() persisted it too).
      //
      // A COMMITTED record must survive. On the shared-store path the proxy
      // commits the key as soon as the upstream response lands, which is while
      // `fn` is still running; a throw *after* that network commit (a
      // post-response validation error, a body-parse failure) must not erase
      // the proof that the side effect already happened, or a same-key retry
      // would forward again — a double submit. Drop only the now-stale
      // in-flight handle and rethrow.
      const record = store.get(key);
      if (record && record.status !== "committed") store.delete(key);
      else store.clearInflight(key);
      throw err;
    }
  })();
  store.setInflight(key, run);
  return run;
}
