# Changelog

All notable changes to this project are documented here. The format is based on
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and this project adheres
to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.14.0] - 2026-12-10

Correctness and configuration-honesty release. Three CLI paths silently ran a
different mode than the one the operator asked for: a value-taking flag with no
value (or a non-numeric numeric flag) downgraded the requested auth, TTL or
upstream-timeout bound to "off", and `idemstep proxy --api-keys` served an
unauthenticated proxy while the operator believed it was key-protected. On the
exactly-once path, a same-key duplicate arriving between the proxy's
network-commit and the wrapper's `setResult` replayed `undefined` instead of the
in-flight result. The CONNECT tunnel also forwarded the `x-idem-target`
proxy-control header to the real HTTPS site, which the plaintext forward strips.

### Fixed

- **A flag value the CLI cannot honor is a usage error.** `parseArgs` consumed
  every value with a raw `argv[++i]` and never validated it. `hosted
  --api-keys` (no value) yielded `undefined`, which reads as "flag not passed",
  and started a single-tenant, unauthenticated proxy on `0.0.0.0`; `proxy
  --store` silently ran without persistence. A non-numeric numeric value became
  `NaN`, which every downstream guard reads as "off": `--ttl 10s` kept keys
  forever and `--upstream-timeout 30s` dropped the v0.7.0 idle-forward bound
  that keeps a stalled backend from leaking a poison-pending record. Flags now
  take their value through `takeValue` / `takeNumber`, which reject a missing
  value and a negative/non-finite number with a message naming the flag
  (`--port 0`, `--ttl 0`, `--prune-interval 0` and `--upstream-timeout 0` stay
  legal where the help documents them as "off"/"keep forever").

- **`idemstep proxy` rejects `--api-keys` instead of ignoring it.** The flag is
  parsed for every command and documented as `(hosted only)`, but the `proxy`
  branch never read it and called `startProxy` without an `authorizeKey` hook —
  the proxy forwarded every request with no credential check while the operator
  believed it was key-protected. `proxy` now exits 1 with a pointer to
  `idemstep hosted --api-keys SPEC`; the `hosted` path is unchanged.

- **A duplicate replays `fn`'s result after the proxy's network-commit.**
  `IdemStore.commit` dropped the in-flight promise, and the proxy commits a key
  without a result as soon as the upstream response lands (while `fn` is still
  running). A same-key duplicate in that window took `idemStep`'s committed fast
  path and replayed `undefined`. The commit now keeps the in-flight handle until
  the winning wrapper publishes the result, and `idemStep` consults the
  in-flight call before falling back to a committed record whose result is still
  absent, so the duplicate resolves with the real value. A `fn` that genuinely
  returns `undefined` still replays `undefined`.

- **The CONNECT tunnel strips `x-idem-target`.** The plaintext forward deletes
  it with the other idem control headers, but `forwardHttps` stopped after
  `x-idem-label`, so a tunneled request leaked the proxy's intended upstream
  origin to the real HTTPS site. The tunnel resolves its upstream from the
  CONNECT authority and now strips the header too.

[0.14.0]: https://github.com/SuperMarioYL/idemstep/releases/tag/v0.14.0

## [0.13.0] - 2026-11-03

Correctness release for the exactly-once core, plus the remaining version-metadata
gaps. The wrapper's rejection path deleted a key's record unconditionally, so on
the documented shared-store path (wrapper and proxy on one `IdemStore`) a throw
after the proxy had already committed the network side effect erased the dedup
entry and the next retry forwarded again — a double submit. `canonicalizeBody`
also promised JSON-key-order independence but returned `Buffer` bodies verbatim,
and Buffers are exactly what the proxy hashes. `package-lock.json` still carried
the previous release's version, which the lockstep guard never checked, and the
CLI help still promised team/billing support in a release that shipped seven
minors earlier.

### Fixed

- **A committed key survives a post-commit `fn` rejection.** `idemStep`'s catch
  block called `store.delete(key)` with no status check. That was written for the
  v0.4.0 poison-pending fix, where the record is always `pending` — but on the
  shared-store path the proxy commits the key as soon as the upstream response
  lands, i.e. while `fn` is still running. A later throw (post-response
  validation, a body-parse failure) therefore deleted a **committed** record, and
  the next same-key retry forwarded a second time. The catch now releases only a
  still-`pending` record (preserving the no-poison-pending guarantee) and, for a
  committed record, drops just the stale in-flight handle.

