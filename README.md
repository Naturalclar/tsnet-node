# tsnet-node

Tailscale's [tsnet](https://pkg.go.dev/tailscale.com/tsnet) for Node.js / TypeScript:
run a tailnet node inside your Node process, then `listen`, `dial` and `whois` without
`tailscaled`. Built on [libtailscale](https://github.com/tailscale/libtailscale)
(Go `-buildmode=c-shared`) with a small Node-API binding (`go/napi.c`) compiled into the
same library, so there are no native npm dependencies.

Status: M3 (HTTP helpers, AbortSignal, per-OS packages). Linux and macOS, Node >= 22.18. Not published to npm.

```ts
import http from "node:http";
import { TsnetServer, disableLogUpload } from "tsnet-node";

disableLogUpload(); // optional: don't send logs to log.tailscale.com (process-wide)
const ts = new TsnetServer({
  hostname: "my-service",
  dir: "./state",
  authKey: process.env.TS_AUTHKEY,       // first run only
  advertiseTags: ["tag:my-service"],
  logger: (line, kind) => kind === "user" && console.log(line), // "user" includes the login URL
});
await ts.up();

// serve on the tailnet only
ts.listen("tcp", ":80").attach(http.createServer((req, res) => res.end("hi")));

// call another tailnet host: fetch (streams, works with the MCP SDK's `fetch` option) ...
const res = await ts.fetch("http://other-host:8080/mcp", { method: "POST", body: "{}" });

// ... or node:http with an agent
http.get({ host: "other-host", port: 8080, path: "/", agent: ts.httpAgent() });

// raw TCP; MagicDNS names work, and an AbortSignal cancels
const sock = await ts.dial("tcp", "other-host:8080", { signal: AbortSignal.timeout(5_000) });

// who is calling? (node name, tags, user)
await ts.whois("100.64.0.3");

// HTTPS with the tailnet certificate (needs MagicDNS + HTTPS enabled)
(await ts.listenTLS("tcp", ":443")).attach(httpServer);

await ts.close(); // also Symbol.asyncDispose (`await using` needs Node 24+ or a transpiler)
```

`up({ signal })` and `dial(..., { signal })` cancel just that call; the node stays open until
`close()`, which cancels anything still pending. `ts.fetch` is undici's fetch: it takes a
global `Request`, but returns undici's `Response` class and doesn't take a global `FormData` body.

By default tsnet uploads its logs to Tailscale's log service like `tailscaled` does.
`disableLogUpload()` turns that off for the whole process (Tailscale support can't see
those logs afterwards). Without `logger` or `logFd`, user-facing lines (such as the login URL)
go to stderr and debug lines are dropped. Logging never blocks tsnet: if the event loop falls
far behind, lines are dropped.

Connections come back from Go as socketpair fds and are wrapped in ordinary
`net.Socket`s, so data moves through Node's normal I/O. Only setup calls cross into Go.
Blocking calls (`up`, `dial`, `listenTLS`, accept, `whois`) run as Node-API async work on
the libuv threadpool (4 threads unless `UV_THREADPOOL_SIZE` says otherwise); each open
listener keeps one of them busy while it waits for a connection.

## Develop

```sh
npm ci
npm run build      # go/ -> prebuilds/<platform>-<arch>/libtailscale.{so,dylib}, plus test/fakecontrol
npm run typecheck
npm test           # E2E on a local fake tailnet: no real tailnet, no auth key
```

`test/fakecontrol` runs Tailscale's own test control server and a local DERP/STUN relay
on 127.0.0.1. Tests set `TS_NO_LOGS_NO_SUPPORT=true` so nothing is uploaded to Tailscale's log service.

## Packaging

`npm run pack` builds `dist/` and writes two tarballs to `pack/`: `tsnet-node` and the
platform package for this machine (`tsnet-node-<os>-<cpu>`, which holds only the
libtailscale library). The main package lists every platform package as an optional
dependency, so npm installs just the matching one. `npm run smoke` installs both tarballs
into a fresh project and loads them; CI also brings a node up on the fake tailnet that way.
Nothing is published yet.

## Layout

- `go/` tsnet as a C library (starts from libtailscale, BSD-3-Clause; see `go/README.md`)
- `src/` TypeScript API: `TsnetServer`, `TsnetListener`, `TsnetError`
- `test/` E2E tests and the fake control server
- `npm/` one package per platform (library copied in at pack time)
- `scripts/` Go build, pack and smoke-test scripts
- `examples/` runnable examples

## Roadmap

- M1 foundation: Go shim, koffi binding, fake-control E2E on Linux and macOS CI (done)
- M2 Go additions: `advertiseTags`, direct WhoIs, `listenTLS`, `logger`, `disableLogUpload` (done; TLS handshake untested until M4)
- M3 API and packaging: `fetch` / `httpAgent`, AbortSignal, async `close()`, per-platform packages (done; CI builds and tests linux-x64, linux-arm64, darwin-arm64 and darwin-x64)
- M4 real tailnet check on the Mac mini (done: joined as a tagged node and called an MCP server over HTTPS; server-side `listenTLS` still unchecked)
- M5 replace koffi with an N-API binding compiled into the Go library (done)

## Releasing

Versions are managed with [release-it](https://github.com/release-it/release-it). It bumps
`package.json` and every `npm/*/package.json` together, commits `Release vX.Y.Z` to main,
tags it and creates the GitHub release with notes from the commit log. npm publishing is a
separate step, because each platform package has to be built on its own OS.

From a laptop (main checked out and clean, `gh` and `npm` signed in):

```sh
GITHUB_TOKEN=$(gh auth token) npm run release -- minor   # 0.0.0 -> 0.1.0, pushes the commit and tag
# wait for CI on the release commit to pass on all four runners
npm run release:publish -- --dry-run                     # downloads that run's tarballs, checks them
npm run release:publish                                   # publishes the 4 platform packages, then tsnet-node
```

npm asks for a one-time password per package if your account uses 2FA for publishing;
`--otp=123456` passes one code to all five while it is still valid.

The `release` workflow (Actions tab, run by hand) does the same in CI with the `NPM_TOKEN`
repository secret; `dry_run` is ticked by default and changes nothing.

The published packages hold the compiled `dist/` and the native library, so their code is
public even while this repository is private.

## License

BSD-3-Clause (see `LICENSE`). The bundled libtailscale code in `go/` is Tailscale's, also BSD-3-Clause (see `go/LICENSE.libtailscale`); both files ship in the platform packages.
