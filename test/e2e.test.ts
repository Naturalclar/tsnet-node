// End-to-end tests on a local fake tailnet: Tailscale's own test control server
// plus a local DERP/STUN relay (test/fakecontrol). No real tailnet, no auth key.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { TsnetServer, TsnetError, disableLogUpload } from "../src/index.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
let control: ChildProcess;
let controlURL: string;
let a: TsnetServer;
let b: TsnetServer;
const logLines: { line: string; kind: string }[] = [];
const tmp = (p: string) => fs.mkdtempSync(path.join(os.tmpdir(), p));

before(async () => {
  const bin = process.env.FAKECONTROL ?? path.join(here, "fakecontrol", "fakecontrol");
  control = spawn(bin, { stdio: ["ignore", "pipe", "inherit"] });
  const rl = readline.createInterface({ input: control.stdout! });
  controlURL = await new Promise<string>((resolve, reject) => {
    rl.once("line", resolve);
    control.once("exit", (code) => reject(new Error(`fakecontrol exited ${code}`)));
    control.once("error", reject);
  });
  disableLogUpload();
  a = new TsnetServer({
    controlURL,
    hostname: "node-a",
    dir: tmp("tsnet-a-"),
    logger: (line, kind) => logLines.push({ line, kind }),
  });
  b = new TsnetServer({ controlURL, hostname: "node-b", dir: tmp("tsnet-b-"), advertiseTags: ["tag:test"] });
  await Promise.all([a.up(), b.up()]);
});

after(async () => {
  await Promise.all([a?.close(), b?.close()]);
  control?.kill();
});

test("nodes get tailnet IPs", () => {
  for (const s of [a, b]) {
    const ips = s.tailscaleIPs();
    assert.ok(ips.some((ip) => ip.startsWith("100.")), `IPv4 in ${ips}`);
    assert.ok(ips.some((ip) => ip.includes(":")), `IPv6 in ${ips}`);
  }
});

test("HTTP over the tailnet, with WhoIs of the caller", async () => {
  const ln = a.listen("tcp", ":80");
  const server = http.createServer(async (req, res) => {
    const peer = (req.socket as any).tsnetRemoteAddr as string;
    const who = await a.whois(peer);
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ path: req.url, peer, node: who.node.Name, tags: who.node.Tags }));
  });
  ln.attach(server);
  try {
    const aIP = a.tailscaleIPs()[0];
    const body = await new Promise<string>((resolve, reject) => {
      http
        .get({ host: aIP, port: 80, path: "/mcp", createConnection: b.createConnection as any }, (res) => {
          let d = "";
          res.setEncoding("utf8").on("data", (x) => (d += x)).on("end", () => resolve(d));
        })
        .on("error", reject);
    });
    const got = JSON.parse(body);
    assert.equal(got.path, "/mcp");
    assert.equal(got.peer, b.tailscaleIPs()[0]);
    assert.match(got.node, /^node-b(\.|$)/);
    assert.deepEqual(got.tags, ["tag:test"]);
  } finally {
    ln.close();
    server.close();
  }
});

test("1 MiB echo over a raw TCP connection", async () => {
  const ln = a.listen("tcp", ":7000");
  void (async () => {
    for await (const { socket } of ln) socket.pipe(socket);
  })();
  try {
    const payload = Buffer.alloc(1 << 20, 7);
    const sock = await b.dial("tcp", `${a.tailscaleIPs()[0]}:7000`);
    const received = new Promise<Buffer>((resolve, reject) => {
      const chunks: Buffer[] = [];
      let n = 0;
      sock.on("data", (d: Buffer) => {
        chunks.push(d);
        n += d.length;
        if (n >= payload.length) resolve(Buffer.concat(chunks));
      });
      sock.on("error", reject);
    });
    sock.write(payload);
    assert.ok((await received).equals(payload));
    sock.destroy();
  } finally {
    ln.close();
  }
});

test("closing a listener ends its for-await loop", async () => {
  const ln = a.listen("tcp", ":7001");
  const done = (async () => {
    let n = 0;
    for await (const _ of ln) n++;
    return n;
  })();
  setTimeout(() => ln.close(), 100);
  assert.equal(await done, 0);
  await assert.rejects(ln.accept(), TsnetError);
});

test("a bad listen address throws TsnetError", () => {
  assert.throws(() => a.listen("tcp", "not-an-address"), TsnetError);
});

