import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { PI_PACKAGES, assertLocalPiLinks, resolveLocalPiPackages, verifyModelSnapshot } from "../../scripts/pi-runtime.ts";
import { buildPiPackages, npmCliPath } from "../../scripts/build-pi.ts";
import { classifyDevChange } from "../../scripts/dev-runtime.ts";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const dataRelative = "pi/packages/ai/src/providers/data";
const pluginNames = ["pi-web-access", "pi-doc-reader", "@spences10/pi-telemetry"];
const hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

function temporary(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "riskmind pi source test "));
  t.after(() => {
    assert.equal(path.dirname(fs.realpathSync(root)), fs.realpathSync(os.tmpdir()));
    assert.ok(path.basename(root).startsWith("riskmind pi source test "));
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
  });
  return root;
}

function linkedFixture(t: TestContext) {
  const parent = temporary(t);
  const root = path.join(parent, "our project");
  fs.mkdirSync(root);
  const workspaces = PI_PACKAGES.map(p => p.directory);
  const packages: Record<string, unknown> = { "": { name: "fixture", workspaces } };
  fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "fixture", private: true, type: "module", workspaces }));
  for (const p of PI_PACKAGES) {
    const directory = path.join(root, p.directory);
    fs.mkdirSync(path.join(directory, "dist"), { recursive: true });
    fs.writeFileSync(path.join(directory, "package.json"), JSON.stringify({ name: p.name, version: "1.6.0", private: true, type: "module", exports: { ".": { import: "./dist/index.js" } } }));
    fs.writeFileSync(path.join(directory, "dist/index.js"), "export const local = true;\n");
    const link = path.join(root, "node_modules", p.name);
    fs.mkdirSync(path.dirname(link), { recursive: true });
    fs.symlinkSync(directory, link, "junction");
    packages[p.directory] = { name: p.name, version: "1.6.0" };
    packages[`node_modules/${p.name}`] = { resolved: p.directory, link: true };
  }
  for (const name of pluginNames) fs.mkdirSync(path.join(root, "node_modules", name), { recursive: true });
  fs.writeFileSync(path.join(root, "package-lock.json"), JSON.stringify({ lockfileVersion: 3, packages }));
  return { parent, root };
}

function snapshotFixture(t: TestContext) {
  const root = temporary(t);
  const source = path.join(root, "pi/packages/ai/src");
  const providers = path.join(source, "providers");
  fs.mkdirSync(providers, { recursive: true });
  fs.cpSync(path.join(repoRoot, dataRelative), path.join(providers, "data"), { recursive: true });
  for (const filename of fs.readdirSync(path.join(repoRoot, "pi/packages/ai/src/providers"))) {
    if (filename.endsWith(".models.ts")) fs.copyFileSync(path.join(repoRoot, "pi/packages/ai/src/providers", filename), path.join(providers, filename));
  }
  fs.copyFileSync(path.join(repoRoot, "pi/packages/ai/src/models.generated.ts"), path.join(source, "models.generated.ts"));
  return { root, source };
}

