import net from "node:net";
import { c, callAsync, cstr } from "./native.ts";
import { TsnetError } from "./errors.ts";
import { TsnetListener } from "./listener.ts";

export interface TsnetOptions {
  /** State directory (node key etc.). Defaults to tsnet's own default. */
  dir?: string;
  hostname?: string;
  /** Only needed on first run. Pass from the environment, never hard-code. */
  authKey?: string;
  controlURL?: string;
  ephemeral?: boolean;
  /** fd to write Go logs to; -1 (default) discards them. */
  logFd?: number;
}

export interface WhoIsResult {
  node: { Name: string; Tags?: string[]; [k: string]: unknown };
  userProfile: { LoginName: string; DisplayName: string; [k: string]: unknown };
  raw: unknown;
}

type Network = "tcp" | "tcp4" | "tcp6" | "udp" | "udp4" | "udp6";

/** A tailnet node inside this Node.js process (mirrors Go's tsnet.Server). */
export class TsnetServer {
  readonly sd: number;
  #closed = false;
  #loopback?: { addr: string; proxyCred: string; localAPICred: string };

  constructor(opts: TsnetOptions = {}) {
    this.sd = c.new();
    const set = (rc: number, op: string) => {
      if (rc !== 0) throw this.error(op);
    };
    if (opts.dir) set(c.setDir(this.sd, opts.dir), "set_dir");
    if (opts.hostname) set(c.setHostname(this.sd, opts.hostname), "set_hostname");
    if (opts.authKey) set(c.setAuthKey(this.sd, opts.authKey), "set_authkey");
    if (opts.controlURL) set(c.setControlURL(this.sd, opts.controlURL), "set_control_url");
    if (opts.ephemeral) set(c.setEphemeral(this.sd, 1), "set_ephemeral");
    set(c.setLogFd(this.sd, opts.logFd ?? -1), "set_logfd");
  }

  /** Build a TsnetError carrying the library's last error message. */
  error(op: string): TsnetError {
    const buf = Buffer.alloc(1024);
    c.errmsg(this.sd, buf, buf.length);
    return new TsnetError(op, cstr(buf));
  }

  /** Connect and wait until the node is usable (tsnet.Server.Up). Abort with close(). */
  async up(): Promise<void> {
    if ((await callAsync(c.up, this.sd)) !== 0) throw this.error("up");
  }

  tailscaleIPs(): string[] {
    const buf = Buffer.alloc(256);
    if (c.getIps(this.sd, buf, buf.length) !== 0) throw this.error("getips");
    return cstr(buf).split(",").filter(Boolean);
  }

  listen(network: Network, addr: string): TsnetListener {
    const out = [0];
    if (c.listen(this.sd, network, addr, out) !== 0) throw this.error("listen");
    return new TsnetListener(out[0], (op) => this.error(op));
  }

  /** Dial an address on the tailnet; resolves to an ordinary net.Socket. */
  async dial(network: Network, addr: string): Promise<net.Socket> {
    const out = [0];
    if ((await callAsync(c.dial, this.sd, network, addr, out)) !== 0) throw this.error("dial");
    return new net.Socket({ fd: out[0], readable: true, writable: true });
  }

  /** http(s).request option: `{ createConnection: ts.createConnection }`. */
  createConnection = (opts: { host?: string; port?: number | string }, cb: (err: Error | null, s?: net.Socket) => void) => {
    this.dial("tcp", `${opts.host}:${opts.port ?? 80}`).then((s) => cb(null, s), (e) => cb(e));
    return undefined;
  };

  /** Loopback LocalAPI + SOCKS5 server (tsnet.Server.Loopback). */
  loopback() {
    if (this.#loopback) return this.#loopback;
    const addr = Buffer.alloc(128);
    const proxy = Buffer.alloc(33);
    const local = Buffer.alloc(33);
    if (c.loopback(this.sd, addr, addr.length, proxy, local) !== 0) throw this.error("loopback");
    this.#loopback = { addr: cstr(addr), proxyCred: cstr(proxy), localAPICred: cstr(local) };
    return this.#loopback;
  }

  /** GET a LocalAPI endpoint (what Go's local.Client wraps). */
  async localAPI(pathAndQuery: string): Promise<unknown> {
    const lb = this.loopback();
    const res = await fetch(`http://${lb.addr}/localapi/v0/${pathAndQuery}`, {
      headers: {
        "Sec-Tailscale": "localapi",
        Authorization: "Basic " + Buffer.from(`:${lb.localAPICred}`).toString("base64"),
      },
    });
    if (!res.ok) throw new TsnetError("localapi", `${pathAndQuery}: ${res.status} ${await res.text()}`);
    return res.json();
  }

  /** Who is this tailnet peer? addr is an IP or IP:port (local.Client.WhoIs). */
  async whois(addr: string): Promise<WhoIsResult> {
    const raw = (await this.localAPI(`whois?addr=${encodeURIComponent(addr)}`)) as any;
    return { node: raw.Node, userProfile: raw.UserProfile, raw };
  }

  status(): Promise<unknown> {
    return this.localAPI("status");
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    c.close(this.sd);
  }

  [Symbol.dispose](): void {
    this.close();
  }
}
