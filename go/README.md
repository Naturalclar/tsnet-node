# go/

Go side of tsnet-node: tsnet compiled as a C shared library.

`tailscale.go`, `tailscale.c`, `tailscale.h`, `fd_*.go` start as copies of
[tailscale/libtailscale](https://github.com/tailscale/libtailscale) at commit
6e39932dde8ba75d13a79281cb0792d78e74e79f (BSD-3-Clause, see LICENSE.libtailscale).
Additions in `tsnet_node.go`: `TsnetSetAdvertiseTags`, `TsnetWhoIs` + `TsnetFree`,
`TsnetListenTLS`, `TsnetLogPipe`, `TsnetSetNoLogsNoSupport`. Changes to upstream files:
`TsnetListen` is split so `serveListener` can be shared, and `TsnetSetLogFD(-1)` also
silences `UserLogf` (otherwise it prints to stderr).

`napi.c` is the Node-API binding: cgo compiles it into the same library, which then
exports `napi_register_module_v1` and is loaded with `process.dlopen`. It needs Node's
`node_api.h` (from Node's own `include/node`, or `NODE_API_INCLUDE`). The `napi_*` symbols
are resolved from the node binary at load time (`-undefined dynamic_lookup` on macOS).
The C API (`tailscale_*`) is still exported unchanged.

Build: `npm run build:go`, which sets the header path and linker flags.