function buildFixture(t: TestContext) {
  const { root } = linkedFixture(t);
  const snapshot = snapshotFixture(t);
  fs.cpSync(snapshot.source, path.join(root, "pi/packages/ai/src"), { recursive: true });
  fs.mkdirSync(path.join(root, "pi/scripts"));
  fs.copyFileSync(path.join(repoRoot, "pi/scripts/package-files.mjs"), path.join(root, "pi/scripts/package-files.mjs"));
  const compiler = path.join(repoRoot, "node_modules/typescript/bin/tsc");
  for (const p of PI_PACKAGES) {
    const directory = path.join(root, p.directory);
    fs.rmSync(path.join(directory, "dist"), { recursive: true });
    fs.mkdirSync(path.join(directory, "src"), { recursive: true });
    fs.writeFileSync(path.join(directory, "src/index.ts"), 'export { origin } from "./kept.js";\n');
    fs.writeFileSync(path.join(directory, "src/kept.ts"), 'export const origin = "owned-source";\n');
    fs.writeFileSync(path.join(directory, "src/obsolete.ts"), 'export const obsolete = true;\n');
    fs.writeFileSync(path.join(directory, "tsconfig.build.json"), JSON.stringify({
      compilerOptions: { target: "ES2024", module: "NodeNext", moduleResolution: "NodeNext", declaration: true, noEmitOnError: true, rootDir: "src", outDir: "dist", types: [] },
      include: ["src/index.ts", "src/kept.ts", "src/obsolete.ts", "src/cli.ts"],
    }));
    // Real TypeScript compilation and npm lifecycle; only the input program is minimal.
    fs.writeFileSync(path.join(directory, "compile.mjs"), `import {execFileSync} from "node:child_process"; execFileSync(process.execPath, [${JSON.stringify(compiler)}, "-p", "tsconfig.build.json"], {stdio:"inherit"});\n`);
    const filename = path.join(directory, "package.json");
    const manifest = JSON.parse(fs.readFileSync(filename, "utf8"));
    manifest.scripts = { clean: "node ../../scripts/package-files.mjs clean dist", [p.buildScript]: "node compile.mjs", postinstall: "node lifecycle.mjs" };
    fs.writeFileSync(path.join(directory, "lifecycle.mjs"), 'import fs from "node:fs"; fs.writeFileSync("lifecycle-ran", "unexpected"); process.exit(42);\n');
    const bin = p.directory.endsWith("/coding-agent") ? "pi" : p.directory.endsWith("/ai") ? "pi-ai" : undefined;
    if (bin) {
      manifest.bin = { [bin]: "dist/cli.js" };
      fs.writeFileSync(path.join(directory, "src/cli.ts"), `#!/usr/bin/env node\nconsole.log(${JSON.stringify(`owned-${bin}-cli`)});\n`);
    }
    fs.writeFileSync(filename, JSON.stringify(manifest));
  }
  return root;
}

