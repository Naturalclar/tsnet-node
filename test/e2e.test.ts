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

after(() => {
  a?.close();
  b?.close();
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
