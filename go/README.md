# go/

Go side of tsnet-node: tsnet compiled as a C shared library.

`tailscale.go`, `tailscale.c`, `tailscale.h`, `fd_*.go` start as copies of
[tailscale/libtailscale](https://github.com/tailscale/libtailscale) at commit
6e39932dde8ba75d13a79281cb0792d78e74e79f (BSD-3-Clause, see LICENSE.libtailscale).
Functions that upstream lacks (tags, WhoIs, ListenTLS, log callback) are added here (M2).

Build: `npm run build:go` (or `go build -buildmode=c-shared -o ../prebuilds/libtailscale.so .`).