test("runtime packages resolve locally from root, plugins and owned workspaces", { timeout: 25_000 }, async () => {
  assert.equal(PI_PACKAGES.length, 8);
  assertLocalPiLinks(repoRoot);
  const resolved = await resolveLocalPiPackages(repoRoot);
  assert.equal(resolved.length, 96);
  for (const p of PI_PACKAGES) {
    const manifest = JSON.parse(fs.readFileSync(path.join(repoRoot, p.directory, "package.json"), "utf8"));
    assert.equal(manifest.version, "1.6.0");
    assert.equal(manifest.private, true);
    const expectedRoot = fs.realpathSync(path.join(repoRoot, p.directory));
    for (const entry of resolved.filter(entry => entry.name === p.name)) {
      const relative = path.relative(expectedRoot, fs.realpathSync(entry.entryPath));
      assert.ok(relative && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
      assert.ok(fs.existsSync(entry.entryPath.replace(/\.js$/, ".d.ts")), `missing declarations for ${entry.name}`);
    }
  }
  for (const name of pluginNames) assert.ok(resolved.some(entry => entry.from === fs.realpathSync(path.join(repoRoot, "node_modules", name))));
  for (const p of PI_PACKAGES) assert.ok(resolved.some(entry => entry.from === fs.realpathSync(path.join(repoRoot, p.directory))));
  const rpc = execFileSync(process.execPath, ["--input-type=module", "-e", 'console.log(import.meta.resolve("@earendil-works/pi-coding-agent/rpc-entry"))'], { cwd: repoRoot, encoding: "utf8", windowsHide: true });
  assert.ok(fs.existsSync(fileURLToPath(rpc.trim())));
});

test("workspace paths support junctions and spaces without escaping", { timeout: 20_000 }, async t => {
  const fixture = linkedFixture(t);
  const alias = path.join(fixture.parent, "junction alias");
  fs.symlinkSync(fixture.root, alias, "junction");
  assertLocalPiLinks(alias);
  assert.equal((await resolveLocalPiPackages(alias, [alias])).length, 8);
  const p = PI_PACKAGES[0]!;
  const escaped = path.join(fixture.parent, "our project outside", p.directory);
  fs.mkdirSync(escaped, { recursive: true });
  fs.cpSync(path.join(fixture.root, p.directory), escaped, { recursive: true });
  const link = path.join(fixture.root, "node_modules", p.name);
  fs.unlinkSync(link);
  fs.symlinkSync(escaped, link, "junction");
  assert.throws(() => assertLocalPiLinks(alias), /local|workspace|escape|ownership/i);
});

test("plugin private registry copies are rejected", { timeout: 20_000 }, async t => {
  const { root } = linkedFixture(t);
  const plugin = path.join(root, "node_modules", "plugin");
  fs.mkdirSync(plugin, { recursive: true });
  const p = PI_PACKAGES[0]!;
  const registryCopy = path.join(plugin, "node_modules", p.name);
  fs.mkdirSync(path.dirname(registryCopy), { recursive: true });
  fs.cpSync(path.join(root, p.directory), registryCopy, { recursive: true });
  await assert.rejects(resolveLocalPiPackages(root, [root, plugin]), /local|workspace|ownership/i);
  const lockPath = path.join(root, "package-lock.json");
  const lock = JSON.parse(fs.readFileSync(lockPath, "utf8"));
  lock.packages[`node_modules/plugin/node_modules/${p.name}`] = { version: "1.6.0", resolved: "https://registry.npmjs.org/private-copy.tgz" };
  fs.writeFileSync(lockPath, JSON.stringify(lock));
  assert.throws(() => assertLocalPiLinks(root), /registry|local|workspace/i);
});

test("workspace private Pi copies cannot bypass default resolution checks", { timeout: 25_000 }, async t => {
  const { root } = linkedFixture(t);
  const sdk = path.join(root, "pi/packages/coding-agent");
  const agent = path.join(root, "pi/packages/agent");
  fs.writeFileSync(path.join(agent, "dist/index.js"), 'export const origin = "owned-source";\n');
  fs.writeFileSync(path.join(sdk, "dist/index.js"), 'export { origin } from "@earendil-works/pi-agent-core";\n');
  const copy = path.join(sdk, "node_modules/@earendil-works/pi-agent-core");
  fs.mkdirSync(path.dirname(copy), { recursive: true });
  fs.cpSync(agent, copy, { recursive: true });
  fs.writeFileSync(path.join(copy, "dist/index.js"), 'export const origin = "registry-copy";\n');
  const actual = execFileSync(process.execPath, ["--input-type=module", "-e",
    'console.log((await import(process.argv[1])).origin)', pathToFileURL(path.join(sdk, "dist/index.js")).href], { cwd: root, encoding: "utf8", windowsHide: true });
  assert.equal(actual.trim(), "registry-copy", "the real SDK import must reproduce the shadowed dependency");
  assertLocalPiLinks(root);
  await assert.rejects(resolveLocalPiPackages(root), /local|ownership|workspace/i);
});

test("missing compiled entries fail clearly", { timeout: 20_000 }, async t => {
  const { root } = linkedFixture(t);
  fs.unlinkSync(path.join(root, PI_PACKAGES[0]!.directory, "dist/index.js"));
  assertLocalPiLinks(root);
  await assert.rejects(resolveLocalPiPackages(root, [root]), /build|missing|entry/i);
});

test("build CLI validates workspaces when invoked through a junction", { timeout: 20_000 }, t => {
  const { parent, root } = linkedFixture(t);
  const scripts = path.join(root, "scripts");
  fs.mkdirSync(scripts);
  for (const file of ["build-pi.ts", "pi-runtime.ts"]) fs.copyFileSync(path.join(repoRoot, "scripts", file), path.join(scripts, file));
  const modelScripts = path.join(root, "pi/packages/ai/scripts");
  fs.mkdirSync(modelScripts);
  fs.copyFileSync(path.join(repoRoot, "pi/packages/ai/scripts/model-data.ts"), path.join(modelScripts, "model-data.ts"));
  fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ type: "module" }));
  const alias = path.join(parent, "build junction");
  fs.symlinkSync(root, alias, "junction");
  const result = spawnSync(process.execPath, [path.join(alias, "scripts/build-pi.ts")], { cwd: alias, encoding: "utf8", windowsHide: true, timeout: 15_000 });
  assert.notEqual(result.status, 0, "CLI silently skipped its build entry");
  assert.match(result.stderr, /workspaces must explicitly list/i);
});

