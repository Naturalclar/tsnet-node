// Publishes a release from the tarballs CI built, for releasing from a laptop
// that can only build its own platform. Run it on main after `npm run release`
// has pushed the "Release vX.Y.Z" commit and CI on that commit is green:
//
//   node scripts/publish-from-ci.mjs --dry-run   # check what would be published
//   node scripts/publish-from-ci.mjs             # publish (npm may ask for a one-time password)
//
// Needs the GitHub CLI (gh) signed in, and npm signed in. Platform packages go
// first, so tsnet-node's optional dependencies exist when it is published.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const dryRun = process.argv.includes("--dry-run");
const otpArg = process.argv.find((a) => a.startsWith("--otp="));
const sh = (cmd, args, opts = {}) => execFileSync(cmd, args, { cwd: root, encoding: "utf8", ...opts }).trim();

const { version } = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
const tag = `v${version}`;
const sha = sh("git", ["rev-list", "-n", "1", tag]);
console.log(`release ${tag} at ${sha.slice(0, 7)}`);

const runs = JSON.parse(
  sh("gh", ["run", "list", "--workflow", "ci", "--commit", sha, "--json", "databaseId,status,conclusion", "--limit", "5"]),
);
const run = runs.find((r) => r.status === "completed" && r.conclusion === "success");
if (!run) throw new Error(`no green CI run for ${tag} yet: ${JSON.stringify(runs)}`);

const dir = fs.mkdtempSync(path.join(os.tmpdir(), `tsnet-node-${version}-`));
execFileSync("gh", ["run", "download", String(run.databaseId), "--dir", dir], { cwd: root, stdio: "inherit" });
const tarballs = fs
  .readdirSync(dir, { recursive: true })
  .filter((f) => f.endsWith(".tgz"))
  .map((f) => path.join(dir, f));

const targets = fs.readdirSync(path.join(root, "npm"), { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
const pick = (name) => {
  const t = tarballs.find((f) => path.basename(f) === `${name}-${version}.tgz`);
  if (!t) throw new Error(`CI run ${run.databaseId} has no ${name}-${version}.tgz`);
  return t;
};
const order = [...targets.map((t) => pick(`tsnet-node-${t}`)), pick("tsnet-node")];

for (const t of order) {
  const args = ["publish", t, "--access", "public"];
  if (dryRun) args.push("--dry-run");
  if (otpArg) args.push(otpArg);
  console.log(`\nnpm ${args.join(" ")}`);
  execFileSync("npm", args, { stdio: "inherit" });
}
console.log(dryRun ? "\ndry run done, nothing published" : `\npublished ${tag}`);
