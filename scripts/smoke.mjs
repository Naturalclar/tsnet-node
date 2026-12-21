// Installs the tarballs from pack/ into a fresh project and loads them, the way a
// user would. With CONTROL_URL set (a running test/fakecontrol), it also brings a
// node up. No real tailnet, no auth key.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const packDir = path.join(root, "pack");
const tarballs = fs.readdirSync(packDir).filter((f) => f.endsWith(".tgz")).map((f) => path.join(packDir, f));
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tsnet-node-smoke-"));
const run = (cmd, args) => execFileSync(cmd, args, { cwd: dir, stdio: "inherit", env: { ...process.env, LIBTAILSCALE_PATH: "" } });

fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "smoke", private: true, type: "module" }));
// The platform packages aren't on the registry yet, so skip the optional ones and
// install this machine's tarball directly.
run("npm", ["install", "--omit=optional", "--no-audit", "--no-fund", ...tarballs]);
fs.writeFileSync(
  path.join(dir, "smoke.mjs"),
  `import { TsnetServer, disableLogUpload } from "tsnet-node";
import fs from "node:fs";
disableLogUpload();
const controlURL = process.env.CONTROL_URL;
if (controlURL === "") throw new Error("CONTROL_URL is set but empty (fakecontrol not ready?)");
const ts = new TsnetServer({ hostname: "smoke", dir: fs.mkdtempSync("smoke-state-"), logFd: -1, controlURL });
if (controlURL) {
  await ts.up({ signal: AbortSignal.timeout(30_000) });
  console.log("smoke: up as", ts.tailscaleIPs().join(", "));
}
await ts.close();
console.log("smoke: ok");
`,
);
delete process.env.LIBTAILSCALE_PATH;
execFileSync(process.execPath, ["smoke.mjs"], { cwd: dir, stdio: "inherit" });
