import http from "node:http";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";
import { execFile, execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { URL } from "node:url";
import { IdemStore, type CachedResponse } from "./store.js";
import { requestSignature, type IdemKey } from "./key.js";
import { IDEM_KEY_HEADER, IDEM_API_KEY_HEADER, IDEM_REPLAYED_HEADER, type AuthorizeKey } from "./proxy.js";

/**
 * HTTPS / CONNECT tunnel support for the IdemStep proxy.
 *
 * The plain-HTTP proxy in proxy.ts can only dedup plaintext fixtures: a browser
 * pointed at it sends real checkout traffic over HTTPS via a `CONNECT host:443`
 * tunnel, which proxy.ts does not terminate. This module adds that path. On a
 * CONNECT it establishes a locally-trusted MITM TLS session (a per-host leaf
 * cert signed by a process-local CA), decrypts the tunneled request, and runs
 * the SAME x-idem-key dedup/replay logic the plaintext proxy uses:
 *
 *   - committed-key suppression: a later request carrying an already-committed
 *     idempotency key is a duplicate of one logical action — its cached response
 *     is replayed and nothing is forwarded upstream;
 *   - in-flight coalescing: a second same-key request arriving before the first
 *     settles awaits and replays the first's response instead of double-POSTing.
 *
 * Pass-through ONLY. The tunnel reads `x-idem-key` and replays cached responses;
 * it NEVER rewrites, injects, or mutates request bodies, headers, tokens,
 * CSRF/anti-bot fields, or any other payload content. Anti-bot / token rewriting
 * is explicitly out of scope.
 *
 * The MITM requires the client to trust the tunnel's CA — exactly like any
 * developer MITM proxy. {@link CertAuthority.caCertPem} exposes the CA cert so a
 * test or example can pass it to the client (e.g. Node's `NODE_EXTRA_CA_CERTS`
 * or a Playwright `ignoreHTTPSErrors`).
 */

export interface ConnectTunnelOptions {
  /** Store backing the dedup decision (shared with the plaintext proxy). */
  store: IdemStore;
  /** Certificate authority minting per-host leaf certs for the MITM. */
  ca: CertAuthority;
  /**
   * TLS options for the upstream leg (proxy → real https site). `ca` trusts a
   * private upstream CA; `rejectUnauthorized: false` accepts self-signed
   * upstreams (tests/dev). Public https sites need neither.
   */
  upstreamTls?: { ca?: string | string[] | Buffer | Buffer[]; rejectUnauthorized?: boolean };
  /**
   * Upstream forward idle timeout in milliseconds, mirroring
   * {@link ProxyOptions.upstreamTimeoutMs}. Bounds the CONNECT-tunnel forward
   * so a stalled https backend (accepts the TLS connection then never responds)
   * cannot hang the tunnel client, leak a poison-pending record, and coalesce a
   * same-key retry onto a hung forward over TLS. Defaults to 30000ms when
   * omitted (the proxy always passes a concrete value).
   */
  upstreamTimeoutMs?: number;
  /** Logger; a no-op when omitted. */
  log?: (line: string) => void;
  /** Called when a duplicate is suppressed, so the proxy can count it. */
  onSuppressed?: () => void;
  /**
   * Multi-tenant auth + per-operator key namespacing hook (mirrors
   * {@link ProxyOptions.authorizeKey}). When set, the tunnel authenticates each
   * transactional request and namespaces its idempotency key by the operator,
   * so HTTPS traffic through the CONNECT tunnel is isolated per tenant exactly
   * like the plaintext path. When omitted, the raw `x-idem-key` is used
   * verbatim.
   */
  authorizeKey?: AuthorizeKey;
}

/**
 * A process-local certificate authority. Mints a self-signed CA once, then
 * issues (and caches) a leaf certificate per upstream host so the tunnel can
 * present a name-matching cert during the MITM TLS handshake.
 *
 * Backed by the system `openssl` binary (universally present in dev/CI), so no
 * runtime npm dependency is added — IdemStep stays dependency-light.
 *
 * The CA itself is minted synchronously at startup (one-time init cost).
 * Leaf minting is ASYNC: {@link contextFor} returns a promise and runs its
 * openssl work via `execFile`, so the Node event loop is never blocked by an
 * RSA keygen. Pre-fix (v0.11.0 and earlier) `contextFor` ran three
 * `execFileSync` calls (genrsa + CSR + sign) inline in the CONNECT handler —
 * blocking the whole event loop for the mint's duration (hundreds of ms on a
 * slow CI runner, where the first tunnel request's first-chunk latency
 * breached the streaming test's threshold and red the main-branch CI), and
 * stalling every other connection the proxy was serving. The mint now
 * completes before the "200 Connection Established" response is written (the
 * client's TLS handshake needs the leaf cert anyway) and concurrent first
 * CONNECTs to the same host share one in-flight mint.
 */
export class CertAuthority {
  private readonly dir: string;
  private readonly caKeyPath: string;
  private readonly caCertPath: string;
  /** PEM of the CA certificate; trust this in the client to accept the MITM. */
  readonly caCertPem: string;
  private readonly leaves = new Map<string, tls.SecureContext>();
  /** In-flight mints per host, so concurrent CONNECTs share one mint. */
  private readonly minting = new Map<string, Promise<tls.SecureContext>>();

  constructor() {
    this.dir = mkdtempSync(join(tmpdir(), "idemstep-ca-"));
    this.caKeyPath = join(this.dir, "ca.key");
    this.caCertPath = join(this.dir, "ca.crt");
    openssl([
      "req", "-x509", "-newkey", "rsa:2048",
      "-keyout", this.caKeyPath, "-out", this.caCertPath,
      "-days", "3650", "-nodes", "-subj", "/CN=idemstep-local-ca",
    ]);
    this.caCertPem = readFileSync(this.caCertPath, "utf8");
  }

  /** A TLS SecureContext presenting a leaf cert valid for `host` (cached). */
  async contextFor(host: string): Promise<tls.SecureContext> {
    const cached = this.leaves.get(host);
    if (cached) return cached;
    const inflight = this.minting.get(host);
    if (inflight) return inflight;

    const minted = this.mintLeaf(host);
    this.minting.set(host, minted);
    try {
      const ctx = await minted;
      this.leaves.set(host, ctx);
      return ctx;
    } finally {
      // Drop the in-flight entry on success AND failure, so a failed mint
      // (missing openssl mid-flight, full disk) can be retried on the next
      // CONNECT instead of caching the rejection forever.
      this.minting.delete(host);
    }
  }

  /** Remove the on-disk key/cert material. */
  dispose(): void {
    rmSync(this.dir, { recursive: true, force: true });
  }

  /**
   * Mint one leaf certificate for `host`: keygen + CSR in a single openssl
   * process (`req -new -newkey -nodes`), then one CA-signing process. Two
   * async execs, no event-loop blocking; the extfile SAN matches the old
   * three-call chain's output (same leaf shape, one fewer fork).
   */
  private async mintLeaf(host: string): Promise<tls.SecureContext> {
    const keyPath = join(this.dir, `${safe(host)}.key`);
    const csrPath = join(this.dir, `${safe(host)}.csr`);
    const certPath = join(this.dir, `${safe(host)}.crt`);
    const extPath = join(this.dir, `${safe(host)}.ext`);

    await opensslAsync([
      "req", "-new", "-newkey", "rsa:2048", "-nodes",
      "-keyout", keyPath, "-out", csrPath, "-subj", `/CN=${host}`,
    ]);
    writeFileSync(extPath, sanForHost(host), "utf8");
    await opensslAsync([
      "x509", "-req", "-in", csrPath,
      "-CA", this.caCertPath, "-CAkey", this.caKeyPath, "-CAcreateserial",
      "-out", certPath, "-days", "825", "-extfile", extPath,
    ]);

    const ctx = tls.createSecureContext({
      key: readFileSync(keyPath),
      cert: readFileSync(certPath),
    });
    return ctx;
  }
}

/**
 * Wire CONNECT tunneling onto an http server. Returns a disposer that detaches
 * the listener. The tunnel shares `store` with the plaintext proxy so dedup
 * state is unified across http and https traffic.
 */
export function attachConnectTunnel(
  server: http.Server,
  options: ConnectTunnelOptions,
): () => void {
  const log = options.log ?? (() => {});
  const onConnect = async (
    req: http.IncomingMessage,
    clientSocket: net.Socket,
    head: Buffer,
  ): Promise<void> => {
    // v0.8.0: when multi-tenant auth is configured, authenticate the CONNECT
    // request ITSELF — not only the inner transactional request. Pre-fix
    // onConnect wrote "200 Connection Established" for any caller, so the
    // multi-tenant hosted proxy (bound 0.0.0.0) was an open relay: an
    // unauthenticated remote client could CONNECT to arbitrary host:port
    // (SMTP relay / internal SSH / anonymizing proxy) and the per-operator
    // auth+namespacing --api-keys advertises was bypassable. The authorizer
    // reads x-idem-api-key OR Proxy-Authorization (Basic, which Playwright
    // sends via proxy.username/password); a missing/unknown key is rejected
    // 407. Calling it with a sentinel empty idemKey discards the (unused)
    // namespace and keeps only the null/non-null validity check. Single-tenant
    // mode (no authorizeKey) is unchanged.
    if (options.authorizeKey && options.authorizeKey(req, "") === null) {
      clientSocket.end(
        'HTTP/1.1 407 Proxy Authentication Required\r\n' +
          'Proxy-Authenticate: Basic realm="idemstep"\r\n\r\n',
      );
      return;
    }

    const [host, portStr] = (req.url ?? "").split(":");
    const port = Number(portStr) || 443;
    if (!host) {
      clientSocket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
      return;
    }

    clientSocket.on("error", () => clientSocket.destroy());

    // Mint the leaf cert BEFORE answering the CONNECT: the mint is async
    // (openssl via execFile) so the event loop keeps serving other connections
    // while it runs, and the client's TLS handshake needs the cert anyway, so
    // waiting here costs nothing the handshake wouldn't. Pre-fix the mint ran
    // synchronously right AFTER "200 Connection Established" was written,
    // blocking the whole event loop — the root cause of the red main-branch CI
    // (the tunnel streaming test's first chunk arrived 534ms into the request,
    // past its 400ms threshold, on a 2-core runner).
    let context: tls.SecureContext;
    try {
      context = await options.ca.contextFor(host);
    } catch (err) {
      log(`leaf mint failed for ${host}: ${err instanceof Error ? err.message : String(err)}`);
      if (!clientSocket.destroyed) {
        clientSocket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
      }
      return;
    }
    // The client may have given up (or the socket died) during the mint.
    if (clientSocket.destroyed) return;

    clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");

    // Terminate TLS locally with the minted leaf cert for this host (the MITM).
    const tlsSocket = new tls.TLSSocket(clientSocket, {
      isServer: true,
      secureContext: context,
    });
    if (head.length) tlsSocket.unshift(head);
    tlsSocket.on("error", () => tlsSocket.destroy());

    // Serve the decrypted requests with the dedup-aware handler, forwarding
    // each to the real upstream over a fresh TLS connection.
    const inner = http.createServer(
      tunnelHandler(host, port, options, log, options.upstreamTls),
    );
    inner.emit("connection", tlsSocket);
    log(`CONNECT tunnel established to ${host}:${port}`);
  };

  server.on("connect", onConnect);
  return () => server.removeListener("connect", onConnect);
}

interface TunnelState {
  store: IdemStore;
  inflight: Map<IdemKey, Promise<CachedResponse>>;
  onSuppressed?: () => void;
}

const tunnelStates = new WeakMap<ConnectTunnelOptions, TunnelState>();

function tunnelHandler(
  host: string,
  port: number,
  options: ConnectTunnelOptions,
  log: (line: string) => void,
  upstreamTls: ConnectTunnelOptions["upstreamTls"],
): http.RequestListener {
  let state = tunnelStates.get(options);
  if (!state) {
    state = { store: options.store, inflight: new Map(), onSuppressed: options.onSuppressed };
    tunnelStates.set(options, state);
  }
  const { store } = state;

  return (req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const rawBody = Buffer.concat(chunks);
      let idemKey = headerValue(req.headers[IDEM_KEY_HEADER]);
      const target = `https://${host}:${port}${req.url ?? "/"}`;

      // Non-transactional traffic (no idempotency key) tunnels through
      // untouched — EXCEPT in multi-tenant mode, where it must carry a valid
      // API key too. Pre-fix this path forwarded untouched, so omitting
      // x-idem-key bypassed the per-operator auth entirely (open relay). v0.8.0
      // requires the key here as well (401 on a missing/unknown key); the
      // authorizer accepts x-idem-api-key OR Proxy-Authorization. Single-tenant
      // mode (no authorizeKey) is unchanged.
      if (!idemKey) {
        if (options.authorizeKey && options.authorizeKey(req, "") === null) {
          if (!res.headersSent) {
            res.writeHead(401).end(
              "idemstep tunnel: unauthorized (valid x-idem-api-key required for non-transactional traffic)",
            );
          }
          return;
        }
        forwardHttps(host, port, req, rawBody, res, null, store, log, upstreamTls, options.upstreamTimeoutMs).catch(() => {});
        return;
      }

      // Multi-tenant: authenticate the operator and namespace the idempotency key
      // (mirrors the plaintext proxy's authorizeKey hook) so HTTPS traffic
      // through the tunnel is isolated per tenant too. A null return is a 401.
      if (options.authorizeKey) {
        const authorized = options.authorizeKey(req, idemKey);
        if (authorized === null) {
          if (!res.headersSent) {
            res.writeHead(401).end("idemstep tunnel: unauthorized (valid x-idem-api-key required)");
          }
          return;
        }
        idemKey = authorized;
      }

      const sig = requestSignature({
        method: req.method ?? "GET",
        url: target,
        body: rawBody.length ? rawBody : null,
      });

      // Already-committed key → replay the cached response, never re-forward
      // (the key denotes one logical action regardless of any body drift).
      const existing = store.get(idemKey);
      if (existing?.status === "committed" && existing.cachedResponse) {
        state.onSuppressed?.();
        log(`tunnel suppressed duplicate key=${idemKey} sig=${sig.slice(0, 12)}`);
        replay(res, existing.cachedResponse);
        return;
      }

      // A forward for this key is mid-flight → coalesce and replay its response.
      const pending = state.inflight.get(idemKey);
      if (pending) {
        state.onSuppressed?.();
        log(`tunnel coalescing concurrent duplicate key=${idemKey}`);
        pending.then(
          (cached) => replay(res, cached),
          () => {
            if (!res.headersSent) res.writeHead(502).end("idemstep tunnel upstream error");
          },
        );
        return;
      }

      store.begin(idemKey, headerValue(req.headers["x-idem-label"]) ?? "step");
      store.setRequestSig(idemKey, sig);
      log(`tunnel forwarding key=${idemKey} sig=${sig.slice(0, 12)} -> ${target}`);
      const settled = forwardHttps(host, port, req, rawBody, res, { idemKey, sig }, store, log, upstreamTls, options.upstreamTimeoutMs);
      state.inflight.set(idemKey, settled);
      // Swallow the rejection: the upstream-error / response-stream-error path
      // already wrote the 502 to `res` and released the pending record. Without
      // this the rejection surfaces as an unhandled rejection (mirrors the
      // plaintext proxy's `settled.catch(() => {})`). Coalesced waiters observe
      // it via their own `.then(_, onError)` handler registered above.
      settled
        .catch(() => {})
        .finally(() => {
          if (state!.inflight.get(idemKey) === settled) state!.inflight.delete(idemKey);
        });
    });
    req.on("error", () => {
      if (!res.headersSent) res.writeHead(400).end();
    });
  };
}

