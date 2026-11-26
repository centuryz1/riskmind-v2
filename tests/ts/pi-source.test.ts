import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { PI_PACKAGES, assertLocalPiLinks, resolveLocalPiPackages, verifyModelSnapshot } from "../../scripts/pi-runtime.ts";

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
  fs.writeFileSync(path.join(root, "package-lock.json"), JSON.stringify({ lockfileVersion: 3, packages }));
  return { parent, root };
}

test("runtime packages resolve locally from root and plugins", { timeout: 25_000 }, async () => {
  assert.equal(PI_PACKAGES.length, 8);
  assertLocalPiLinks(repoRoot);
  const resolved = await resolveLocalPiPackages(repoRoot);
  assert.equal(resolved.length, 32);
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

test("model snapshot survives an autocrlf checkout", { timeout: 20_000 }, t => {
  const root = temporary(t);
  const data = path.join(root, dataRelative);
  fs.mkdirSync(data, { recursive: true });
  fs.cpSync(path.join(repoRoot, dataRelative), data, { recursive: true });
  fs.copyFileSync(path.join(repoRoot, ".gitattributes"), path.join(root, ".gitattributes"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8", windowsHide: true });
  git("init", "-q");
  git("config", "core.autocrlf", "true");
  git("add", ".gitattributes", dataRelative);
  const files = fs.readdirSync(data);
  for (const filename of files) fs.unlinkSync(path.join(data, filename));
  git("checkout-index", "--all", "--force");
  for (const filename of files) {
    assert.deepEqual(fs.readFileSync(path.join(data, filename)), fs.readFileSync(path.join(repoRoot, dataRelative, filename)), filename);
  }
});