- **`canonicalizeBody` canonicalizes `Buffer` bodies.** The Buffer branch
  returned `body.toString("utf8")`, bypassing the JSON parse and key-sorting the
  string and object branches apply, so `requestSignature` was byte-order
  sensitive for the raw-body Buffers the proxy hashes on every forward. Buffer
  input now runs through the same string branch; non-JSON buffers keep the raw
  text fallback. The old test passed only because its single-key fixture has no
  reorderable keys.

- **`package-lock.json` is part of the version lockstep.** The shipped v0.12.0
  tag's lockfile declared `0.11.0` in both its root `version` and
  `packages[""].version` while `package.json` said `0.12.0`; the v0.11.0 guard
  compared every surface except the lockfile. Both fields are aligned and
  `test/version.test.ts` now asserts them against the single version constant,
  so the next bump cannot miss them.

- **The CLI help no longer promises a past release.** `idemstep --help` still
  described team plans, billing and local-library multi-user as "remain future
  v0.6.0+". It now states the same scope without a version promise; behaviour is
  unchanged.

[0.13.0]: https://github.com/SuperMarioYL/idemstep/releases/tag/v0.13.0

## [0.12.0] - 2026-09-23

Reliability release that closes the red main-branch CI. The MITM leaf-cert
mint ran three synchronous `execFileSync("openssl", ...)` subprocesses
(RSA-2048 keygen + CSR + CA-sign) inline in the CONNECT handler — blocking the
whole Node event loop for the mint's duration — which pushed the HTTPS-tunnel
streaming test's first-chunk latency to 534ms against its 400ms threshold on
2-core CI runners and failed the `CI` workflow on every recent main push (the
v0.5.0 amendment had deferred this exact finding pending corroboration; the
observed red CI is that corroboration). This release also surfaces the
per-release progression v0.7-v0.12 in both READMEs, whose roadmap had gone
quiet at v0.6.

### Fixed

- **The MITM leaf-cert mint no longer blocks the event loop.**
  `CertAuthority.contextFor()` now mints each leaf asynchronously (`execFile`):
  keygen + CSR collapse into one openssl process (`req -new -newkey -nodes`)
  and the CA-sign stays a second, so two async execs replace the three
  synchronous ones. The CONNECT handler awaits the mint before writing
  "200 Connection Established" and creating the TLS socket (the handshake
  needs the cert anyway), concurrent first CONNECTs to the same host share one
  in-flight mint, a failed mint is retried on the next CONNECT instead of
  caching the rejection, and a client socket that dies during the mint is
  detected instead of written to. The tunnel streaming test now measures a
  warmed connection — the one-time per-host mint is paid untimed — so the
  strict streaming-vs-buffering assertion no longer depends on RSA keygen
  speed while still failing if buffering ever regresses.

- **README / README.zh-CN release progression refreshed.** Both READMEs'
  roadmap narrative stalled at v0.6 while the changelog shipped v0.7-v0.12.
  The "Limits and next steps" / 限制与后续方向 sections now summarize what
  each release from v0.7 to v0.12 changed, keeping the marketed copy in
  lockstep with the changelog (the README half of the v0.11.0
  version-drift pass that was explicitly deferred to a future documentation
  pass).

[0.12.0]: https://github.com/SuperMarioYL/idemstep/releases/tag/v0.12.0

## [0.11.0] - 2026-09-07

Version-surface integrity release. Closes the version-drift the bug-hunter found
on the shipped v0.10.0 tag: the `CHANGELOG.md` head had stalled at `[0.7.0]`
across the v0.8.0/v0.9.0/v0.10.0 releases, the live `web/site.json`
`content_version` was stale at `v0.9.0` (one release behind `package.json`
`0.10.0`), and the CLI had no `--version` surface at all — `idemstep --version`
fell through to the USAGE banner. This release backfills the missing changelog
entries, adds a single-source-of-truth `VERSION` constant and a `--version` /
`-v` flag, and pins all version surfaces together with a lockstep test so the
drift cannot silently recur.

### Added

- **`--version` / `-v` CLI flag + `src/version.ts` `VERSION` constant.** The
  CLI had no version surface: `parseArgs` had no `--version`/`-v` branch, so
  `idemstep --version` was an unknown `-`-prefixed arg, `out.command` stayed
  undefined, and `main()` printed the USAGE banner instead of a version. There
  was no `VERSION` file, no version constant exported, and no version test.
  `src/version.ts` now exports `VERSION` as the single source of truth;
  `--version` / `-v` prints `idemstep <VERSION>` and exits; `VERSION` is
  re-exported from `src/index.ts`. A new `test/version.test.ts` asserts
  `VERSION == package.json version == idemstep --version output ==
  web/site.json content_version == CHANGELOG head` — a guard that fails on the
  shipped v0.10.0 tag (no `--version`; site `v0.9.0` != `0.10.0`; CHANGELOG
  `[0.7.0]` != `0.10.0`), proving the drift was real.