interface CommitContext {
  idemKey: IdemKey;
  sig: string;
}

function forwardHttps(
  host: string,
  port: number,
  req: http.IncomingMessage,
  body: Buffer,
  res: http.ServerResponse,
  commit: CommitContext | null,
  store: IdemStore,
  log: (line: string) => void,
  upstreamTls: ConnectTunnelOptions["upstreamTls"],
  upstreamTimeoutMs?: number,
): Promise<CachedResponse> {
  return new Promise<CachedResponse>((resolve, reject) => {
    const url = new URL(`https://${host}:${port}${req.url ?? "/"}`);

    // Pass headers through unmodified except the idem control headers, which are
    // internal to the proxy and must not leak upstream. NO body/token rewriting.
    // `x-idem-target` is in that set too: the tunnel's upstream comes from the
    // CONNECT authority, never from the header, so forwarding it would leak the
    // proxy-control origin to the real site (parity with the plaintext proxy's
    // forward(), which strips the same list).
    // Proxy-Authorization is hop-by-hop per RFC 7230 §6.1 and is stripped here for
    // parity with the plaintext proxy's forward() — a proxy must not forward it
    // upstream. (The browser's end-to-end HTTPS request does not normally carry
    // it, but the strip is defensive and keeps the two forward paths consistent.)
    const outHeaders = { ...req.headers } as Record<string, string | string[] | undefined>;
    delete outHeaders[IDEM_KEY_HEADER];
    delete outHeaders[IDEM_API_KEY_HEADER];
    delete outHeaders["x-idem-label"];
    delete outHeaders["x-idem-target"];
    delete outHeaders["proxy-connection"];
    delete outHeaders["proxy-authorization"];
    outHeaders.host = url.host;

    // One settled flag guards the whole forward so the request-level and
    // response-level error paths never double-write `res`, double-release the
    // record, or settle the promise twice (mirrors the plaintext proxy).
    let settled = false;
    const fail = (err: Error, where: "request" | "response"): void => {
      if (settled) return;
      settled = true;
      log(`tunnel upstream ${where} error for ${host}:${port}: ${err.message}`);
      // Release the pending record so a flaky upstream cannot leak an
      // un-expirable poison-pending key (mirrors the plaintext proxy).
      if (commit) store.delete(commit.idemKey);
      if (!res.headersSent) res.writeHead(502).end(`idemstep tunnel upstream error: ${err.message}`);
      // v0.9.0 streaming path (commit === null) calls res.writeHead on the
      // response event and streams chunks via res.write BEFORE "end", so a
      // mid-stream "error"/"aborted" finds res.headersSent already true — the 502
      // above is (correctly) skipped, but without this the partial response is
      // never ended and the tunnel client hangs until its own timeout. End it
      // here (mirrors the plaintext proxy's forward()). The buffering path sends
      // headers only at "end", so this else is dead there; `settled` guarantees
      // res.end() fires once.
      else res.end();
      reject(err);
    };

    const upstream = https.request(
      url,
      {
        method: req.method,
        headers: outHeaders,
        ca: upstreamTls?.ca,
        rejectUnauthorized: upstreamTls?.rejectUnauthorized,
      },
      (upRes) => {
        // Non-transactional tunnel traffic (commit === null) is meant to pass
        // through untouched. Pre-fix this branch buffered the entire upstream
        // body and only called res.end() on "end" — so a non-transactional
        // SSE / streaming response over the tunnel that never emits "end" left
        // the tunnel client hanging indefinitely. Stream it through instead
        // (mirrors the plaintext proxy's forward()): write status + headers on
        // the response event, each chunk via res.write as it arrives, res.end()
        // on "end". The buffer-then-cache-and-commit path stays only for
        // commit !== null, where the full body is needed for replay.
        if (!commit) {
          res.writeHead(upRes.statusCode ?? 200, snapshotHeaders(upRes.headers));
          upRes.on("data", (c: Buffer) => res.write(c));
          upRes.on("end", () => {
            if (settled) return;
            settled = true;
            res.end();
            // Non-transactional callers ignore the resolved value; settle the
            // promise so the .catch handler / finally cleanup runs. No caching
            // occurs (commit is null).
            resolve({
              status: upRes.statusCode ?? 200,
              headers: snapshotHeaders(upRes.headers),
              bodyBase64: "",
            });
          });
          upRes.on("error", (err) => fail(err, "response"));
          upRes.on("aborted", () => fail(new Error("upstream response aborted"), "response"));
          return;
        }

        const chunks: Buffer[] = [];
        upRes.on("data", (c: Buffer) => chunks.push(c));
        upRes.on("end", () => {
          if (settled) return;
          settled = true;
          const respBody = Buffer.concat(chunks);
          const cached: CachedResponse = {
            status: upRes.statusCode ?? 200,
            headers: snapshotHeaders(upRes.headers),
            bodyBase64: respBody.toString("base64"),
          };
          if (commit) {
            store.setCachedResponse(commit.idemKey, cached);
            // Commit WITHOUT a result (network-commit, not the user-facing
            // return value) — the wrapper's setResult publishes fn's real result
            // on this shared store. Mirrors the plaintext proxy's forward().
            store.commit(commit.idemKey);
            log(`tunnel committed key=${commit.idemKey} status=${cached.status}`);
          }
          res.writeHead(upRes.statusCode ?? 200, snapshotHeaders(upRes.headers));
          res.end(respBody);
          resolve(cached);
        });
        // A truncated / prematurely-closed upstream response never emits "end";
        // without these the promise never settles and `res` never ends, so the
        // client hangs until its own timeout. Treat the response stream's
        // "error"/"aborted" like the request-level error (v0.4.0 response-leg
        // hardening, parity with the plaintext proxy's forward()).
        upRes.on("error", (err) => fail(err, "response"));
        upRes.on("aborted", () => fail(new Error("upstream response aborted"), "response"));
      },
    );

    upstream.on("error", (err) => fail(err, "request"));

    // Bound the upstream forward with an idle timeout so a stalled https backend
    // (accepts the TLS connection then never responds) cannot hang the tunnel
    // client, leak an un-expirable poison-pending record, and coalesce a
    // same-key retry onto a never-settling promise — the TLS analogue of the
    // plaintext proxy's forward() timeout. Routes through the EXISTING `fail()`
    // path (store.delete + 502 + reject) and destroys the upstream socket; the
    // `settled` flag makes the callback a no-op if the response already settled.
    const timeoutMs = upstreamTimeoutMs ?? 30000;
    if (timeoutMs > 0) {
      upstream.setTimeout(timeoutMs, () => {
        if (settled) return;
        fail(new Error(`upstream timeout after ${timeoutMs}ms`), "request");
        upstream.destroy();
      });
    }

    if (body.length) upstream.write(body);
    upstream.end();
  });
}

