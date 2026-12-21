import http from "node:http";
import net from "node:net";
import readline from "node:readline";
import tls from "node:tls";
import { Agent, fetch as undiciFetch, type RequestInfo, type RequestInit, type Response } from "undici";
import { c, nativeMessage } from "./native.ts";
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
  /** Tags to request for this node, e.g. ["tag:agent-duet"] (tsnet.Server.AdvertiseTags). */
  advertiseTags?: string[];
  /**
   * Receives tsnet's log lines. kind "user" is tsnet.Server.UserLogf (e.g. the
   * interactive login URL); "debug" is the backend's detailed Logf. Lines are
   * dropped if the event loop falls far behind. Errors thrown here are reported
   * with process.emitWarning, not rethrown.
   * Default: "user" lines go to stderr, "debug" lines are dropped.
   */
  logger?: (line: string, kind: "user" | "debug") => void;
  /** fd to write all Go logs to instead of `logger`; -1 discards them all. */
  logFd?: number;
}

/**
 * Stop tsnet from uploading logs to Tailscale's log service (log.tailscale.com),
 * like TS_NO_LOGS_NO_SUPPORT=true. Process-wide; call before up(). Tailscale
 * support can't see this node's logs afterwards.
 */
const defaultLogger = (line: string, kind: "user" | "debug") => {
  if (kind === "user") process.stderr.write(`tsnet: ${line}\n`);
};

export function disableLogUpload(): void {
  c.setNoLogsNoSupport();
}

/** apitype.WhoIsResponse, trimmed to the fields most callers need. */
export interface WhoIsResult {
  // Use StableID to identify a node: ID is an int64 in Go and loses precision above 2^53 in JS.
  node: { ID: number; StableID: string; Name: string; Addresses: string[]; Tags?: string[]; [k: string]: unknown };
  // UserProfile.ID is also an int64; compare users by LoginName.
  userProfile: { ID: number; LoginName: string; DisplayName: string; [k: string]: unknown };
  capMap?: Record<string, unknown[]>;
  raw: unknown;
}

type Network = "tcp" | "tcp4" | "tcp6" | "udp" | "udp4" | "udp6";

/** How long fetch/httpAgent wait for a tailnet connection by default. */
const CONNECT_TIMEOUT_MS = 10_000;

/** Ids for cancellable calls (TsnetCancelOp), unique per process. */
let nextOpId = 1;

function joinHostPort(host: string, port: number): string {
  const h = host.replace(/^\[|\]$/g, "");
  return net.isIPv6(h) ? `[${h}]:${port}` : `${h}:${port}`;
}

/** A tailnet node inside this Node.js process (mirrors Go's tsnet.Server). */
export class TsnetServer {
  readonly sd: number;
  #closed = false;
  #closing?: Promise<void>;
  #dispatcher?: Agent;
  #logSocket?: net.Socket;
  #loopback?: { addr: string; proxyCred: string; localAPICred: string };

  constructor(opts: TsnetOptions = {}) {
    this.sd = c.newServer();
    try {
      this.#configure(opts);
    } catch (e) {
      c.close(this.sd); // don't leave the Go-side server behind
      this.#logSocket?.destroy();
      throw e;
    }
  }

