import http from "node:http";
import https from "node:https";
import tls from "node:tls";
import { execFileSync, spawnSync } from "node:child_process";
import type { AddressInfo } from "node:net";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { idemStep } from "../src/idemStep.js";
import { IdemStore } from "../src/store.js";
import { startProxy, type RunningProxy } from "../src/proxy.js";

const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));
const TSX = join(REPO_ROOT, "node_modules/.bin/tsx");
const SRC_INDEX_TS = join(REPO_ROOT, "src", "index.ts");

// ---------------------------------------------------------------------------
// v0.14.0 fix1 (fix-cli-flag-values-unvalidated): parseArgs consumed every
// value with a raw `argv[++i]` and never validated it. A value-taking flag at
// the end of argv (or followed by another flag) yielded `undefined`, which the
// command bodies read as "flag not passed": `hosted --api-keys` started a
// single-tenant, unauthenticated proxy on 0.0.0.0 and `proxy --store` ran
// without persistence. A non-numeric numeric flag became NaN, and every
// downstream guard reads NaN as "off" (IdemStore kept keys forever; startProxy
// dropped the v0.7.0 idle-forward bound). Both are silent downgrades of what
// the operator asked for, so both are usage errors now.
// ---------------------------------------------------------------------------
function runCli(args: string[]): ReturnType<typeof spawnSync> {
  return spawnSync(TSX, [SRC_INDEX_TS, ...args], {
    encoding: "utf8",
    cwd: process.cwd(),
    env: process.env,
    // Pre-fix a bad flag did not fail: the command started its server and
    // blocked, so spawnSync only returns via this timeout (status null).
    timeout: 8000,
  });
}

describe("v0.14.0 fix1: a flag value the CLI cannot honor is a usage error", () => {
  it("rejects a value-taking flag with no value", () => {
    // Pre-fix: `proxy --store` started a proxy with no persistence and
    // `hosted --api-keys` started a single-tenant, no-auth 0.0.0.0 proxy.
    // Both blocked instead of exiting.
    for (const [args, flag] of [
      [["proxy", "--port", "0", "--store"], "--store"],
      [["hosted", "--port", "0", "--api-keys"], "--api-keys"],
    ] as const) {
      const r = runCli([...args]);
      expect(r.status).toBe(1);
      expect(r.stderr).toContain(`${flag} requires a value`);
    }
  }, 30000);

  it("rejects a non-numeric numeric flag value", () => {
    // Pre-fix: `--ttl 10s` and `--upstream-timeout 30s` were NaN, which disabled
    // the retention window and the stall bound silently; the proxy started.
    const storePath = join(tmpdir(), `idem-v140-${process.pid}.json`);
    for (const [args, flag] of [
      [["hosted", "--port", "0", "--store", storePath, "--ttl", "10s"], "--ttl"],
      [
        ["hosted", "--port", "0", "--store", storePath, "--upstream-timeout", "30s"],
        "--upstream-timeout",
      ],
    ] as const) {
      const r = runCli([...args]);
      expect(r.status).toBe(1);
      expect(r.stderr).toContain(flag);
      expect(r.stderr).toContain("non-negative number");
    }
  }, 30000);
});

// ---------------------------------------------------------------------------
// v0.14.0 fix2 (fix-proxy-ignores-api-keys): `--api-keys` is parsed for every
// command and documented as "(hosted only)" (src/index.ts:140), but the `proxy`
// branch never read args.apiKeys and called startProxy without an authorizeKey
// hook — the proxy forwarded every request with no credential check while the
// operator believed it was key-protected. The same open-relay shape v0.8.0
// closed for the CONNECT tunnel.
// ---------------------------------------------------------------------------
describe("v0.14.0 fix2: the proxy command rejects --api-keys", () => {
  it("exits 1 with a message pointing at the hosted command", () => {
    // Pre-fix: printed "idemstep proxy ready ..." and served unauthenticated
    // (blocked until the spawn timeout, status null).
    const r = runCli(["proxy", "--port", "0", "--api-keys", "k1,k2"]);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("--api-keys is only supported by `hosted`");
  }, 30000);
});