function replay(res: http.ServerResponse, cached: CachedResponse): void {
  // Spread cached.headers (values may be string[] e.g. set-cookie); writeHead
  // emits one header line per array element, so a replayed duplicate carries
  // the same multi-valued headers as the original forward (v0.6.0: previously
  // the cache joined arrays into one comma-joined string, mangling multi-cookie
  // responses on the replay path).
  res.writeHead(cached.status, { ...cached.headers, [IDEM_REPLAYED_HEADER]: "true" });
  res.end(Buffer.from(cached.bodyBase64, "base64"));
}

function headerValue(v: string | string[] | undefined): string | undefined {
  return Array.isArray(v) ? v[0] : v;
}

/**
 * Snapshot the upstream response headers into the cache. Array-valued headers
 * (notably `set-cookie`, which Node's http module collects into a string[]) are
 * PRESERVED as arrays — `res.writeHead` emits one header line per array
 * element, so a replayed duplicate carries the same multi-valued headers as the
 * original forward. Collapsing arrays into a comma-joined string (the v0.5.0
 * behaviour) mangled multi-cookie responses on BOTH the first HTTPS forward and
 * the replay path: per RFC 6265 a comma-joined Set-Cookie cannot be reliably
 * split because cookie values may contain commas (e.g.
 * `Expires=Wed, 09-Jun-2021 ...`).
 */
function snapshotHeaders(
  headers: http.IncomingHttpHeaders,
): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  for (const [k, v] of Object.entries(headers)) {
    if (v === undefined) continue;
    out[k] = v;
  }
  return out;
}

/** A SAN extension config naming the host (as IP or DNS, as appropriate). */
function sanForHost(host: string): string {
  return net.isIP(host)
    ? `subjectAltName=IP:${host}\n`
    : `subjectAltName=DNS:${host}\n`;
}

/** Filesystem-safe slug of a host for cert filenames. */
function safe(host: string): string {
  return host.replace(/[^a-zA-Z0-9.-]/g, "_");
}

function openssl(args: string[]): void {
  execFileSync("openssl", args, { stdio: ["ignore", "ignore", "ignore"] });
}

/**
 * Async openssl invocation for the per-request leaf mint. `execFile` (not
 * `execFileSync`) so the RSA keygen subprocess never blocks the event loop —
 * the CONNECT handler awaits this while other connections keep flowing (the
 * fix for the sync mint that red the main-branch CI; see CertAuthority).
 */
function opensslAsync(args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile("openssl", args, (err: Error | null) => (err ? reject(err) : resolve()));
  });
}