  #configure(opts: TsnetOptions): void {
    const set = (rc: number, op: string) => {
      if (rc !== 0) throw this.error(op);
    };
    if (opts.dir) set(c.setDir(this.sd, opts.dir), "set_dir");
    if (opts.hostname) set(c.setHostname(this.sd, opts.hostname), "set_hostname");
    if (opts.authKey) set(c.setAuthKey(this.sd, opts.authKey), "set_authkey");
    if (opts.controlURL) set(c.setControlURL(this.sd, opts.controlURL), "set_control_url");
    if (opts.ephemeral) set(c.setEphemeral(this.sd, 1), "set_ephemeral");
    if (opts.advertiseTags?.length) set(c.setAdvertiseTags(this.sd, opts.advertiseTags.join(",")), "set_advertise_tags");
    if (opts.logFd !== undefined) {
      set(c.setLogFd(this.sd, opts.logFd), "set_logfd");
      return;
    }
    const logFd = c.logPipe(this.sd);
    if (logFd < 0) throw this.error("log_pipe");
    this.#logSocket = new net.Socket({ fd: logFd, readable: true, writable: false });
    this.#logSocket.unref();
    const logger = opts.logger ?? defaultLogger;
    readline.createInterface({ input: this.#logSocket }).on("line", (l) => {
      try {
        logger(l.slice(2), l.startsWith("U ") ? "user" : "debug");
      } catch (e) {
        process.emitWarning(`tsnet-node: logger threw: ${e instanceof Error ? e.message : String(e)}`);
      }
    });
  }

  /** Build a TsnetError carrying the library's last error message. */
  error(op: string): TsnetError {
    return new TsnetError(op, c.errmsg(this.sd));
  }

  /**
   * Connect and wait until the node is usable (tsnet.Server.Up). Aborting `signal`
   * cancels this call and rejects with its reason; the server stays open (call close()).
   */
  async up(opts: { signal?: AbortSignal } = {}): Promise<void> {
    this.#assertOpen("up");
    const { signal } = opts;
    signal?.throwIfAborted();
    const id = nextOpId++;
    const onAbort = () => void c.cancelOp(this.sd, id);
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      try {
        await c.upOp(this.sd, id);
      } catch (e) {
        if (signal?.aborted) throw signal.reason;
        throw new TsnetError("up", nativeMessage(e));
      }
      if (signal?.aborted) throw signal.reason;
    } finally {
      signal?.removeEventListener("abort", onAbort);
    }
  }

  tailscaleIPs(): string[] {
    const ips = c.getIps(this.sd);
    if (ips === null) throw this.error("getips");
    return ips.split(",").filter(Boolean);
  }

  listen(network: Network, addr: string): TsnetListener {
    const fd = c.listen(this.sd, network, addr);
    if (fd < 0) throw this.error("listen");
    return new TsnetListener(fd, (op) => this.error(op));
  }

  /**
   * Listen with TLS using the node's tailnet HTTPS certificate (tsnet.Server.ListenTLS).
   * Needs MagicDNS and HTTPS enabled for the tailnet. TCP only.
   */
  async listenTLS(network: "tcp", addr: string): Promise<TsnetListener> {
    const fd = await c.listenTLS(this.sd, network, addr).catch((e) => {
      throw new TsnetError("listen_tls", nativeMessage(e));
    });
    return new TsnetListener(fd, (op) => this.error(op));
  }

  /**
   * Dial an address on the tailnet; resolves to an ordinary net.Socket. Hostnames are
   * resolved with MagicDNS. Aborting `signal` cancels the dial and rejects at once.
   */
  async dial(network: Network, addr: string, opts: { signal?: AbortSignal } = {}): Promise<net.Socket> {
    this.#assertOpen("dial");
    const { signal } = opts;
    signal?.throwIfAborted();
    const id = nextOpId++;
    const connected = c.dialOp(this.sd, network, addr, id).then(
      (fd) => new net.Socket({ fd, readable: true, writable: true }),
      (e) => {
        throw new TsnetError("dial", nativeMessage(e));
      },
    );
    if (!signal) return connected;
    return new Promise<net.Socket>((resolve, reject) => {
      const onAbort = () => {
        c.cancelOp(this.sd, id);
        reject(signal.reason);
        connected.then((s) => s.destroy(), () => {});
      };
      signal.addEventListener("abort", onAbort, { once: true });
      connected.then(
        (s) => {
          signal.removeEventListener("abort", onAbort);
          if (signal.aborted) s.destroy();
          else resolve(s);
        },
        (e) => {
          signal.removeEventListener("abort", onAbort);
          reject(e);
        },
      );
    });
  }

  /**
   * An undici dispatcher whose connections go over the tailnet (http and https).
   * Use with undici's own fetch/request, or just call `ts.fetch`.
   */
  dispatcher(): Agent {
    this.#assertOpen("fetch");
    this.#dispatcher ??= new Agent({
      connect: (opts, cb) => {
        const host = String(opts.hostname);
        const https = opts.protocol === "https:";
        const port = opts.port ? Number(opts.port) : https ? 443 : 80;
        this.dial("tcp", joinHostPort(host, port), { signal: AbortSignal.timeout(CONNECT_TIMEOUT_MS) }).then(
          (sock) => {
            if (!https) return cb(null, sock);
            const t = tls.connect({ socket: sock, servername: opts.servername || host, ALPNProtocols: ["http/1.1"] });
            t.once("secureConnect", () => cb(null, t));
            t.once("error", (e) => cb(e, null));
          },
          (e) => cb(e, null),
        );
      },
    });
    return this.#dispatcher;
  }

  /**
   * fetch() whose connections go over the tailnet, e.g. `ts.fetch("http://my-host/mcp")`.
   * It is undici's fetch: a global Request is accepted, but the Response is undici's
   * class, and a global FormData body isn't supported.
   */
  fetch = (input: RequestInfo | globalThis.Request, init: RequestInit = {}): Promise<Response> => {
    const dispatcher = this.dispatcher();
    if (typeof globalThis.Request === "function" && input instanceof globalThis.Request) {
      const r = input;
      input = r.url;
      init = {
        method: r.method,
        headers: Object.fromEntries(r.headers),
        body: r.body ?? undefined,
        redirect: r.redirect,
        signal: r.signal,
        ...(r.body ? { duplex: "half" } : {}),
        ...init,
      } as RequestInit;
    }
    return undiciFetch(input as RequestInfo, { ...init, dispatcher });
  };

  /** An http.Agent for node:http clients: `http.get(url, { agent: ts.httpAgent() })`. */
  httpAgent(options: http.AgentOptions = { keepAlive: true }): http.Agent {
    const server = this;
    return new (class TsnetHttpAgent extends http.Agent {
      createConnection(
        opts: http.ClientRequestArgs,
        cb?: (err: Error | null, stream: import("node:stream").Duplex) => void,
      ): undefined {
        const signal = AbortSignal.timeout(Number(opts.timeout) || CONNECT_TIMEOUT_MS);
        server.dial("tcp", joinHostPort(String(opts.host ?? opts.hostname), Number(opts.port ?? 80)), { signal }).then(
          (s) => cb?.(null, s),
          (e) => cb?.(e, undefined as never),
        );
        return undefined;
      }
    })(options);
  }

  /** http(s).request option: `{ createConnection: ts.createConnection }`. */
  createConnection = (opts: { host?: string; port?: number | string }, cb: (err: Error | null, s?: net.Socket) => void) => {
    this.dial("tcp", joinHostPort(String(opts.host), Number(opts.port ?? 80))).then((s) => cb(null, s), (e) => cb(e));
    return undefined;
  };

  /** Loopback LocalAPI + SOCKS5 server (tsnet.Server.Loopback). */
  loopback() {
    if (this.#loopback) return this.#loopback;
    const lb = c.loopback(this.sd);
    if (!lb) throw this.error("loopback");
    this.#loopback = lb;
    return lb;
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
    const json = await c.whois(this.sd, addr).catch((e) => {
      throw new TsnetError("whois", nativeMessage(e));
    });
    const raw = JSON.parse(json ?? "null");
    return { node: raw.Node, userProfile: raw.UserProfile, capMap: raw.CapMap ?? undefined, raw };
  }

  status(): Promise<unknown> {
    return this.localAPI("status");
  }

  /**
   * Shut the node down (tsnet.Server.Close). Pending up() and dial() calls are
   * cancelled first. Runs on a Go goroutine, not a Node worker thread. Safe to
   * call more than once.
   */
  close(): Promise<void> {
    if (!this.#closing) {
      this.#closed = true;
      const dispatcher = this.#dispatcher;
      this.#dispatcher = undefined;
      this.#closing = (async () => {
        await dispatcher?.destroy().catch(() => {});
        const doneFd = c.closeAsync(this.sd);
        if (doneFd >= 0) {
          const done = new net.Socket({ fd: doneFd, readable: true, writable: false });
          await new Promise<void>((resolve) => {
            done.once("data", () => resolve());
            done.once("close", () => resolve());
            done.once("error", () => resolve());
          });
          done.destroy();
        }
        this.#logSocket?.destroy();
      })();
    }
    return this.#closing;
  }

  #assertOpen(op: string): void {
    if (this.#closed) throw new TsnetError(op, "server closed");
  }

  get closed(): boolean {
    return this.#closed;
  }

  [Symbol.asyncDispose](): Promise<void> {
    return this.close();
  }

  /** Starts close() without waiting for it (for `using`). */
  [Symbol.dispose](): void {
    void this.close();
  }
}
