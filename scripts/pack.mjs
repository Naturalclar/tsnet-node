// Packs tsnet-node and the platform package for this machine into pack/.
// Nothing is published. Run `npm run build` first.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const target = `${process.platform}-${process.arch}`;
const ext = process.platform === "darwin" ? "dylib" : "so";
const outDir = path.join(root, "pack");
fs.rmSync(outDir, { recursive: true, force: true });
fs.mkdirSync(outDir);
const run = (cmd, args, cwd) => execFileSync(cmd, args, { cwd, stdio: ["ignore", "pipe", "inherit"] }).toString().trim();

// 1. Platform package: copy the built library in, then pack.
const platDir = path.join(root, "npm", target);
if (!fs.existsSync(platDir)) throw new Error(`no npm/${target} package`);
const lib = path.join(root, "prebuilds", target, `libtailscale.${ext}`);
if (!fs.existsSync(lib)) throw new Error(`missing ${path.relative(root, lib)}; run npm run build:go`);
fs.copyFileSync(lib, path.join(platDir, `libtailscale.${ext}`));
fs.copyFileSync(path.join(root, "go", "LICENSE.libtailscale"), path.join(platDir, "LICENSE.libtailscale"));
fs.copyFileSync(path.join(root, "LICENSE"), path.join(platDir, "LICENSE"));
console.log("packed", run("npm", ["pack", "--pack-destination", outDir], platDir));

// 2. Main package: compile to dist/, then pack a staged copy whose package.json
//    lists every platform package as an optional dependency.
run("npx", ["tsc", "-p", "tsconfig.build.json"], root);
const stage = path.join(outDir, "stage");
fs.mkdirSync(stage);
for (const f of ["dist", "README.md", "LICENSE"]) fs.cpSync(path.join(root, f), path.join(stage, f), { recursive: true });
const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
pkg.optionalDependencies = Object.fromEntries(
  fs
    .readdirSync(path.join(root, "npm"), { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => JSON.parse(fs.readFileSync(path.join(root, "npm", d.name, "package.json"), "utf8")))
    .map((p) => [p.name, p.version]),
);
delete pkg.devDependencies;
delete pkg.scripts;
delete pkg.private;
fs.writeFileSync(path.join(stage, "package.json"), JSON.stringify(pkg, null, 2) + "\n");
console.log("packed", run("npm", ["pack", "--pack-destination", outDir], stage));
fs.rmSync(stage, { recursive: true });