test("dial a peer by its MagicDNS name", async () => {
  const ln = a.listen("tcp", ":7002");
  void (async () => {
    for await (const { socket } of ln) socket.end("hello from a");
  })();
  try {
    for (const name of ["node-a", "node-a.tail-scale.ts.net"]) {
      const sock = await b.dial("tcp", `${name}:7002`);
      const text = await new Promise<string>((resolve, reject) => {
        let d = "";
        sock.setEncoding("utf8").on("data", (x) => (d += x)).on("end", () => resolve(d)).on("error", reject);
      });
      assert.equal(text, "hello from a", name);
    }
  } finally {
    ln.close();
  }
});

test("whois of an unknown address throws TsnetError", async () => {
  await assert.rejects(a.whois("100.100.100.100"), TsnetError);
});

// A TLS handshake needs a real certificate (ACME via the control server), which the
// fake tailnet can't issue, so this only checks the listener opens and closes.
// The handshake is checked on a real tailnet in M4.
test("listenTLS opens and closes a listener", async () => {
  const ln = await a.listenTLS("tcp", ":443");
  assert.equal(typeof ln.fd, "number");
  ln.close();
  assert.ok(ln.closed);
});

test("logger receives tsnet's log lines", () => {
  assert.ok(logLines.length > 0, "no log lines");
  assert.ok(logLines.some((l) => l.kind === "debug"));
  assert.ok(logLines.every((l) => !l.line.includes("\n")));
});

test("an invalid tag is rejected in the constructor", () => {
  assert.throws(() => new TsnetServer({ controlURL, advertiseTags: ["agent-duet"] }), TsnetError);
});

test("close() shuts down a node that only whois() started", async () => {
  const c = new TsnetServer({ controlURL, hostname: "node-c", dir: tmp("tsnet-c-"), logFd: -1 });
  // No up(): whois starts the node through its LocalAPI client.
  await c.whois(a.tailscaleIPs()[0]).catch(() => {});
  const ip = await waitFor(() => peerIP(a, "node-c"));
  // While node-c runs, its netstack refuses a closed port. The first dials can
  // time out while the path between the nodes is still being set up (seen on
  // macOS CI), so keep probing until it answers.
  await waitFor(async () => ((await probe(b, `${ip}:9`)) === "refused" ? true : undefined), 30_000);
  await c.close();
  // Once closed, nothing answers: the dial just hangs.
  assert.equal(await probe(b, `${ip}:9`), "no answer");
});

test("a logger that throws doesn't crash the process", async () => {
  const warnings: string[] = [];
  const onWarning = (w: Error) => warnings.push(w.message);
  process.on("warning", onWarning);
  const s = new TsnetServer({
    controlURL,
    hostname: "node-d",
    dir: tmp("tsnet-d-"),
    logger: () => {
      throw new Error("boom");
    },
  });
  try {
    await s.up();
    await new Promise((r) => setTimeout(r, 50));
    assert.ok(warnings.some((w) => w.includes("logger threw: boom")));
  } finally {
    await s.close();
    process.off("warning", onWarning);
  }
});

test("fetch over the tailnet by MagicDNS name, streaming the body", async () => {
  const ln = a.listen("tcp", ":8080");
  const server = http.createServer((req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write("data: one\n\n");
    setTimeout(() => res.end("data: two\n\n"), 50);
  });
  ln.attach(server);
  try {
    const res = await b.fetch("http://node-a:8080/mcp", { method: "POST", body: "{}" });
    assert.equal(res.status, 200);
    const chunks: string[] = [];
    const decoder = new TextDecoder();
    for await (const chunk of res.body!) chunks.push(decoder.decode(chunk));
    assert.equal(chunks.join(""), "data: one\n\ndata: two\n\n");
  } finally {
    ln.close();
    server.close();
  }
});

test("httpAgent sends node:http requests over the tailnet", async () => {
  const ln = a.listen("tcp", ":8081");
  const server = http.createServer((req, res) => res.end(`hi ${req.url}`));
  ln.attach(server);
  const agent = b.httpAgent();
  try {
    for (const path of ["/1", "/2"]) {
      const body = await new Promise<string>((resolve, reject) => {
        http
          .get({ host: "node-a", port: 8081, path, agent }, (res) => {
            let d = "";
            res.setEncoding("utf8").on("data", (x) => (d += x)).on("end", () => resolve(d));
          })
          .on("error", reject);
      });
      assert.equal(body, `hi ${path}`);
    }
  } finally {
    agent.destroy();
    ln.close();
    server.close();
  }
});