test("warm builds reject deleted source entries and remove obsolete modules", { timeout: 90_000 }, async t => {
  const root = buildFixture(t);
  await buildPiPackages(root);
  const agent = path.join(root, "pi/packages/agent");
  assert.ok(fs.existsSync(path.join(agent, "dist/index.js")));
  assert.ok(fs.existsSync(path.join(agent, "dist/obsolete.js")));
  fs.unlinkSync(path.join(agent, "src/index.ts"));
  fs.unlinkSync(path.join(agent, "src/obsolete.ts"));
  await assert.rejects(buildPiPackages(root), /missing|compiled entry|build failed/i);
  assert.equal(fs.existsSync(path.join(agent, "dist/index.js")), false, "deleted source entry left an executable old export");
  assert.equal(fs.existsSync(path.join(agent, "dist/obsolete.js")), false, "deleted source module survived the rebuild");
});

test("cold builds create both local CLI commands without install scripts", { timeout: 60_000 }, async t => {
  const root = buildFixture(t);
  const inputs = ["package.json", "package-lock.json"];
  const inputBytes = inputs.map(filename => fs.readFileSync(path.join(root, filename)));
  const changedInputs: string[] = [];
  const watcher = fs.watch(root, { recursive: true }, (_event, filename) => {
    const relative = filename?.toString().replaceAll("\\", "/");
    if (relative && classifyDevChange(relative, { root, eventType: _event }) !== "ignore") changedInputs.push(relative);
  });
  t.after(() => watcher.close());
  assert.equal(fs.existsSync(path.join(root, "node_modules/.bin/pi")), false);
  await buildPiPackages(root);
  await delay(100);
  watcher.close();
  // Windows reports parent-directory metadata as build outputs are cleaned.
  // Observe real compilation/linking through the same classifier used by dev.
  assert.deepEqual(changedInputs, [], "CLI linking caused a development rebuild loop");
  for (const [index, filename] of inputs.entries()) assert.deepEqual(fs.readFileSync(path.join(root, filename)), inputBytes[index]);
  for (const bin of ["pi", "pi-ai"]) {
    assert.ok(fs.existsSync(path.join(root, "node_modules/.bin", bin)), `Missing local ${bin} command`);
    if (process.platform === "win32") {
      for (const suffix of [".cmd", ".ps1"]) assert.ok(fs.existsSync(path.join(root, "node_modules/.bin", bin + suffix)));
    }
    const actual = execFileSync(process.execPath, [npmCliPath(), "exec", "--offline", "--yes=false", "--", bin], { cwd: root, encoding: "utf8", windowsHide: true, timeout: 15_000 });
    assert.equal(actual.trim(), `owned-${bin}-cli`);
  }
  for (const p of PI_PACKAGES) assert.equal(fs.existsSync(path.join(root, p.directory, "lifecycle-ran")), false);
});

