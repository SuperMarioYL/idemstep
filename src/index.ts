#!/usr/bin/env node
/**
 * IdemStep — Stripe's Idempotency-Key, but for your browser agent.
 *
 * Public API:
 *   - `idemStep(label, key, fn)`   exactly-once wrapper for a browser step
 *   - `IdemStore`                  the key -> StepRecord store
 *   - `startProxy(opts)`           the local interception/dedup proxy
 *   - `generateKey` / `requestSignature`  key + signature helpers
 *
 * CLI:
 *   - `idemstep proxy [--port N] [--host H] [--store path.json]`   start the local proxy
 *   - `idemstep hosted [--port N] [--host H] [--store path.json]`  start the single-tenant hosted dedup proxy
 */

export { idemStep, setDefaultStore, getDefaultStore } from "./idemStep.js";
export type { IdemStepOptions } from "./idemStep.js";
export { VERSION } from "./version.js";
export { IdemStore } from "./store.js";
export type {
  StepRecord,
  StepStatus,
  CachedResponse,
  IdemStoreOptions,
} from "./store.js";
export {
  startProxy,
  IDEM_KEY_HEADER,
  IDEM_REPLAYED_HEADER,
  IDEM_API_KEY_HEADER,
} from "./proxy.js";
export type { ProxyOptions, RunningProxy, AuthorizeKey } from "./proxy.js";
export { CertAuthority, attachConnectTunnel } from "./connect.js";
export type { ConnectTunnelOptions } from "./connect.js";
export {
  generateKey,
  requestSignature,
  canonicalizeBody,
} from "./key.js";
export type { IdemKey, RequestShape } from "./key.js";

import { startProxy, IDEM_API_KEY_HEADER, type AuthorizeKey } from "./proxy.js";
import { IdemStore } from "./store.js";
import { VERSION } from "./version.js";
import { createHash } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { pathToFileURL } from "node:url";

interface ParsedArgs {
  command?: string;
  port?: number;
  host?: string;
  store?: string;
  ttlMs?: number;
  https: boolean;
  help: boolean;
  /** `--version` / `-v` was passed: print `idemstep <VERSION>` and exit. */
  version: boolean;
  /** `--api-keys` value: a comma-separated list or a path to a keys file. */
  apiKeys?: string;
  /** `--prune-interval` value in ms: how often to sweep TTL-expired keys. */
  pruneIntervalMs?: number;
  /**
   * `--upstream-timeout` value in ms: idle timeout bounding every upstream
   * forward so a stalled backend (accepts the connection then goes silent)
   * cannot hang the client, leak a poison-pending record, and coalesce a
   * same-key retry onto a never-settling forward. Defaults to 30000ms.
   */
  upstreamTimeoutMs?: number;
}

/**
 * Read the value that follows a value-taking flag. A flag at the end of argv
 * (or immediately followed by another flag) has no value; silently accepting
 * that used to downgrade the command to a mode the operator did not ask for —
 * `hosted --api-keys` started a single-tenant, unauthenticated proxy and
 * `proxy --store` ran without persistence — so it is a usage error now.
 */
function takeValue(argv: string[], i: number, flag: string): string {
  const value = argv[i + 1];
  if (value === undefined || value.startsWith("-")) {
    throw new Error(`${flag} requires a value`);
  }
  return value;
}

/**
 * Read the numeric value that follows a numeric flag. `Number("10s")` is NaN,
 * and every downstream guard reads NaN as "off": the store kept committed keys
 * forever (`ttlMs > 0` is false) and the proxy dropped the v0.7.0 idle-forward
 * bound (`upstreamTimeoutMs > 0` is false). That silent downgrade is a usage
 * error, not a default. `0` stays legal where the help documents it as
 * "off" / "keep forever".
 */
function takeNumber(argv: string[], i: number, flag: string, unit?: string): number {
  const raw = takeValue(argv, i, flag);
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) {
    throw new Error(
      `${flag} expects a non-negative number${unit ? ` of ${unit}` : ""}, got "${raw}"`,
    );
  }
  return value;
}

