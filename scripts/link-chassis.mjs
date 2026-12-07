// Links @chassis/* into node_modules from $CHASSIS_ROOT (default ~/Developer/chassis).
// Worktree-safe: no relative paths into a sibling checkout.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const PACKAGES = ["chat"];
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const chassis = path.resolve(process.env.CHASSIS_ROOT ?? path.join(os.homedir(), "Developer", "chassis"));

let failed = false;
for (const pkg of PACKAGES) {
  const src = path.join(chassis, "packages", pkg);
  if (!fs.existsSync(path.join(src, "package.json"))) {
    console.error(`link-chassis: @chassis/${pkg} not found at ${src}. Clone chassis there or set CHASSIS_ROOT.`);
    failed = true;
    continue;
  }
  const dest = path.join(root, "node_modules", "@chassis", pkg);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.rmSync(dest, { recursive: true, force: true });
  fs.symlinkSync(src, dest, "dir");
  console.log(`link-chassis: @chassis/${pkg} -> ${src}`);
}
if (failed) process.exit(1);