### Fixed

- **Backfilled the `CHANGELOG.md` head that stalled at `[0.7.0]`.** The
  v0.8.0, v0.9.0, and v0.10.0 releases were entirely undocumented in the
  changelog — a reader opening `CHANGELOG.md` on the shipped v0.10.0 tag could
  not discover that v0.8.0 surfaced mid-session persist errors and closed the
  hosted CONNECT open relay, that v0.9.0 streamed non-transactional upstream
  responses and stripped `Proxy-Authorization` before forwarding, or that
  v0.10.0 caught the non-transactional forward unhandled rejection and
  terminated the mid-stream streaming client. The three missing entries are
  backfilled below (dated per the release log) and the `[0.6.0]` link reference
  is added so no changelog heading is a dangling reference.

- **Aligned the stale `web/site.json` `content_version`.** It was `v0.9.0`
  while `package.json` was `0.10.0`; the live site marketed a version one
  release behind the shipped code. It is now `v0.11.0`, in lockstep with the
  package version (the lockstep version test tolerates the `v` prefix the
  established site pattern uses).

[0.11.0]: https://github.com/SuperMarioYL/idemstep/releases/tag/v0.11.0

## [0.10.0] - 2026-08-27

Correctness release. Closes two high-severity defects in the v0.9.0 streaming
path: an unhandled rejection that crashed the whole proxy process on any
non-transactional GET/page-load whose upstream errored, and a mid-stream
streaming hang where the client was left waiting until its own timeout.

### Fixed

- **Catch the non-transactional `forward()`'s rejection so an upstream error no
  longer crashes the proxy process.** The plaintext proxy's non-transactional
  `forward()` call (no `x-idem-key`) was fire-and-forget with no `.catch()`, so
  any upstream error rejected the forward promise unhandled and (under Node's
  default `--unhandled-rejections=throw`) crashed the process. `forward()`
  rejects via `fail()` on every upstream error — the request-leg
  `upstream.on("error")`, the response-leg `upRes.on("error")`/`"aborted"` in
  both the streaming and buffering branches, and the idle `upstream.setTimeout`
  expiry — and `fail()` already wrote the 502 to `res` and released the pending
  record, so the rejection carried no useful work. The transactional call site
  and the CONNECT tunnel's non-transactional call site both already caught;
  only the plaintext proxy's non-transactional site was missing it. A
  `.catch(() => {})` is now attached there, mirroring the tunnel path. Any
  non-transactional upstream error (a dead asset host, a DNS hiccup, or an
  idle-timeout on a GET/page-load forwarded through the proxy) no longer takes
  down exactly-once for every tenant of the 0.0.0.0-bound hosted proxy.

- **Terminate the client response when a non-transactional streaming upstream
  errors/aborts mid-stream so the client no longer hangs.** The v0.9.0
  streaming change moved response header-sending to the response event, so a
  mid-stream upstream error/abort left the client response hanging instead of
  returning 502. `forward()`'s non-transactional streaming branch writes
  `res.status`/`res.setHeader` on the response event and streams chunks via
  `res.write` on `data`, so `res.headersSent` becomes true as soon as the
  upstream response arrives — before `end`. On a mid-stream `upRes`
  `"error"`/`"aborted"`, `fail()`'s `if (!res.headersSent) res.status(502)`
  guard correctly skipped the 502 (headers already sent) but never ended/destroyed
  `res`, so the client hung until its own timeout. `fail()` now ends the partial
  response (`else res.end()`) when headers were already sent, in both `forward`
  and `forwardHttps`. The `settled` flag guarantees `fail()` runs at most once,
  so `res.end()` fires once. Scoped to the `commit === null` (non-transactional)
  streaming branch; the transactional buffering branch (which sends headers only
  at `end`) was already clean.

[0.10.0]: https://github.com/SuperMarioYL/idemstep/releases/tag/v0.10.0

## [0.9.0] - 2026-08-21

Reliability release. Closes two defects on the non-transactional forward path:
a buffering behaviour that hung SSE/streaming clients indefinitely, and a
hop-by-hop header leak that exposed the operator's API key to HTTP upstreams.

### Fixed

