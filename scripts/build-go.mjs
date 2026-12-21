// Builds go/ as a C shared library into prebuilds/<platform>-<arch>/. The library
// is libtailscale plus the Node-API binding in go/napi.c, so Node loads it
// directly with process.dlopen.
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

// go/napi.c needs node_api.h. Node's own headers ship with every official build
// (<prefix>/include/node); NODE_API_INCLUDE overrides the location.
const include = process.env.NODE_API_INCLUDE ?? path.join(path.dirname(process.execPath), "..", "include", "node");
if (!fs.existsSync(path.join(include, "node_api.h"))) {
  throw new Error(`node_api.h not found in ${include}; set NODE_API_INCLUDE to a directory that has it`);
}
env.CGO_CFLAGS = `${env.CGO_CFLAGS ?? ""} -I${include}`.trim();
// napi_* symbols come from the node binary at load time. Linux leaves undefined
// symbols in a shared library to the loader by default; macOS has to be told.
if (process.platform === "darwin") {
  env.CGO_LDFLAGS = `${env.CGO_LDFLAGS ?? ""} -Wl,-undefined,dynamic_lookup`.trim();
}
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