function parseArgs(argv: string[]): ParsedArgs {
  const out: ParsedArgs = { help: false, https: false, version: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") out.help = true;
    else if (arg === "--version" || arg === "-v") out.version = true;
    else if (arg === "--port" || arg === "-p") out.port = takeNumber(argv, i, "--port");
    else if (arg === "--host") out.host = takeValue(argv, i, "--host");
    else if (arg === "--store" || arg === "-s") out.store = takeValue(argv, i, "--store");
    else if (arg === "--ttl" || arg === "-t") out.ttlMs = takeNumber(argv, i, "--ttl", "milliseconds");
    else if (arg === "--https") out.https = true;
    else if (arg === "--api-keys") out.apiKeys = takeValue(argv, i, "--api-keys");
    else if (arg === "--prune-interval") {
      out.pruneIntervalMs = takeNumber(argv, i, "--prune-interval", "milliseconds");
    } else if (arg === "--upstream-timeout") {
      out.upstreamTimeoutMs = takeNumber(argv, i, "--upstream-timeout", "milliseconds");
    } else if (!arg.startsWith("-") && out.command === undefined) out.command = arg;
  }
  return out;
}

const USAGE = `idemstep — exactly-once for browser-agent transactional steps

Usage:
  idemstep proxy  [--port N] [--host H] [--store path.json] [--https]
  idemstep hosted [--port N] [--host H] [--store path.json] [--https] [--api-keys SPEC]

Commands:
  proxy   Start the local interception proxy. Point Playwright at it via
          { proxy: { server: "http://localhost:PORT" } } and wrap your
          transactional step with idemStep("place_order", key, fn).
  hosted  Start a hosted dedup proxy — the same interception layer, bound to a
          configurable host/port with a durable JSON-file store, so a remote
          Playwright context gets managed exactly-once without operating the
          proxy itself. Dedup events are logged here.
          With --api-keys it is MULTI-TENANT: multiple operators point a remote
          context at the same URL and get managed exactly-once in ISOLATED
          per-key namespaces (one shared JSON-file store; each idempotency key
          is namespaced by a hash of the operator's API key so tenants never
          collide). Without --api-keys it is single-tenant (no auth).
          Scoped to single-operator API-key auth + routing only; team plans,
          billing, and local-library multi-user remain out of scope.

Options:
  -p, --port N      Port to listen on (default: 8473)
      --host H      Interface to bind. ` + "`proxy`" + ` defaults to all interfaces;
                    ` + "`hosted`" + ` defaults to 0.0.0.0 (remote-capable); pass
                    127.0.0.1 for local-only.
  -s, --store PATH  JSON-file store so dedup state survives a restart.
                    ` + "`hosted`" + ` defaults to ./idemstep-hosted.json.
  -t, --ttl MS      Expire committed keys after MS milliseconds (default: keep
                    forever). After the window a retry is a new action.
      --prune-interval MS  (proxy/hosted) How often to sweep TTL-expired
                    committed keys from the in-memory Map and JSON file so a
                    long-running proxy reclaims memory (default: never; lookups
                    expire keys lazily but never-again-looked-up keys linger
                    without this). No effect when no --ttl is set.
      --upstream-timeout MS  (proxy/hosted) Idle timeout bounding every upstream
                    forward so a stalled backend — one that accepts the
                    connection then goes silent (never responds/errors/ends/
                    aborts) — cannot hang the client, leak an un-expirable
                    poison-pending record, and coalesce a same-key retry onto a
                    never-settling forward (permanently breaking once-only
                    recovery for that key). On expiry the proxy 502s, releases
                    the pending record, and a retry forwards fresh. Default
                    30000ms; set 0 to disable.
      --https       Intercept HTTPS via a CONNECT+MITM tunnel so dedup works
                    against real https sites (requires openssl; prints the CA
                    cert to trust in the client).
      --api-keys SPEC  (hosted only) Comma-separated API keys ("k1,k2") OR a
                    path to a file with one key per line (blank/# lines ignored).
                    Each operator sends x-idem-api-key: <key> on a transactional
                    request; dedup state is namespaced per key. Omit for
                    single-tenant mode.
  -h, --help        Show this help
  -v, --version     Print the idemstep version and exit
`;

/**
 * Resolve a `--api-keys` spec into the list of accepted API keys. A spec is
 * either a comma-separated list ("k1,k2,k3") or, when it points at an existing
 * file, one key per line (blank lines and `#`-prefixed comments ignored).
 */