- **Stream non-transactional upstream responses instead of buffering so
  SSE/streaming clients no longer hang.** `forward()` buffered the entire
  upstream body into `chunks` and only called `res.end(respBody)` inside the
  `upRes.on("end")` handler. This branch ran unconditionally — including for
  non-transactional traffic forwarded with `commit === null`, which is meant to
  pass through untouched. A non-transactional SSE/streaming response keeps the
  upstream connection open and emits `data` over time without emitting `end` (a
  keep-alive SSE stream never ends), so the client received zero bytes until
  `end` fired — it hung indefinitely; a finite slow chunked response was also
  held until completion, defeating streaming. `forward()` and `forwardHttps()`
  now branch on `commit`: when `commit === null` (non-transactional) the
  upstream response is streamed through to the client (status + headers on the
  response event, each chunk via `res.write`, `res.end()` on `end`, still
  routing `error`/`aborted` through the existing `fail()` path) instead of
  buffering; the buffer-then-cache-and-commit path stays only for
  `commit !== null`, where the full body is genuinely needed for
  `CachedResponse` replay.

- **Strip `Proxy-Authorization` before forwarding upstream so the operator's
  API key is not leaked to HTTP targets.** v0.8.0 made `Proxy-Authorization`
  (Basic) a first-class accepted operator credential on the plaintext path
  (Playwright sends `proxy.username/password` as `Proxy-Authorization`), but
  `forward()` built `outHeaders = { ...req.headers }` and stripped only the
  idem control headers and `proxy-connection` — it did not delete
  `proxy-authorization`. So when a client authenticated to the multi-tenant
  hosted proxy via `Proxy-Authorization: Basic <base64(:apiKey)>` for an HTTP
  (non-HTTPS) target, that same header — carrying the operator's API key
  verbatim — was forwarded to the real upstream site on both the
  transactional and non-transactional forward paths. `proxy-authorization` is
  now deleted from `outHeaders` in both `forward()` and `forwardHttps()`, per
  RFC 7230 §6.1 (hop-by-hop; a proxy must not forward it). The HTTPS/CONNECT
  path was not affected in practice because the browser's end-to-end HTTPS
  request does not carry `Proxy-Authorization`.

[0.9.0]: https://github.com/SuperMarioYL/idemstep/releases/tag/v0.9.0

## [0.8.0] - 2026-07-28

Security and reliability release. Closes a silent double-submit hole on the
durable-store path and an open-relay auth bypass on the hosted CONNECT tunnel.

### Fixed

- **Surface mid-session durable-write failures so a stale store can no longer
  silently double-submit on restart.** `warnIfStoreErrors(store, ...)` was
  called ONCE at startup (before any mutation had run), so `store.persistError`
  was always undefined there. `persist()` set `store.persistError` in its catch
  only when a write actually failed mid-session, and nothing re-checked it after
  startup — the v0.6.0 "fail-loud" promise was therefore unfulfilled for a
  running proxy. While the disk was failing the JSON file went stale (persists
  were dropped), and on the next restart `load()` read that stale file with no
  parse error, so `loadError` stayed undefined too: recently-committed keys
  were silently absent, `isCommitted(k)` returned false, and a same-key retry
  was forwarded as a NEW action — a double-submit — with zero operator
  visibility across the whole cycle. `IdemStore` now takes an optional
  `onError` callback invoked in `persist()`'s catch on the
  `undefined → set` transition (and re-surfaces on a recovery → re-failure),
  and in `load()` when `loadError`/repaired keys are populated; the `proxy` /
  `hosted` CLI bodies pass a stderr-logging callback so the failure is surfaced
  on first occurrence during operation, not only at startup.

- **Authenticate the CONNECT tunnel and non-transactional traffic so
  `--api-keys` can no longer be bypassed (open relay).** `authorizeKey` was
  consulted ONLY for transactional requests that carry `x-idem-key`. The
  CONNECT establishment itself performed no auth check at all — it wrote
  `200 Connection Established` and terminated the tunnel for any caller — and
  all non-transactional traffic (no `x-idem-key`) was forwarded untouched in
  both the plaintext handler and the tunnel handler. The multi-tenant hosted
  proxy is bound `0.0.0.0` for remote Playwright contexts, so with `--api-keys`
  set it was still an open relay: an unauthenticated remote client could
  CONNECT to arbitrary `host:port` (SMTP relay / internal SSH / anonymizing
  proxy) and forward non-transactional HTTP/HTTPS to any target simply by
  omitting `x-idem-key`. When `authorizeKey` is set, the CONNECT request itself
  is now authenticated in `onConnect` (standard `Proxy-Authorization`, which
  Playwright sends via `proxy.username/password`, or the `x-idem-api-key`
  header) and rejected with `407` on a missing/unknown key; and a valid
  `x-idem-api-key` is required on non-transactional requests too in both the
  plaintext handler and the tunnel handler (`401` if missing). Single-tenant
  mode (no `authorizeKey`) is unchanged.

