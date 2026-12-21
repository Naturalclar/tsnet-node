// Loads the Go c-shared library (see ../go) and declares its C functions with koffi.
import koffi from "koffi";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const libName = process.platform === "darwin" ? "libtailscale.dylib" : "libtailscale.so";

export function resolveLibraryPath(): string {
  if (process.env.LIBTAILSCALE_PATH) return process.env.LIBTAILSCALE_PATH;
  const target = `${process.platform}-${process.arch}`;
  // 1. A local build (npm run build:go), for development in this repo.
  const local = [
    path.join(here, "..", "prebuilds", target, libName),
    path.join(here, "..", "prebuilds", libName),
  ].find((p) => fs.existsSync(p));
  if (local) return local;
  // 2. The per-platform package installed as an optional dependency.
  const pkg = `tsnet-node-${target}`;
  try {
    return path.join(path.dirname(createRequire(import.meta.url).resolve(`${pkg}/package.json`)), libName);
  } catch {
    throw new Error(
      `tsnet-node: no libtailscale for ${target}. Install ${pkg}, run "npm run build:go", ` +
        `or set LIBTAILSCALE_PATH.`,
    );
  }
}

if (process.platform !== "linux" && process.platform !== "darwin") {
  throw new Error(`tsnet-node: unsupported platform ${process.platform} (Linux and macOS only)`);
}

const lib = koffi.load(resolveLibraryPath());
const libc = koffi.load(process.platform === "darwin" ? "libSystem.B.dylib" : "libc.so.6");

export const c = {
  new: lib.func("int tailscale_new()"),
  start: lib.func("int tailscale_start(int sd)"),
  up: lib.func("int tailscale_up(int sd)"),
  close: lib.func("int tailscale_close(int sd)"),
  setDir: lib.func("int tailscale_set_dir(int sd, const char *dir)"),
  setHostname: lib.func("int tailscale_set_hostname(int sd, const char *hostname)"),
  setAuthKey: lib.func("int tailscale_set_authkey(int sd, const char *authkey)"),
  setControlURL: lib.func("int tailscale_set_control_url(int sd, const char *url)"),
  setEphemeral: lib.func("int tailscale_set_ephemeral(int sd, int ephemeral)"),
  setLogFd: lib.func("int tailscale_set_logfd(int sd, int fd)"),
  getIps: lib.func("int tailscale_getips(int sd, _Out_ uint8_t *buf, size_t buflen)"),
  dial: lib.func("int tailscale_dial(int sd, const char *network, const char *addr, _Out_ int *conn)"),
  listen: lib.func("int tailscale_listen(int sd, const char *network, const char *addr, _Out_ int *ln)"),
  accept: lib.func("int tailscale_accept(int ln, _Out_ int *conn)"),
  remoteAddr: lib.func("int tailscale_getremoteaddr(int ln, int conn, _Out_ uint8_t *buf, size_t buflen)"),
  loopback: lib.func(
    "int tailscale_loopback(int sd, _Out_ uint8_t *addr, size_t addrlen, _Out_ uint8_t *proxy, _Out_ uint8_t *localapi)",
  ),
  errmsg: lib.func("int tailscale_errmsg(int sd, _Out_ uint8_t *buf, size_t buflen)"),
  // tsnet-node additions (go/tsnet_node.go)
  setAdvertiseTags: lib.func("int TsnetSetAdvertiseTags(int sd, const char *csv)"),
  whois: lib.func("int TsnetWhoIs(int sd, const char *addr, _Out_ void **json)"),
  free: lib.func("void TsnetFree(void *p)"),
  listenTLS: lib.func("int TsnetListenTLS(int sd, const char *network, const char *addr, _Out_ int *ln)"),
  logPipe: lib.func("int TsnetLogPipe(int sd, _Out_ int *fd)"),
  setNoLogsNoSupport: lib.func("void TsnetSetNoLogsNoSupport()"),
  upOp: lib.func("int TsnetUpOp(int sd, long long id, _Out_ uint8_t *err, size_t errlen)"),
  dialOp: lib.func(
    "int TsnetDialOp(int sd, const char *network, const char *addr, long long id, _Out_ int *conn, _Out_ uint8_t *err, size_t errlen)",
  ),
  cancelOp: lib.func("int TsnetCancelOp(int sd, long long id)"),
  closeAsync: lib.func("int TsnetCloseAsync(int sd, _Out_ int *fd)"),
  closeFd: libc.func("int close(int fd)"),
  shutdownFd: libc.func("int shutdown(int fd, int how)"),
};

/** shutdown(2) SHUT_RDWR is 2 on Linux and macOS. */
export const SHUT_RDWR = 2;

/** Run a blocking C call on the libuv threadpool so the event loop keeps running. */
export function callAsync(fn: any, ...args: unknown[]): Promise<number> {
  return new Promise((resolve, reject) =>
    fn.async(...args, (err: unknown, res: number) => (err ? reject(err) : resolve(res))),
  );
}

export function cstr(buf: Buffer): string {
  const end = buf.indexOf(0);
  return buf.subarray(0, end < 0 ? buf.length : end).toString("utf8");
}

/** Read a NUL-terminated C string the library allocated, then free it. */
export function takeCString(ptr: unknown): string | null {
  if (!ptr) return null;
  try {
    return koffi.decode(ptr, "char", -1) as string;
  } finally {
    c.free(ptr);
  }
}
