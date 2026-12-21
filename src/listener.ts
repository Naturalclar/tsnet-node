import net from "node:net";
import fs from "node:fs";
const dbgjs = (m: string) => {
  if (process.env.TSNET_NODE_DEBUG) fs.writeSync(2, `DBGJS ${new Date().toISOString()} ${m}\n`);
};
import { c, callAsync, cstr, SHUT_RDWR } from "./native.ts";
import { TsnetError } from "./errors.ts";

export interface AcceptedConn {
  socket: net.Socket;
  /** Tailnet IP of the peer (use with TsnetServer.whois). */
  remoteAddr: string;
}

/** A tailnet listener (tsnet.Server.Listen). Iterate it with `for await`. */
export class TsnetListener implements AsyncIterable<AcceptedConn> {
  readonly fd: number;
  #errmsg: (op: string) => TsnetError;
  #closed = false;
  #pending: Promise<unknown> | undefined;

  constructor(fd: number, errmsg: (op: string) => TsnetError) {
    this.fd = fd;
    this.#errmsg = errmsg;
  }

  get closed(): boolean {
    return this.#closed;
  }

  async accept(): Promise<AcceptedConn> {
    if (this.#closed) throw new TsnetError("accept", "listener closed");
    const out = [0];
    const call = callAsync(c.accept, this.fd, out);
    this.#pending = call;
    let rc: number;
    try {
      rc = await call;
    } finally {
      this.#pending = undefined;
    }
    if (rc !== 0) throw this.#closed ? new TsnetError("accept", "listener closed") : this.#errmsg("accept");
    const connFd = out[0];
    dbgjs(`accept listener=${this.fd} conn=${connFd}`);
    const buf = Buffer.alloc(64);
    c.remoteAddr(this.fd, connFd, buf, buf.length);
    const socket = new net.Socket({ fd: connFd, readable: true, writable: true });
    dbgjs(`accepted socket fd=${connFd} handle=${(socket as any)._handle?.fd}`);
    socket.on("error", (e) => dbgjs(`accepted fd=${connFd} error ${e.message}`));
    socket.on("end", () => dbgjs(`accepted fd=${connFd} end`));
    socket.on("close", (h) => dbgjs(`accepted fd=${connFd} close hadError=${h}`));
    return { socket, remoteAddr: cstr(buf) };
  }

  async *[Symbol.asyncIterator](): AsyncIterator<AcceptedConn> {
    while (!this.#closed) {
      try {
        yield await this.accept();
      } catch (e) {
        if (this.#closed) return;
        throw e;
      }
    }
  }

  /** Feed accepted sockets into a node server, e.g. `ln.attach(http.createServer(handler))`. */
  attach(server: net.Server): this {
    void (async () => {
      for await (const { socket, remoteAddr } of this) {
        (socket as net.Socket & { tsnetRemoteAddr?: string }).tsnetRemoteAddr = remoteAddr;
        server.emit("connection", socket);
      }
    })().catch((e) => server.emit("error", e));
    return this;
  }

  /**
   * Stop listening. close(2) alone does not wake a thread blocked in accept, so shut the
   * socket down first, and release the fd only after any pending accept has returned
   * (so the fd number can't be reused under it).
   */
  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    dbgjs(`listener close ${this.fd} pending=${!!this.#pending}`);
    c.shutdownFd(this.fd, SHUT_RDWR);
    const pending = this.#pending;
    if (pending) void pending.catch(() => {}).finally(() => {
      dbgjs(`listener closeFd ${this.fd} (after pending)`);
      c.closeFd(this.fd);
    });
    else {
      dbgjs(`listener closeFd ${this.fd} (now)`);
      c.closeFd(this.fd);
    }
  }
}