[0.8.0]: https://github.com/SuperMarioYL/idemstep/releases/tag/v0.8.0

## [0.7.0] - 2026-07-25

Reliability-continuation release. Closes two adversarial exactly-once defects:
a stalled-upstream hang that poisoned the pending record and permanently broke
once-only recovery for that key, and an unvalidated `cachedResponse` on load
that crashed `replay()` on the first same-key retry after a hand-edited /
half-written store file.

### Added

- **Upstream forward idle timeout — `--upstream-timeout MS` (proxy/hosted) and
  `startProxy({ upstreamTimeoutMs })`.** There was NO timeout on the forward in
  `proxy.ts` (`forward`) or `connect.ts` (`forwardHttps`). A stalled backend —
  one that accepts the connection then goes silent (never responds/errors/ends/
  aborts) — fell through every existing guard (those only fire on
  `error`/`aborted`), so the forward promise never settled, the client hung,
  the pending record leaked as un-expirable poison-pending (`store.isExpired`
  returns false for non-committed records), and a same-key retry coalesced onto
  the hung forward and also hung — permanently breaking once-only recovery for
  that key. The forward now bounds the upstream with an idle timeout
  (`ClientRequest.setTimeout`); on expiry it routes through the EXISTING `fail()`
  path (`store.delete(commit.idemKey)` + 502 + reject) and destroys the upstream
  socket, so the pending record is released and a same-key retry forwards fresh
  instead of coalescing. The `settled` flag makes the timeout callback a no-op if
  the response already settled (e.g. the response-stream `"aborted"` handler
  fired first on a truncated response, or `"end"` completed normally). Defaults
  to 30000ms; `--upstream-timeout 0` disables. Wired into both the plaintext
  proxy and the CONNECT-tunnel paths.

### Fixed

- **A malformed `cachedResponse` on load crashed `replay()` on the first
  same-key retry.** `sanitizeLoadedRecord` checked `key`/`status`/`createdAt`/
  `label`/`requestSig` but passed `cachedResponse` through UNVALIDATED — despite
  its docstring promising to defend against hand-edited/half-written files. A
  committed record with a malformed `cachedResponse` (e.g. missing
  `bodyBase64`) survived load (`isCommitted` true) and on the first same-key
  retry crashed `replay()` with a `TypeError` out of
  `Buffer.from(undefined, "base64")` (proxy.ts / connect.ts). The validator now
  requires `bodyBase64` (string), `status` (number), and `headers` (object)
  when `cachedResponse` is present; if malformed, the field is CLEARED (the
  record stays committed, so the proxy's dedup check
  (`existing.status === "committed" && existing.cachedResponse`) falls through
  to forward fresh; `setCachedResponse` repopulates a valid shape and `commit`
  no-ops) and the repair is audited via a new public
  `store.repairedCachedResponseKeys` field surfaced by the hosted/proxy CLI's
  `warnIfStoreErrors` — fail-loud, not fail-open.

[0.7.0]: https://github.com/SuperMarioYL/idemstep/releases/tag/v0.7.0

## [0.6.0] - 2026-07-21

Reliability-and-ops-continuation release. Closes the write-side gap the v0.5.0
atomic-persist + load-loud fix left open, fixes a multi-cookie replay defect on
the dedup-replay path a self-healing retry lands on, and completes the TTL story
v0.5.0 started with automatic pruning.

### Added