// ---------------------------------------------------------------------------
// v0.14.0 fix3 (fix-shared-store-duplicate-replays-undefined): the proxy
// commits a key WITHOUT a result when the upstream response lands
// (store.commit(key) inside forward()) and IdemStore.commit also dropped the
// in-flight promise. A same-key duplicate arriving between that network commit
// and the wrapper's setResult therefore took idemStep's committed fast path and
// replayed `undefined` instead of coalescing onto the still-running call.
// ---------------------------------------------------------------------------
describe("v0.14.0 fix3: a duplicate replays fn's result after the proxy's commit", () => {
  it("awaits the in-flight call instead of replaying undefined", async () => {
    const store = new IdemStore();
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    let effects = 0;

    const first = idemStep(
      "place_order",
      "order:shared-network-commit",
      async () => {
        await gate;
        effects += 1;
        return "receipt-1";
      },
      { store },
    );

    // The proxy's network-commit lands while `fn` is still running: committed,
    // no result yet (this is exactly store.commit(key) in forward()).
    store.commit("order:shared-network-commit");

    // The duplicate arrives in that window. Pre-fix it resolved with undefined
    // (and never ran fn, so the side effect was still exactly-once — only the
    // replayed value was wrong).
    const duplicate = idemStep(
      "place_order",
      "order:shared-network-commit",
      async () => {
        effects += 1;
        return "should-not-run";
      },
      { store },
    );
    release();

    expect(await duplicate).toBe("receipt-1");
    expect(await first).toBe("receipt-1");
    expect(effects).toBe(1);
    expect(store.get("order:shared-network-commit")?.result).toBe("receipt-1");
    // Once the winner publishes, the settled record must not retain the promise.
    expect(store.getInflight("order:shared-network-commit")).toBeUndefined();
  });

  it("still replays undefined when fn genuinely returns undefined", async () => {
    const store = new IdemStore();
    let effects = 0;
    const fn = () => {
      effects += 1;
      return undefined;
    };
    await idemStep("noop", "noop-key", fn, { store });
    expect(await idemStep("noop", "noop-key", fn, { store })).toBeUndefined();
    expect(effects).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// v0.14.0 fix4 (fix-tunnel-forwards-x-idem-target-upstream): the plaintext
// forward deletes x-idem-target with the other idem control headers
// (src/proxy.ts:428) but forwardHttps stopped after x-idem-label, so a request
// tunnelled through the CONNECT MITM leaked the proxy-control target origin to
// the real HTTPS site. The tunnel resolves its upstream from the CONNECT
// authority, so the header is never meaningful there.
// ---------------------------------------------------------------------------
describe("v0.14.0 fix4: the tunnel forward strips x-idem-target like the plaintext proxy", () => {
  let dir: string;
  let upstream: https.Server;
  let upstreamPort: number;
  let proxy: RunningProxy;
  let seen: http.IncomingHttpHeaders | undefined;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "idem-v140-tunnel-"));
    const keyPath = join(dir, "up.key");
    const certPath = join(dir, "up.crt");
    execFileSync(
      "openssl",
      [
        "req", "-x509", "-newkey", "rsa:2048", "-keyout", keyPath, "-out", certPath,
        "-days", "825", "-nodes", "-subj", "/CN=127.0.0.1",
        "-addext", "subjectAltName=IP:127.0.0.1",
      ],
      { stdio: "ignore" },
    );
    const upstreamCert = readFileSync(certPath, "utf8");
    upstream = https.createServer(
      { key: readFileSync(keyPath), cert: readFileSync(certPath) },
      (req, res) => {
        seen = req.headers;
        req.resume();
        req.on("end", () => {
          res.writeHead(200, { "content-type": "text/plain" });
          res.end("ok");
        });
      },
    );
    await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", () => r()));
    upstreamPort = (upstream.address() as AddressInfo).port;
    proxy = await startProxy({
      port: 0,
      https: true,
      log: false,
      upstreamTls: { ca: upstreamCert },
    });
  });

  afterEach(async () => {
    await proxy.close();
    upstream.closeAllConnections?.();
    await new Promise<void>((r) => upstream.close(() => r()));
    rmSync(dir, { recursive: true, force: true });
  });

  // CONNECT + MITM TLS + one GET over the tunnel carrying the given headers.
  function tunnelGet(headers: Record<string, string>): Promise<{ status: number; body: string }> {
    return new Promise((resolve, reject) => {
      const connectReq = http.request({
        host: "localhost",
        port: proxy.port,
        method: "CONNECT",
        path: `127.0.0.1:${upstreamPort}`,
      });
      connectReq.on("error", reject);
      connectReq.on("connect", (_res, socket) => {
        const tlsSocket = tls.connect({
          socket,
          servername: "127.0.0.1",
          ca: proxy.caCertPem,
        });
        tlsSocket.on("error", reject);
        tlsSocket.on("secureConnect", () => {
          const req = http.request(
            {
              method: "GET",
              path: "/checkout",
              createConnection: () => tlsSocket as never,
              headers: { host: `127.0.0.1:${upstreamPort}`, ...headers },
            },
            (resp) => {
              const chunks: Buffer[] = [];
              resp.on("data", (c: Buffer) => chunks.push(c));
              resp.on("end", () =>
                resolve({
                  status: resp.statusCode ?? 0,
                  body: Buffer.concat(chunks).toString("utf8"),
                }),
              );
              resp.on("error", reject);
            },
          );
          req.on("error", reject);
          req.end();
        });
      });
      connectReq.end();
    });
  }

  it("does not forward x-idem-target through the CONNECT tunnel", async () => {
    const { status, body } = await tunnelGet({ "x-idem-target": "http://metadata.internal" });
    expect(status).toBe(200);
    expect(body).toBe("ok");
    // Pre-fix the upstream received "http://metadata.internal" here.
    expect(seen?.["x-idem-target"]).toBeUndefined();
    expect(seen?.host).toBe(`127.0.0.1:${upstreamPort}`);
  }, 20000);
});
