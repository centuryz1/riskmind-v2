import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { promisify } from "node:util";
import { validateGeneratedModelData } from "../pi/packages/ai/scripts/model-data.ts";

export const PI_PACKAGES: readonly {
  directory: string; name: string; buildScript: "build" | "build:offline" | "build:unbundled";
}[] = [
  { directory: "pi/packages/telemetry", name: "@earendil-works/pi-telemetry", buildScript: "build" },
  { directory: "pi/packages/schema", name: "@earendil-works/pi-schema", buildScript: "build" },
  { directory: "pi/packages/tui", name: "@earendil-works/pi-tui", buildScript: "build" },
  { directory: "pi/packages/codemode", name: "@earendil-works/pi-codemode", buildScript: "build" },
  { directory: "pi/packages/mcp", name: "@earendil-works/pi-mcp", buildScript: "build" },
  { directory: "pi/packages/ai", name: "@earendil-works/pi-ai", buildScript: "build:offline" },
  { directory: "pi/packages/agent", name: "@earendil-works/pi-agent-core", buildScript: "build" },
  { directory: "pi/packages/coding-agent", name: "@earendil-works/pi-coding-agent", buildScript: "build:unbundled" },
];

const readJson = (filename: string) => JSON.parse(fs.readFileSync(filename, "utf8"));
const run = promisify(execFile);
const sha256 = (value: Buffer) => createHash("sha256").update(value).digest("hex");