- **Periodic TTL prune for the hosted/proxy proxy — `--prune-interval MS`.** The
  store's `prune()` (which sweeps TTL-expired committed keys and reclaims their
  memory) was shipped in v0.5.0 but nothing ever called it periodically. A
  long-running `idemstep hosted` proxy fielding many one-off transactional keys
  (each committed once, never looked up again because the self-healing retry
  already got its replay from the in-flight coalescing map) would accumulate
  expired-but-not-reclaimed records in the in-memory Map and JSON file forever.
  `idemstep proxy` / `hosted` now accept `--prune-interval MS`; when a `--ttl`
  is configured, a `setInterval(() => store.prune(), MS)` (cleared on shutdown,
  unref'd so it never blocks the event loop) reclaims expired keys automatically
  so the durable store stays bounded across a multi-day session. Scoped to the
  existing in-memory + JSON-file store; Redis/Postgres remain out of scope.

### Fixed

- **A replayed duplicate response mangled multi-valued `Set-Cookie` headers
  into one comma-joined string.** The cache snapshot helper (`flattenHeaders`,
  now `snapshotHeaders`) collapsed array-valued response headers — notably
  `Set-Cookie`, which Node's http module collects into a `string[]` — into a
  single string via `v.join(", ")`. The HTTP first-forward path forwarded raw
  `upRes.headers` (preserving arrays), but the replay path replayed from the
  flattened cache, so a suppressed-duplicate response carried ONE joined
  `Set-Cookie` header line instead of N — and per RFC 6265 a comma-joined
  `Set-Cookie` cannot be reliably split because cookie values may contain commas
  (e.g. `Expires=Wed, 09-Jun-2021 ...`). The HTTPS path joined on the first
  forward too. `CachedResponse.headers` now widens to
  `Record<string, string | string[]>` and the snapshot helper preserves arrays;
  `res.setHeader` / `res.writeHead` emit one header line per array element, so a
  replayed duplicate carries the same multi-valued headers as the original
  forward. No behaviour change for single-valued headers.
- **`persist()` failed hard on a disk error instead of failing soft.**
  `persist()` ran `writeFileSync` + `renameSync` with no try/catch, so an
  `EACCES` (a read-only/unwritable store dir), `ENOSPC` (disk full), or `ENOENT`
  (a misconfigured/missing `--store` path) propagated up through `commit()` into
  `idemStep`'s try block; the catch re-threw it, so `idemStep` rejected with a
  system error instead of resolving with `fn`'s result — and the catch's
  `store.delete` abandoned the still-correct in-memory record. This was the
  write-side gap the v0.5.0 atomic-persist + load-loud fix left open (that fix
  made the write atomic and the load fail-loud, but `persist()` itself still
  failed hard). `persist()` now fail-softs: it catches the disk error, sets a
  new public `store.persistError` field (mirroring `loadError`), and continues
  serving exactly-once decisions off the in-memory Map; a subsequent successful
  persist clears it. The hosted/proxy CLI surfaces `persistError` alongside
  `loadError` on startup so an operator learns dedup state is not being durably
  recorded.

[0.6.0]: https://github.com/SuperMarioYL/idemstep/releases/tag/v0.6.0

## [0.5.0] - 2026-07-03

Reliability-and-monetization-continuation release. Takes the deliberate next
step of the hosted-proxy monetization seam — multi-tenant API-key auth + per-key
namespacing on the `idemstep hosted` proxy — and folds three high-confidence
exactly-once / CLI defects the bug-hunter verified in the shipped v0.4.0 source.

### Added

- **Hosted dedup proxy multi-tenant API-key auth — `idemstep hosted --api-keys`
  (single-operator auth/routing).** Multiple operators now point a remote
  Playwright context at the SAME hosted proxy URL and get managed exactly-once
  in ISOLATED per-key namespaces, without operating the proxy themselves. The
  `idemstep hosted` command gains a `--api-keys` flag (a comma-separated list
  or a path to a file with one key per line); each operator stamps
  `x-idem-api-key: <key>` on a transactional request, the proxy authenticates
  it (401 on a missing/unknown key) and namespaces the idempotency key by a
  hash of the API key — so one shared JSON-file store isolates tenants and the
  in-flight coalescing map stays per-operator too. `startProxy` and the CONNECT
  tunnel gain an opt-in `authorizeKey` hook (the namespacing logic lives in
  `src/index.ts`); single-tenant mode (no hook) is byte-for-byte unchanged.
  Scoped to single-operator API-key auth + routing only; team management, team
  plans, and billing remain out of scope (future v0.6.0+).

### Fixed

- **A mid-write crash corrupted the JSON store and the next start silently lost
  every committed key.** `persist()` used a bare truncate-then-write
  `writeFileSync`, and `load()` wrapped `JSON.parse` in a bare `catch {}` that
  returned silently — so a crash (OOM / SIGKILL / power loss) or disk-full
  during a persist left a truncated/partial file and the next start began EMPTY
  with no log, breaking exactly-once on the durable/hosted path (a same-key
  retry was forwarded as a new action, a double-submit). `persist()` now writes
  to a sibling `.tmp` and renames it over the target (atomic on POSIX), and
  `load()` surfaces a parse or shape error via a new public `store.loadError`
  field that the `hosted` / `proxy` CLI logs on startup — fail-loud, not
  fail-open.
- **`idemStep` rejected with an internal "no pending record" invariant on the
  shared-store path when the proxy's upstream errored.** On the documented
  shared-store path (wrapper + proxy sharing one JSON-file store), when the
  proxy's upstream errors, `forward()`'s `fail()` calls `store.delete(key)` and
  writes a 502 BEFORE the wrapper's `fn` resolves; if `fn` then handles the 502
  gracefully and returns a result without throwing, the wrapper's
  `store.commit(key, result)` landed on a missing record. `commit` was the only
  mutator that threw on a missing record (setResult/setRequestSig/
  setCachedResponse/setInflight all no-op'd), so `idemStep` rejected with that
  invariant instead of returning `fn`'s result. `commit` now no-ops (returns
  `undefined`) on a missing record, consistent with the other mutators;
  `idemStep`'s existing `store.commit + store.setResult` then handles all three
  cases (separate-store pending; shared-store proxy-committed; shared-store
  proxy-deleted).
- **The CLI silently no-op'd when the entry path contained a space or crossed a
  symlink.** `invokedDirectly` compared `import.meta.url` to the string-concat
  `file://${process.argv[1]}`; `import.meta.url` is URL-encoded and
  symlink-realpath-resolved while the concat form is neither, so they mismatched
  whenever `process.argv[1]` contained a space (literal space vs `%20`) or
  crossed a symlink (e.g. `/tmp` → `/private/tmp` on macOS) — `main()` never
  ran and `idemstep proxy` / `hosted` printed nothing. The check now uses
  `pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url`
  (handles spaces, symlinks, relative paths, and Windows drive letters), with
  the `endsWith("idemstep")` bin-symlink fallback retained.

[0.5.0]: https://github.com/SuperMarioYL/idemstep/releases/tag/v0.5.0

## [0.4.0] - 2026-06-29

Reliability and monetization-preview release. Folds four verified correctness
fixes found in the shipped v0.3.0 source, and surfaces the previously-deferred
hosted dedup proxy as a scoped single-tenant preview.

### Added

- **Hosted dedup proxy — `idemstep hosted` (single-tenant preview).** The
  existing interception layer (`src/proxy.ts` + `src/connect.ts`) bound to a
  configurable host/port with a durable JSON-file store, so a remote Playwright
  context gets managed exactly-once without operating the proxy itself. Dedup
  events are logged server-side. Single-tenant only: no multi-tenant auth, team
  plans, or billing (future v0.5.0+). `startProxy` gains a `host` option; the
  CLI gains `--host` (which now also applies to `idemstep proxy`).

### Fixed

- **A rejected `idemStep` fn leaked a `pending` record.** The catch block only
  cleared the in-flight handle; it never deleted the record. `isExpired()`
  returns false for non-committed records, so TTL/prune never swept it, and
  `begin()` had persisted it to the JSON file — an abandoned failed key lived
  for the whole session (and on disk until restart). The catch path now deletes
  the record before rethrowing, mirroring the proxy's upstream-error release; a
  later retry still begins a fresh record.
- **The CLI fired `main()` on a plain import when the consumer's entry was named
  `index.js`/`index.ts`.** `invokedDirectly` fell back to `endsWith("index.js")`
  / `endsWith("index.ts")`, so importing idemstep from such an entry printed the
  USAGE banner into the consumer's stdout. Those fallbacks are dropped; the
  primary direct-run check and the `endsWith("idemstep")` bin-symlink fallback
  remain, so import is side-effect-free while `idemstep proxy` still runs.
- **A truncated / prematurely-closed upstream response hung the client.** The
  response stream only did `upRes.on("error", reject)` (never ending `res`) and
  had no `aborted` handler; on a premature upstream close `"end"` never fired,
  the promise never settled, and `res` never ended. The proxy now treats the
  response stream's `"error"`/`"aborted"` like the request-level error — 502,
  release the pending record, reject — in both `forward` (proxy.ts) and
  `forwardHttps` (connect.ts).
- **The proxy's commit clobbered the wrapper's result on a shared store.** On
  the documented shared-store path the proxy called
  `store.commit(idemKey, { requestSig, status })` before the wrapper's fn
  resolved, so the wrapper's later commit hit the committed-no-op and a same-key
  retry replayed the proxy's bookkeeping instead of fn's real return value. The
  proxy now commits WITHOUT a result (the payload was redundant), and a new
  `store.setResult(key, result)` — called by `idemStep()` after fn resolves —
  publishes fn's real return value onto the committed record. Scoped to the
  shared-store path; the default separate-store usage is unaffected.

[0.4.0]: https://github.com/SuperMarioYL/idemstep/releases/tag/v0.4.0

## [0.3.0] - 2026-06-19

Hardens the proxy under concurrency and flaky upstreams, validates the on-disk
store, and reaches real (HTTPS) checkout sites through a CONNECT tunnel.

### Added

- **HTTPS interception via a CONNECT+MITM tunnel — `startProxy({ https: true })`
  and `idemstep proxy --https`.** The proxy now terminates `CONNECT host:443`
  tunnels with a locally-trusted leaf cert (signed by a process-local CA) and
  runs the same `x-idem-key` dedup/replay over the decrypted traffic, so
  exactly-once works against real https sites — not just plaintext fixtures.
  The CA to trust in the client is exposed as `proxy.caCertPem` (and printed by
  the CLI). Pass-through only: the tunnel reads the idempotency key and replays
  cached responses; it never rewrites bodies, headers, or tokens. New
  `examples/place-order-https.ts` proves "retried 2x, ordered 1x" over HTTPS.
  Cert material is minted via the system `openssl`, so no runtime dependency is
  added; if `openssl` is absent the proxy still serves plain http.

### Fixed

- **Two concurrent same-key requests double-forwarded at the proxy.** The
  proxy's only guard was the committed-check, so two same-key requests racing
  before the first committed both forwarded upstream (a double order). The proxy
  now coalesces concurrent same-key forwards: a second request mid-flight awaits
  and replays the first's response instead of POSTing again. (v0.2's coalescing
  only covered the `idemStep()` wrapper, never the proxy.)
