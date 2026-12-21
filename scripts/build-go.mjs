// Builds go/ as a C shared library into prebuilds/<platform>-<arch>/.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const ext = process.platform === "darwin" ? "dylib" : "so";
const outDir = path.join(root, "prebuilds", `${process.platform}-${process.arch}`);
fs.mkdirSync(outDir, { recursive: true });
const out = path.join(outDir, `libtailscale.${ext}`);
const env = { ...process.env, CGO_ENABLED: "1" };
if (process.platform === "darwin") {
  const target = process.env.MACOS_TARGET ?? "14.0";
  env.MACOSX_DEPLOYMENT_TARGET = target;
  env.CGO_CFLAGS = `${env.CGO_CFLAGS ?? ""} -mmacos-version-min=${target}`.trim();
  env.CGO_LDFLAGS = `${env.CGO_LDFLAGS ?? ""} -mmacos-version-min=${target}`.trim();
}
execFileSync("go", ["build", "-buildmode=c-shared", "-trimpath", "-ldflags=-s -w", "-o", out, "."], {
  cwd: path.join(root, "go"),
  env,
  stdio: "inherit",
});
fs.rmSync(out.replace(/\.(so|dylib)$/, ".h"), { force: true });
console.log(`built ${path.relative(root, out)} (${(fs.statSync(out).size / 1e6).toFixed(1)} MB)`);
