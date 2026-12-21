# go/

Go side of tsnet-node: tsnet compiled as a C shared library.

`tailscale.go`, `tailscale.c`, `tailscale.h`, `fd_*.go` start as copies of
[tailscale/libtailscale](https://github.com/tailscale/libtailscale) at commit
6e39932dde8ba75d13a79281cb0792d78e74e79f (BSD-3-Clause, see LICENSE.libtailscale).
Additions in `tsnet_node.go`: `TsnetSetAdvertiseTags`, `TsnetWhoIs` + `TsnetFree`,
`TsnetListenTLS`, `TsnetLogPipe`, `TsnetSetNoLogsNoSupport`. Changes to upstream files:
`TsnetListen` is split so `serveListener` can be shared, and `TsnetSetLogFD(-1)` also
silences `UserLogf` (otherwise it prints to stderr).

Build: `npm run build:go` (or `go build -buildmode=c-shared -o ../prebuilds/libtailscale.so .`).