- **A committed key with a drifted retry body re-forwarded and corrupted its
  record.** A same-key retry carrying a different body bypassed the
  committed-check; `setRequestSig` then overwrote the committed record and the
  request was forwarded again. A committed key now always replays its cached
  response regardless of body drift, and `setRequestSig`/`commit` refuse to
  mutate an already-committed record.
- **Pending records leaked forever on an upstream error.** TTL/prune only sweep
  committed records, so a `pending` record left behind by a flaky upstream lived
  forever in memory and in the JSON file. The proxy now releases the pending
  record on the upstream-error path before returning 502.
- **The JSON-file store trusted arbitrary parsed shapes on load.** `load()` now
  requires an array, drops elements lacking a string `key` or a valid `status`,
  and discards persisted `pending` records (an in-flight action cannot survive a
  restart) — so a hand-edited or half-written file can no longer shadow real
  lookups or seed an un-expirable key.

[0.3.0]: https://github.com/SuperMarioYL/idemstep/releases/tag/v0.3.0

## [0.2.0] - 2026-06-19

First feature iteration: a concurrency-correctness fix and TTL key expiry.

### Fixed

- **Concurrent same-key calls fired the side effect more than once.** `idemStep`
  only short-circuited on an *already-committed* key, so two (or three) attempts
  racing in the same window — exactly what a self-healing harness does when it
  re-drives a slow-but-successful submit — each ran `fn`, double-charging the
  order. Concurrent same-key callers now coalesce onto the first call's
  in-flight promise and share its result, so the effect fires exactly once even
  under a race. A rejected attempt clears the in-flight handle so a *later*
  retry may legitimately run again.

