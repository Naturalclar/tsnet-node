// Sets every platform package in npm/ to the given version, so it matches the
// main package. release-it runs this after bumping package.json.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const version = process.argv[2];
if (!/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(version ?? "")) throw new Error(`bad version: ${version}`);
const npmDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "npm");
for (const d of fs.readdirSync(npmDir, { withFileTypes: true }).filter((d) => d.isDirectory())) {
  const file = path.join(npmDir, d.name, "package.json");
  const pkg = JSON.parse(fs.readFileSync(file, "utf8"));
  pkg.version = version;
  fs.writeFileSync(file, JSON.stringify(pkg, null, 2) + "\n");
  console.log(`${pkg.name} -> ${version}`);
}