function inside(parent: string, target: string): boolean {
  const relative = path.relative(parent, target);
  return relative !== "" && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

export function assertLocalPiLinks(root: string): void {
  root = fs.realpathSync(root);
  const manifest = readJson(path.join(root, "package.json"));
  const lock = readJson(path.join(root, "package-lock.json"));
  if (!Array.isArray(manifest.workspaces) || manifest.workspaces.length !== PI_PACKAGES.length ||
      PI_PACKAGES.some(p => !manifest.workspaces.includes(p.directory))) {
    throw new Error("Pi workspaces must explicitly list the eight owned packages");
  }
  for (const p of PI_PACKAGES) {
    const packageRoot = fs.realpathSync(path.join(root, p.directory));
    if (!inside(root, packageRoot)) throw new Error(`Pi workspace escapes local ownership: ${p.name}`);
    const localManifest = readJson(path.join(packageRoot, "package.json"));
    if (localManifest.name !== p.name || localManifest.version !== "1.6.0" || localManifest.private !== true) {
      throw new Error(`Pi workspace must be private ${p.name}@1.6.0`);
    }
    const entry = lock.packages?.[`node_modules/${p.name}`];
    if (entry?.link !== true || entry.resolved !== p.directory || lock.packages?.[p.directory]?.version !== "1.6.0") {
      throw new Error(`Pi lockfile does not link the local workspace: ${p.name}`);
    }
    const installed = fs.realpathSync(path.join(root, "node_modules", p.name));
    if (path.relative(packageRoot, installed) !== "") throw new Error(`Pi installed link escapes local workspace: ${p.name}`);
    for (const [name, version] of Object.entries(localManifest.dependencies ?? {})) {
      if (PI_PACKAGES.some(other => other.name === name) && version !== "1.6.0") {
        throw new Error(`Pi runtime dependency must use the local version: ${p.name} → ${name}`);
      }
    }
  }
  for (const [key, value] of Object.entries(lock.packages ?? {})) {
    const p = PI_PACKAGES.find(p => key.endsWith(`node_modules/${p.name}`));
    if (!p) continue;
    const entry = value as { link?: boolean; resolved?: string };
    if (entry.link !== true || entry.resolved !== p.directory) throw new Error(`Registry Pi copy in lockfile: ${key}`);
  }
}

export async function resolveLocalPiPackages(root: string, fromDirectories?: readonly string[]): Promise<{
  from: string; name: string; entryPath: string;
}[]> {
  root = fs.realpathSync(root);
  const directories = fromDirectories ?? [root,
    ...["pi-web-access", "pi-doc-reader", "@spences10/pi-telemetry"].map(name => path.join(root, "node_modules", name)),
    ...PI_PACKAGES.map(p => path.join(root, p.directory))];
  const entries: { from: string; name: string; entryPath: string }[] = [];
  // A fresh ESM process for each importer avoids the current process's resolver cache.
  const code = 'import {fileURLToPath} from "node:url"; console.log(JSON.stringify(JSON.parse(process.argv[1]).map(name => ({name, entryPath:fileURLToPath(import.meta.resolve(name))}))));';
  for (const directory of directories) {
    const from = fs.realpathSync(directory);
    const { stdout } = await run(process.execPath, ["--input-type=module", "-e", code, JSON.stringify(PI_PACKAGES.map(p => p.name))], {
      cwd: from, windowsHide: true, timeout: 15_000,
    });
    const resolved = JSON.parse(stdout) as { name: string; entryPath: string }[];
    for (const entry of resolved) {
      if (!fs.existsSync(entry.entryPath) || !fs.statSync(entry.entryPath).isFile()) {
        throw new Error(`Missing Pi compiled entry: ${entry.entryPath}. Run npm run build:pi.`);
      }
      const p = PI_PACKAGES.find(p => p.name === entry.name)!;
      const packageRoot = fs.realpathSync(path.join(root, p.directory));
      const entryPath = fs.realpathSync(entry.entryPath);
      if (!inside(packageRoot, entryPath)) throw new Error(`Pi module resolves outside local ownership from ${from}: ${entry.name} → ${entryPath}`);
      entries.push({ from, name: entry.name, entryPath });
    }
  }
  return entries;
}

export function verifyModelSnapshot(root: string): void {
  const packageRoot = path.join(root, "pi/packages/ai");
  const directory = path.join(packageRoot, "src/providers/data");
  const bytes = fs.readFileSync(path.join(directory, ".manifest.json"));
  if (sha256(bytes) !== "cc46553f3f008788e667600a873d3d83a4df8fe46c67b06c65b16fd828450e8b") {
    throw new Error("Pi model snapshot manifest differs from the pinned 1.6.0 snapshot");
  }
  const manifest = JSON.parse(bytes.toString("utf8")) as { schemaVersion: number; structureHash: string; files: Record<string, string> };
  if (manifest.schemaVersion !== 6 || Object.keys(manifest.files).length !== 43 ||
      manifest.structureHash !== "cf81c98674754d33b055b4849f575837848dbaf14f64709a3443a445b4a98a62") {
    throw new Error("Pi model snapshot schema, providers or structure differs from the pinned snapshot");
  }
  for (const [filename, digest] of Object.entries(manifest.files)) {
    if (path.basename(filename) !== filename) throw new Error(`Invalid model snapshot filename: ${filename}`);
    if (sha256(fs.readFileSync(path.join(directory, filename))) !== digest) throw new Error(`Pi model snapshot hash mismatch: ${filename}`);
  }
  validateGeneratedModelData(packageRoot);
  // Pin complete generated modules so JSON imports, flattening calls and all
  // three aggregator mappings are checked, including changes that typecheck.
  // Normalize checkout line endings without relaxing the JSON byte hashes.
  const sourceFiles = ["models.generated.ts", ...Object.keys(manifest.files).map(filename =>
    `providers/${filename.replace(/\.json$/, ".models.ts")}`)].sort();
  const sources = Object.fromEntries(sourceFiles.map(filename => [filename,
    fs.readFileSync(path.join(packageRoot, "src", filename), "utf8").replace(/\r\n/g, "\n")]));
  if (sha256(Buffer.from(JSON.stringify(sources))) !== "366131c88964cacf5c9483371d4cd3c8edaf793a95b77ff00c671976bdd5c1fd") {
    throw new Error("Pi generated model sources differ from the pinned snapshot (shard imports, catalog calls or aggregator mappings)");
  }
}