### Added

- **TTL key expiry — `new IdemStore({ ttlMs })`.** Committed keys older than the
  window are treated as expired: lookups skip them and a re-run with the same
  key is a genuinely new action (mirroring Stripe's idempotency window). Without
  a TTL, keys are kept forever — the v0.1 behaviour is unchanged.
- **`IdemStore.prune()`** sweeps expired committed records and returns the count,
  so a long-running agent can keep the store — and its JSON file — bounded.
- **`startProxy({ ttlMs })`** and **`idemstep proxy --ttl MS`** thread the TTL
  through the interception proxy: past the window, a duplicate transactional
  request is forwarded as a new action instead of suppressed.

[0.2.0]: https://github.com/SuperMarioYL/idemstep/releases/tag/v0.2.0

## [0.1.0] - 2026-06-13

First public release: exactly-once semantics for transactional browser-agent steps.

### Added

- **m1 — `idemStep(label, key, fn)` wrapper.** Wrap a side-effecting browser
  step with a client-generated idempotency key. The first call runs `fn` and
  caches its result; a re-run with the same key short-circuits `fn` and replays
  the cached result, so a self-healing retry never fires the effect twice.
  In-memory `IdemStore` plus optional JSON-file persistence; `generateKey` and
  `requestSignature` (method + host + path + body-hash) helpers.
- **m2 — local interception proxy (`idemstep proxy`).** An Express-based proxy
  that Playwright routes through. It binds each transactional request's
  `requestSig` to its idempotency key on first sight, then suppresses any later
  duplicate of a committed key by replaying the cached response — turning a
  retry into a no-op at the network boundary.
- **m3 — runnable exactly-once demo.** `examples/place-order.ts` drives a real
  checkout flow through the proxy, re-drives the submit three times to mimic a
  self-healing harness, and proves the checkout site records exactly one order
  ("retried 2x, ordered 1x").

[0.1.0]: https://github.com/SuperMarioYL/idemstep/releases/tag/v0.1.0
