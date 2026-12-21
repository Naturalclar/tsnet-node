// Serve HTTP only on your tailnet and greet callers by their Tailscale identity.
// First run needs an auth key from the environment:  TS_AUTHKEY=... node examples/http-server.ts
import http from "node:http";
import { TsnetServer, disableLogUpload } from "../src/index.ts";

disableLogUpload();
const ts = new TsnetServer({
  hostname: process.env.TS_HOSTNAME ?? "tsnet-node-example",
  dir: process.env.TS_STATE_DIR ?? ".tsnet-state",
  authKey: process.env.TS_AUTHKEY,
  logger: (line, kind) => kind === "user" && console.log(line),
});
await ts.up();
console.log("up as", ts.tailscaleIPs());

const server = http.createServer(async (req, res) => {
  const who = await ts.whois((req.socket as any).tsnetRemoteAddr);
  res.end(`hello ${who.userProfile.LoginName} from ${who.node.Name}\n`);
});
ts.listen("tcp", ":80").attach(server);
process.on("SIGINT", async () => {
  await ts.close();
  process.exit(0);
});