function loadApiKeys(spec: string): string[] {
  if (existsSync(spec) && statSync(spec).isFile()) {
    return readFileSync(spec, "utf8")
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l.length > 0 && !l.startsWith("#"));
  }
  return spec
    .split(",")
    .map((k) => k.trim())
    .filter((k) => k.length > 0);
}

/**
 * Build the multi-tenant auth + namespacing hook for the hosted proxy. Each
 * transactional request must carry a recognized `x-idem-api-key`; the
 * operator's key is hashed (never written to the store in raw form) and
 * prepended to the idempotency key, so one shared JSON-file store isolates
 * operators by namespace and the in-flight coalescing map stays per-operator
 * too. An unknown/missing key returns `null` → the proxy responds 401 (or 407
 * on a CONNECT) and does not forward.
 *
 * v0.8.0: the key is accepted from EITHER the IdemStep-native `x-idem-api-key`
 * header OR the standard `Proxy-Authorization` (Basic) that Playwright sends
 * via `proxy.username/password` (password = key). This is required for the
 * CONNECT-tunnel auth and the non-transactional-traffic auth added in v0.8.0:
 * Playwright puts proxy creds on `Proxy-Authorization` (NOT `x-idem-api-key`)
 * for the CONNECT establishment and for plain-HTTP proxied requests, so without
 * accepting it the multi-tenant auth would reject the very browser-agent
 * traffic it is meant to serve. The key is the same operator identity either
 * way; only the transport header differs.
 */
function makeAuthorizer(apiKeys: string[]): AuthorizeKey {
  const valid = new Set(apiKeys);
  return (req, idemKey) => {
    const apiKey = extractApiKey(req);
    if (!apiKey || !valid.has(apiKey)) return null;
    const ns = createHash("sha256").update(apiKey).digest("hex").slice(0, 16);
    return `${ns}::${idemKey}`;
  };
}

/**
 * Read the operator's API key off a proxied request, accepting either the
 * IdemStep-native `x-idem-api-key` header OR the standard `Proxy-Authorization`
 * (Basic) that Playwright sends via `proxy.username/password` (password = key).
 * Used by {@link makeAuthorizer} for transactional auth AND by the v0.8.0
 * CONNECT / non-transactional auth gates (which call the authorizer with a
 * sentinel empty idemKey purely to validate the caller's key). Returns `""`
 * when no usable credential is present.
 */
function extractApiKey(req: IncomingMessage): string {
  const raw = req.headers[IDEM_API_KEY_HEADER];
  const direct = Array.isArray(raw) ? raw[0] : raw;
  if (direct) return direct;
  const paRaw = req.headers["proxy-authorization"];
  const pa = Array.isArray(paRaw) ? paRaw[0] : paRaw;
  if (typeof pa !== "string" || !pa.toLowerCase().startsWith("basic ")) return "";
  try {
    const decoded = Buffer.from(pa.slice(6), "base64").toString("utf8");
    // Playwright sends proxy.username/password; accept either non-empty half
    // so an operator may put the key in either field (password is typical).
    // Split on the FIRST colon so a password containing colons is preserved.
    const idx = decoded.indexOf(":");
    const user = idx >= 0 ? decoded.slice(0, idx) : decoded;
    const pass = idx >= 0 ? decoded.slice(idx + 1) : "";
    return pass || user || "";
  } catch {
    return "";
  }
}

/**
 * Schedule a periodic `store.prune()` so TTL-expired committed keys are
 * reclaimed from the in-memory Map and JSON file automatically. Lookups expire
 * keys lazily, but a long-running proxy fielding many one-off transactional
 * keys (each committed once, never looked up again because the self-healing
 * retry already got its replay from the in-flight coalescing map) would
 * otherwise accumulate expired-but-not-reclaimed records forever. Returns a
 * disposer that clears the interval on shutdown. The caller gates on ttlMs:
 * pruning is only meaningful when a TTL is configured (prune() is a no-op
 * otherwise, so there is no point scheduling the interval).
 */
