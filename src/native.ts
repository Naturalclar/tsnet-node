// Loads the Go c-shared library (see ../go). go/napi.c makes the same file a
// Node-API addon, so it is loaded with process.dlopen and needs no FFI package.
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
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

/**
 * The functions go/napi.c exports. Calls that fail return -1 or null (read the
 * message with errmsg), except the Promise ones, which reject with an Error
 * whose message is the library's error text and whose `code` is its return code.
 */
export interface Native {
  newServer(): number;
  close(sd: number): number;
  setDir(sd: number, dir: string): number;
  setHostname(sd: number, hostname: string): number;
  setAuthKey(sd: number, authKey: string): number;
  setControlURL(sd: number, url: string): number;
  setAdvertiseTags(sd: number, csv: string): number;
  setEphemeral(sd: number, ephemeral: number): number;
  setLogFd(sd: number, fd: number): number;
  errmsg(sd: number): string;
  /** "ip4,ip6", or null on error. */
  getIps(sd: number): string | null;
  /** Reading end of the log socketpair, or -1. */
  logPipe(sd: number): number;
  /** Reading end of the "close finished" socketpair, or -1. */
  closeAsync(sd: number): number;
  /** Listener fd, or -1. */
  listen(sd: number, network: string, addr: string): number;
  /** Peer IP of an accepted conn ("" if unknown). */
  remoteAddr(listenerFd: number, connFd: number): string;
  loopback(sd: number): { addr: string; proxyCred: string; localAPICred: string } | null;
  cancelOp(sd: number, id: number): number;
  setNoLogsNoSupport(): void;
  closeFd(fd: number): number;
  /** shutdown(fd, SHUT_RDWR) */
  shutdownFd(fd: number): number;
  upOp(sd: number, id: number): Promise<void>;
  /** Resolves to the conn fd. */
  dialOp(sd: number, network: string, addr: string, id: number): Promise<number>;
  /** Resolves to the listener fd. */
  listenTLS(sd: number, network: string, addr: string): Promise<number>;
  /** Resolves to the conn fd. Rejects with an empty message; ask the server's errmsg. */
  accept(listenerFd: number): Promise<number>;
  /** Resolves to the JSON of apitype.WhoIsResponse. */
  whois(sd: number, addr: string): Promise<string | null>;
}

function load(file: string): Native {
  const mod = { exports: {} as Native };
  process.dlopen(mod, file, os.constants.dlopen.RTLD_NOW);
  if (typeof mod.exports.newServer !== "function") {
    throw new Error(`tsnet-node: ${file} is not a tsnet-node build (no Node-API exports); rebuild with "npm run build:go"`);
  }
  return mod.exports;
}

export const c: Native = load(resolveLibraryPath());

/** The message of an Error the native Promises reject with. */
export function nativeMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