test("dial honours an AbortSignal", async () => {
  await assert.rejects(b.dial("tcp", `${a.tailscaleIPs()[0]}:80`, { signal: AbortSignal.abort() }), {
    name: "AbortError",
  });
  // Aborting while the dial is still in flight rejects at once, and the
  // connection that arrives afterwards is closed rather than leaked.
  const ac = new AbortController();
  const pending = b.dial("tcp", `${a.tailscaleIPs()[0]}:80`, { signal: ac.signal });
  ac.abort();
  await assert.rejects(pending, { name: "AbortError" });
});

test("up() honours an AbortSignal", async () => {
  // Nothing listens on port 1, so up() would keep retrying.
  const s = new TsnetServer({ controlURL: "http://127.0.0.1:1", hostname: "node-e", dir: tmp("tsnet-e-"), logFd: -1 });
  const started = Date.now();
  await assert.rejects(s.up({ signal: AbortSignal.timeout(500) }), { name: "TimeoutError" });
  assert.ok(Date.now() - started < 3_000);
  await s.close();
  await s.close(); // a second close is a no-op
  assert.ok(s.closed);
});

test("httpAgent reaches a peer by its IPv6 address", async () => {
  const ln = a.listen("tcp", ":8082");
  const server = http.createServer((req, res) => res.end("v6 ok"));
  ln.attach(server);
  const agent = b.httpAgent();
  try {
    const v6 = a.tailscaleIPs().find((ip) => ip.includes(":"))!;
    const body = await new Promise<string>((resolve, reject) => {
      http
        .get({ host: v6, port: 8082, path: "/", agent }, (res) => {
          let d = "";
          res.setEncoding("utf8").on("data", (x) => (d += x)).on("end", () => resolve(d));
        })
        .on("error", reject);
    });
    assert.equal(body, "v6 ok");
  } finally {
    agent.destroy();
    ln.close();
    server.close();
  }
});

test("fetch accepts a global Request", async () => {
  const ln = a.listen("tcp", ":8083");
  const server = http.createServer((req, res) => {
    let d = "";
    req.on("data", (x) => (d += x)).on("end", () => res.end(`${req.method} ${d}`));
  });
  ln.attach(server);
  try {
    const res = await b.fetch(new Request("http://node-a:8083/", { method: "POST", body: "payload" }));
    assert.equal(await res.text(), "POST payload");
  } finally {
    ln.close();
    server.close();
  }
});

test("aborting one up() leaves the others, and close() stops the rest", async () => {
  const s = new TsnetServer({ controlURL: "http://127.0.0.1:1", hostname: "node-f", dir: tmp("tsnet-f-"), logFd: -1 });
  const ac = new AbortController();
  const aborted = s.up({ signal: ac.signal });
  const other = s.up();
  ac.abort();
  await assert.rejects(aborted, { name: "AbortError" });
  const state = await Promise.race([other.then(() => "settled", () => "settled"), sleep(300).then(() => "pending")]);
  assert.equal(state, "pending");
  const started = Date.now();
  await s.close();
  await assert.rejects(other, TsnetError);
  assert.ok(Date.now() - started < 5_000);
  await assert.rejects(s.dial("tcp", "node-a:80"), /server closed/);
});

async function waitFor<T>(fn: () => T | undefined | Promise<T | undefined>, ms = 5_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v !== undefined) return v;
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 100));
  }
}

async function peerIP(s: TsnetServer, host: string): Promise<string | undefined> {
  const st = (await s.status()) as { Peer?: Record<string, { HostName: string; TailscaleIPs: string[] }> };
  return Object.values(st.Peer ?? {}).find((p) => p.HostName === host)?.TailscaleIPs[0];
}

/** Dial with a short deadline: "refused" if the peer answered, "no answer" if it timed out. */
async function probe(s: TsnetServer, addr: string): Promise<"connected" | "refused" | "no answer"> {
  const timeout = new Promise<"no answer">((r) => setTimeout(() => r("no answer"), 3_000).unref());
  const dial = s.dial("tcp", addr).then(
    (sock) => {
      sock.destroy();
      return "connected" as const;
    },
    () => "refused" as const,
  );
  return Promise.race([dial, timeout]);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