function schedulePrune(
  store: IdemStore,
  intervalMs: number,
  log: (line: string) => void,
): (() => void) | undefined {
  if (!Number.isFinite(intervalMs) || intervalMs <= 0) return undefined;
  const handle = setInterval(() => {
    const removed = store.prune();
    if (removed > 0) log(`prune reclaimed ${removed} expired key(s)`);
  }, intervalMs);
  // setInterval keeps the event loop alive; unref so it never blocks shutdown
  // (the SIGINT/SIGTERM handler closes the proxy and calls process.exit(0)).
  handle.unref?.();
  return () => clearInterval(handle);
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));

  // `--version` / `-v` short-circuits before the help/USAGE banner so the
  // single source of truth (src/version.ts VERSION) is reachable from the
  // CLI — pre-fix `idemstep --version` was an unknown `-`-prefixed arg that
  // fell through to the USAGE banner. The lockstep version test pins this
  // output to package.json version / site.json content_version / CHANGELOG head.
  if (args.version) {
    process.stdout.write(`idemstep ${VERSION}\n`);
    return;
  }

  if (args.help || !args.command) {
    process.stdout.write(USAGE);
    return;
  }

  if (args.command === "proxy") {
    // `proxy` is single-tenant by design: its startProxy call below passes no
    // authorizeKey, so it forwards every request without an auth check. Silently
    // ignoring --api-keys here let an operator who asked for key isolation run
    // the same open relay the flag exists to prevent; reject instead of
    // pretending (the flag is documented as hosted-only; wiring multi-tenant
    // auth into `proxy` would be a new feature).
    if (args.apiKeys !== undefined) {
      process.stderr.write(
        "idemstep proxy: --api-keys is only supported by `hosted`; " +
          "use `idemstep hosted --api-keys SPEC` for a key-authenticated proxy\n",
      );
      process.exitCode = 1;
      return;
    }
    // v0.8.0: surface durable-store errors on first occurrence DURING
    // operation (not only at startup). The store invokes this onError in
    // persist()'s catch the first time a write fails mid-session, and in
    // load() at construction — so a failing disk can no longer silently drop
    // persists and let a stale store double-submit on the next restart.
    const store = new IdemStore({
      filePath: args.store,
      ttlMs: args.ttlMs,
      onError: (message) => process.stderr.write(`idemstep proxy: ${message}\n`),
    });
    const proxy = await startProxy({
      port: args.port ?? 8473,
      host: args.host,
      store,
      https: args.https,
      upstreamTimeoutMs: args.upstreamTimeoutMs,
    });
    process.stdout.write(
      `idemstep proxy ready on http://localhost:${proxy.port}\n` +
        `point Playwright at it: { proxy: { server: "http://localhost:${proxy.port}" } }\n`,
    );
    if (args.https) {
      if (proxy.caCertPem) {
        process.stdout.write(
          "HTTPS interception ON — trust this CA in your client " +
            "(e.g. NODE_EXTRA_CA_CERTS) to accept the MITM:\n" +
            `${proxy.caCertPem}`,
        );
      } else {
        process.stderr.write(
          "warning: --https requested but HTTPS interception is unavailable " +
            "(is `openssl` installed?); serving plain http only\n",
        );
      }
    }
    const pruneLog = (line: string) => console.log(`[idemstep] ${line}`);
    const stopPrune =
      args.ttlMs && args.ttlMs > 0 && args.pruneIntervalMs && args.pruneIntervalMs > 0
        ? schedulePrune(store, args.pruneIntervalMs, pruneLog)
        : undefined;
    const shutdown = async () => {
      stopPrune?.();
      await proxy.close();
      process.exit(0);
    };
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
    return;
  }

  if (args.command === "hosted") {
    // A deployable hosted dedup proxy: the existing interception layer bound
    // to a configurable host/port with a durable JSON-file store, so a remote
    // Playwright context gets managed exactly-once without operating the proxy
    // itself. With --api-keys it is multi-tenant (per-operator API-key auth +
    // per-key IdemStore namespacing); without, single-tenant. Team plans,
    // billing, and local-library multi-user remain out of scope (future work).
    const host = args.host ?? "0.0.0.0";
    const storePath = args.store ?? "idemstep-hosted.json";
    // v0.8.0: surface durable-store errors on first occurrence DURING
    // operation (not only at startup), so a failing disk mid-session no longer
    // silently drops persists and lets a stale store double-submit on restart.
    const store = new IdemStore({
      filePath: storePath,
      ttlMs: args.ttlMs,
      onError: (message) => process.stderr.write(`idemstep hosted: ${message}\n`),
    });

    let authorizeKey: AuthorizeKey | undefined;
    let multiTenant = false;
    if (args.apiKeys !== undefined) {
      const apiKeys = loadApiKeys(args.apiKeys);
      if (apiKeys.length === 0) {
        process.stderr.write(
          `idemstep hosted: --api-keys provided no keys (got "${args.apiKeys}")\n`,
        );
        process.exitCode = 1;
        return;
      }
      authorizeKey = makeAuthorizer(apiKeys);
      multiTenant = true;
    }

    const proxy = await startProxy({
      port: args.port ?? 8473,
      host,
      store,
      https: args.https,
      authorizeKey,
      upstreamTimeoutMs: args.upstreamTimeoutMs,
    });
    const displayHost = host === "0.0.0.0" ? "<this-host>" : host;
    if (multiTenant) {
      process.stdout.write(
        `idemstep hosted dedup proxy ready on http://${host}:${proxy.port} (multi-tenant, per-key namespacing)\n` +
          `point a remote Playwright context at it: ` +
          `{ proxy: { server: "http://${displayHost}:${proxy.port}" } }\n` +
          `send x-idem-api-key: <your-key> on each transactional request; ` +
          `dedup state is isolated per key.\n` +
          `dedup state: ${storePath} (durable across restarts); ` +
          `dedup events are logged here per key as they are suppressed.\n`,
      );
    } else {
      process.stdout.write(
        `idemstep hosted dedup proxy ready on http://${host}:${proxy.port} (single-tenant, no auth)\n` +
          `point a remote Playwright context at it: ` +
          `{ proxy: { server: "http://${displayHost}:${proxy.port}" } }\n` +
          `dedup state: ${storePath} (durable across restarts); ` +
          `dedup events are logged here as they are suppressed.\n`,
      );
    }
    if (args.https) {
      if (proxy.caCertPem) {
        process.stdout.write(
          "HTTPS interception ON — trust this CA in your remote client " +
            "(e.g. NODE_EXTRA_CA_CERTS) to accept the MITM:\n" +
            `${proxy.caCertPem}`,
        );
      } else {
        process.stderr.write(
          "warning: --https requested but HTTPS interception is unavailable " +
            "(is `openssl` installed?); serving plain http only\n",
        );
      }
    }
    const pruneLog = (line: string) => console.log(`[idemstep] ${line}`);
    const stopPrune =
      args.ttlMs && args.ttlMs > 0 && args.pruneIntervalMs && args.pruneIntervalMs > 0
        ? schedulePrune(store, args.pruneIntervalMs, pruneLog)
        : undefined;
    const shutdown = async () => {
      stopPrune?.();
      await proxy.close();
      process.exit(0);
    };
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
    return;
  }

  process.stderr.write(`idemstep: unknown command "${args.command}"\n\n${USAGE}`);
  process.exitCode = 1;
}

// Only run the CLI when executed directly (not when imported as a library).
// `import.meta.url` is URL-encoded and symlink-realpath-resolved, so the
// comparison must be too: a bare `file://${process.argv[1]}` string-concat is
// neither, and mismatches whenever argv[1] contains a space (literal space vs
// %20) or crosses a symlink (e.g. /tmp → /private/tmp on macOS) — `main()`
// then silently no-ops and `idemstep proxy` / `hosted` prints nothing. We
// realpath argv[1] first (so a symlinked entry matches the resolved module
// URL), then build a proper file: URL via `pathToFileURL` (handles spaces,
// relative paths, and Windows drive letters). The `endsWith("idemstep")`
// fallback still covers the published bin symlink, whose argv[1] is the
// symlink name rather than this module's path.
function invokedDirectly(): boolean {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  if (entry.endsWith("idemstep")) return true; // published bin symlink
  let real = entry;
  try {
    real = realpathSync(entry);
  } catch {
    // entry path missing or unresolvable — fall back to the literal entry so
    // this edge never throws; the equality check simply fails instead.
    real = entry;
  }
  return pathToFileURL(real).href === import.meta.url;
}

if (invokedDirectly()) {
  main().catch((err) => {
    process.stderr.write(`idemstep: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  });
}