test("model snapshot rejects missing modified and stale data", t => {
  const root = temporary(t);
  const packageRoot = path.join(root, "pi/packages/ai");
  fs.mkdirSync(packageRoot, { recursive: true });
  fs.cpSync(path.join(repoRoot, "pi/packages/ai/src"), path.join(packageRoot, "src"), { recursive: true });
  const data = path.join(root, dataRelative);
  const manifestPath = path.join(data, ".manifest.json");
  const manifestBytes = fs.readFileSync(manifestPath);
  const manifest = JSON.parse(manifestBytes.toString());
  assert.equal(manifest.schemaVersion, 6);
  assert.equal(Object.keys(manifest.files).length, 43);
  assert.equal(hash(manifestBytes), "cc46553f3f008788e667600a873d3d83a4df8fe46c67b06c65b16fd828450e8b");
  verifyModelSnapshot(root);
  const target = path.join(data, "deepseek.json");
  const original = fs.readFileSync(target);
  fs.unlinkSync(target);
  assert.throws(() => verifyModelSnapshot(root), /missing|ENOENT|snapshot/i);
  fs.writeFileSync(target, Buffer.concat([original, Buffer.from("\n")]));
  assert.throws(() => verifyModelSnapshot(root), /hash|snapshot/i);
  fs.writeFileSync(target, original);
  fs.writeFileSync(manifestPath, JSON.stringify({ ...manifest, structureHash: "stale" }));
  assert.throws(() => verifyModelSnapshot(root), /manifest|snapshot/i);
  fs.writeFileSync(manifestPath, manifestBytes);
  const aggregator = path.join(packageRoot, "src/models.generated.ts");
  fs.appendFileSync(aggregator, '\nimport { STALE_CLASSIFIER_MODELS, STALE_IMAGE_MODELS, STALE_MODELS } from "./providers/stale.models.ts";\n');
  assert.throws(() => verifyModelSnapshot(root), /shards|catalog|match/i);
});

for (const mutation of [
  { name: "a shard importing another provider JSON", file: "providers/deepseek.models.ts", before: './data/deepseek.json', after: './data/groq.json' },
  { name: "a shard flattening another provider", file: "providers/deepseek.models.ts", before: 'flattenChatModelCatalog("deepseek", values)', after: 'flattenChatModelCatalog("groq", values)' },
  { name: "an aggregator importing another shard", file: "models.generated.ts", before: './providers/deepseek.models.ts', after: './providers/groq.models.ts' },
  { name: "a wrong chat catalog mapping", file: "models.generated.ts", before: '"deepseek": DEEPSEEK_MODELS,', after: '"deepseek": GROQ_MODELS,' },
  { name: "a wrong image catalog mapping", file: "models.generated.ts", before: '"deepseek": DEEPSEEK_IMAGE_MODELS,', after: '"deepseek": GROQ_IMAGE_MODELS,' },
  { name: "a wrong classifier catalog mapping", file: "models.generated.ts", before: '"deepseek": DEEPSEEK_CLASSIFIER_MODELS,', after: '"deepseek": GROQ_CLASSIFIER_MODELS,' },
]) {
  test(`model snapshot rejects ${mutation.name}`, t => {
    const { root, source } = snapshotFixture(t);
    verifyModelSnapshot(root);
    const filename = path.join(source, mutation.file);
    const original = fs.readFileSync(filename, "utf8");
    assert.ok(original.includes(mutation.before));
    fs.writeFileSync(filename, original.replace(mutation.before, mutation.after));
    assert.throws(() => verifyModelSnapshot(root), /snapshot|generated|shard|catalog|match/i);
  });
}

test("model snapshot survives an autocrlf checkout", { timeout: 20_000 }, t => {
  const { root, source } = snapshotFixture(t);
  const data = path.join(root, dataRelative);
  fs.copyFileSync(path.join(repoRoot, ".gitattributes"), path.join(root, ".gitattributes"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  git("init", "-q");
  git("config", "core.autocrlf", "true");
  git("add", ".gitattributes", "pi/packages/ai/src");
  const files = fs.readdirSync(data);
  fs.rmSync(source, { recursive: true });
  git("checkout-index", "--all", "--force");
  for (const filename of files) {
    assert.deepEqual(fs.readFileSync(path.join(data, filename)), fs.readFileSync(path.join(repoRoot, dataRelative, filename)), filename);
  }
  verifyModelSnapshot(root);
});
