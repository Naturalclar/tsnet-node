# tsnet-node

Tailscale's [tsnet](https://pkg.go.dev/tailscale.com/tsnet) for Node.js / TypeScript:
run a tailnet node inside your Node process, then `listen`, `dial` and `whois` without
`tailscaled`. Built on [libtailscale](https://github.com/tailscale/libtailscale)
(Go `-buildmode=c-shared`), called through [koffi](https://koffi.dev).

Status: M2 (tags, WhoIs, ListenTLS, logs). Linux and macOS, Node >= 22.18. Not published to npm.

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

// call another tailnet host
http.get({ host: "100.101.102.103", port: 8080, createConnection: ts.createConnection });

// MagicDNS names work for dial
const sock = await ts.dial("tcp", "other-host:8080");

// who is calling? (node name, tags, user)
await ts.whois("100.64.0.3");

// HTTPS with the tailnet certificate (needs MagicDNS + HTTPS enabled)
(await ts.listenTLS("tcp", ":443")).attach(httpServer);
```

By default tsnet uploads its logs to Tailscale's log service like `tailscaled` does.
`disableLogUpload()` turns that off for the whole process (Tailscale support can't see
those logs afterwards). Without `logger` or `logFd`, user-facing lines (such as the login URL)
go to stderr and debug lines are dropped. Logging never blocks tsnet: if the event loop falls
far behind, lines are dropped.

Connections come back from Go as socketpair fds and are wrapped in ordinary
`net.Socket`s, so data moves through Node's normal I/O. Only setup calls cross the FFI.

## Develop

```sh
npm ci
npm run build      # go/ -> prebuilds/<platform>-<arch>/libtailscale.{so,dylib}, plus test/fakecontrol
npm run typecheck
npm test           # E2E on a local fake tailnet: no real tailnet, no auth key
```

`test/fakecontrol` runs Tailscale's own test control server and a local DERP/STUN relay
on 127.0.0.1. Tests set `TS_NO_LOGS_NO_SUPPORT=true` so nothing is uploaded to Tailscale's log service.

## Layout

- `go/` tsnet as a C library (starts from libtailscale, BSD-3-Clause; see `go/README.md`)
- `src/` TypeScript API: `TsnetServer`, `TsnetListener`, `TsnetError`
- `test/` E2E tests and the fake control server
- `examples/` runnable examples

## Roadmap

- M1 foundation: Go shim, koffi binding, fake-control E2E on Linux and macOS CI (done)
- M2 Go additions: `advertiseTags`, direct WhoIs, `listenTLS`, `logger`, `disableLogUpload` (done; TLS handshake untested until M4)
- M3 API and packaging: `fetch` / http agent, AbortSignal, per-platform prebuilt packages
- M4 real tailnet check on the Mac mini (auth key handled by the owner only)
- M5 if needed: replace koffi with an N-API addon
