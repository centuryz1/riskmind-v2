import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { PI_PACKAGES, assertLocalPiLinks, resolveLocalPiPackages, verifyModelSnapshot } from "./pi-runtime.ts";

// Invoke npm's JavaScript entry directly: .cmd files cannot be spawned without
// a shell on Windows, and interpolating workspace paths into a shell is unsafe.
export function npmCliPath(): string {
  const candidates = [process.env.npm_execpath, path.join(path.dirname(process.execPath), "node_modules/npm/bin/npm-cli.js"),
    path.resolve(path.dirname(process.execPath), "../lib/node_modules/npm/bin/npm-cli.js")];
  const found = candidates.find(candidate => candidate && fs.existsSync(candidate));
  if (!found) throw new Error("Cannot locate npm's JavaScript entry. Run this command via npm run build:pi.");
  return found;
}

export async function buildPiPackages(root: string): Promise<void> {
  assertLocalPiLinks(root);
  verifyModelSnapshot(root);
  const npm = npmCliPath();
  const runNpm = (args: string[], description: string) => new Promise<void>((resolve, reject) => {
    const child = spawn(process.execPath, [npm, ...args], {
      cwd: root, stdio: "inherit", windowsHide: true,
      env: { ...process.env, PI_OFFLINE: "1", PI_SKIP_VERSION_CHECK: "1", PI_TELEMETRY: "0" },
    });
    child.once("error", reject);
    child.once("exit", (code, signal) => code === 0 ? resolve() : reject(new Error(`${description}: ${signal ?? code}`)));
  });
  for (const p of PI_PACKAGES) {
    console.log(`Building ${p.name} from ${p.directory}`);
    await runNpm(["run", "clean", `--workspace=${p.name}`], `Pi clean failed for ${p.name}`);
    await runNpm(["run", p.buildScript, `--workspace=${p.name}`], `Pi build failed for ${p.name}`);
  }
  verifyModelSnapshot(root);
  await resolveLocalPiPackages(root);
  // npm ci skips bin targets before dist exists. Relink only owned packages
  // after compilation, with all install/prepare lifecycle scripts disabled.
  await runNpm(["rebuild", "--ignore-scripts", "--bin-links", "--no-save", ...PI_PACKAGES.map(p => p.name)], "Pi CLI linking failed");
  console.log("All eight Pi packages built and resolved from owned source.");
}

if (process.argv[1] && fs.existsSync(process.argv[1]) && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))) {
  await buildPiPackages(fileURLToPath(new URL("../", import.meta.url))).catch(error => { console.error(error); process.exitCode = 1; });
}
