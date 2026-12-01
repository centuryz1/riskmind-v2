import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, test } from "node:test";
import { loadAppConfig } from "../../server/config.ts";
import { SettingsService } from "../../server/settings-service.ts";
import { loadVKnowConfig } from "../../extensions/vknow/index.ts";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "generic-capabilities-"));
after(() => { assert.equal(path.dirname(root), os.tmpdir()); fs.rmSync(root, { recursive: true, force: true }); });
const moduleUrl = new URL("../../server/capabilities.ts", import.meta.url);
async function api(): Promise<any> { assert.equal(fs.existsSync(moduleUrl), true, "generic capability discovery must be available"); return import(moduleUrl.href); }
function pack(parent: string, id: string, skills = ["skills/demo/SKILL.md"]) {
	const directory = path.join(parent, id); fs.mkdirSync(directory, { recursive: true });
	for (const skill of skills) { fs.mkdirSync(path.dirname(path.join(directory, skill)), { recursive: true }); fs.writeFileSync(path.join(directory, skill), `---\nname: ${id}\ndescription: test capability\n---\nInstructions`); }
	fs.writeFileSync(path.join(directory, "capability.json"), JSON.stringify({ id, name: id, description: "test", skills }));
	return directory;
}
test("default config is independent of sibling engines and domain skills", () => {
	const prior = process.env.RISKMIND_MODELING_SRC; process.env.RISKMIND_MODELING_SRC = "Z:/missing-engine";
	try {
		const config: any = loadAppConfig();
		assert.equal(config.riskmindSrcDir, undefined);
		assert.equal(config.v1Root, undefined);
		assert.deepEqual(config.additionalSkillPaths, []);
		assert.match(config.workerScriptPath, /project_kernel\.py$/);
		assert.equal(config.pythonExe.includes("model_agent_v1"), false);
	} finally { if (prior === undefined) delete process.env.RISKMIND_MODELING_SRC; else process.env.RISKMIND_MODELING_SRC = prior; }
});
test("an explicitly configured vKnow credential can be used for both reading and writing", () => {
	const repo = path.join(root, "vknow-config");
	const directory = path.join(repo, "config");
	fs.mkdirSync(directory, { recursive: true });
	const local = path.join(directory, "vknow.local.json");
	const base = { baseUrl: "http://127.0.0.1:3000", readOnlyKey: "stub-read-write", expertDataset: "expert", experimentDataset: "test-history" };
	fs.writeFileSync(local, JSON.stringify(base));
	assert.equal(loadVKnowConfig(repo)?.writeKey, undefined);
	fs.writeFileSync(local, JSON.stringify({ ...base, writeKey: base.readOnlyKey }));
	assert.equal(loadVKnowConfig(repo)?.writeKey, base.readOnlyKey);
});
test("explicit Python executable takes precedence and missing explicit paths fail clearly", () => {
	const previous = process.env.RISKMIND_V2_PYTHON;
	try {
		process.env.RISKMIND_V2_PYTHON = path.join(root, "missing-python.exe");
		assert.throws(() => loadAppConfig(), /RISKMIND_V2_PYTHON/);
		process.env.RISKMIND_V2_PYTHON = process.platform === "win32" ? "C:/anaconda3/python.exe" : "/usr/bin/python3";
		assert.equal(path.resolve(loadAppConfig().pythonExe), path.resolve(process.env.RISKMIND_V2_PYTHON));
	} finally { if (previous === undefined) delete process.env.RISKMIND_V2_PYTHON; else process.env.RISKMIND_V2_PYTHON = previous; }
});
test("capability selection is explicit and composes skills with immutable resource roots", async () => {
	const g = await api(); const directory = path.join(root, "catalog");
	pack(directory, "first"); pack(directory, "second");
	const catalog = g.discoverCapabilities(directory);
	assert.equal(catalog.length, 2);
	assert.deepEqual(g.resolveCapabilities(catalog, []).resourceRoots, []);
	assert.equal(g.resolveCapabilities(catalog, ["first", "second"]).skillPaths.length, 2);
	assert.throws(() => g.resolveCapabilities(catalog, ["unknown"]), /CAPABILITY/);
	assert.throws(() => g.resolveCapabilities(catalog, ["first", "first"]), /CAPABILITY/);
});
test("duplicate skills and escaping manifests or links cannot broaden access", async () => {
	const g = await api();
	const duplicate = path.join(root, "duplicate"); pack(duplicate, "dupe", ["skills/demo/SKILL.md", "skills/demo/SKILL.md"]);
	assert.throws(() => g.discoverCapabilities(duplicate), /CAPABILITY/);
	const escaped = path.join(root, "escaped"); const p = pack(escaped, "escape");
	fs.writeFileSync(path.join(p, "capability.json"), JSON.stringify({ id: "escape", name: "escape", description: "test", skills: ["../../outside/SKILL.md"] }));
	assert.throws(() => g.discoverCapabilities(escaped), /CAPABILITY/);
	const linked = path.join(root, "linked"), outside = path.join(root, "outside"); fs.mkdirSync(outside); fs.mkdirSync(linked);
	fs.symlinkSync(p, path.join(linked, "linked-pack"), "junction");
	assert.throws(() => g.discoverCapabilities(linked), /CAPABILITY/);
});
test("preference changes preserve unapplied legacy fields and create no modeling YAML", () => {
	const directory = path.join(root, "settings"); fs.mkdirSync(directory);
	const legacy = { preferences: { userName: "旧用户" }, modeling: { minIv: 0.17, future: "keep" }, modelingPreset: "custom" };
	fs.writeFileSync(path.join(directory, "_settings.json"), JSON.stringify(legacy));
	const service = new SettingsService(directory);
	assert.equal("modeling" in service.getSettings(), false);
	service.updateSettings({ preferences: { userName: "新用户" } });
	const saved = JSON.parse(fs.readFileSync(path.join(directory, "_settings.json"), "utf8"));
	assert.deepEqual(saved.modeling, legacy.modeling);
	assert.equal(saved.modelingPreset, "custom");
	assert.equal(saved.preferences.userName, "新用户");
	assert.equal(fs.existsSync(path.join(directory, "_effective_modeling.yaml")), false);
});

test("capability extensions can be declared, loaded, and validated against escapes or duplicate tools", async () => {
	const g = await api();
	const extRoot = path.join(root, "ext-catalog");
	const p1 = pack(extRoot, "alpha");
	fs.writeFileSync(path.join(p1, "ext.ts"), "export function createCapabilityExtension(ctx: any) { return (pi: any) => { pi.registerTool({ name: 'alpha_tool', label: 'Alpha', description: 'Alpha', parameters: { type: 'object', properties: {} }, defaultActive: ctx.defaultActive, async execute() { return { content: [{ type: 'text', text: ctx.caseId }], details: {} }; } }); }; }\n");
	fs.writeFileSync(path.join(p1, "capability.json"), JSON.stringify({
		id: "alpha", name: "Alpha", description: "with ext", skills: ["skills/demo/SKILL.md"],
		extensions: [{ entry: "ext.ts", tools: ["alpha_tool"] }],
	}));
	const p2 = pack(extRoot, "beta");
	const catalog = g.discoverCapabilities(extRoot);
	assert.deepEqual(catalog.find((c: any) => c.id === "alpha")?.extensions[0]?.tools, ["alpha_tool"]);
	assert.deepEqual(catalog.find((c: any) => c.id === "beta")?.extensions, []);
	const loaded = await g.loadCapabilityExtensions(catalog, (cap: any) => ({
		caseRoot: root, caseId: "case-1", capabilityRoot: cap.root, resourceRoots: [], kernelManager: {} as any, defaultActive: false, onExperience: () => {},
	}));
	assert.equal(loaded.length, 1);
	assert.equal(loaded[0].name, "alpha");
	assert.equal(typeof loaded[0].factory, "function");

	const dupToolRoot = path.join(root, "dup-tool-catalog");
	const d1 = pack(dupToolRoot, "one");
	fs.writeFileSync(path.join(d1, "ext.ts"), "export function createCapabilityExtension() { return () => {}; }");
	fs.writeFileSync(path.join(d1, "capability.json"), JSON.stringify({ id: "one", name: "One", description: "1", skills: ["skills/demo/SKILL.md"], extensions: [{ entry: "ext.ts", tools: ["shared_tool"] }] }));
	const d2 = pack(dupToolRoot, "two");
	fs.writeFileSync(path.join(d2, "ext.ts"), "export function createCapabilityExtension() { return () => {}; }");
	fs.writeFileSync(path.join(d2, "capability.json"), JSON.stringify({ id: "two", name: "Two", description: "2", skills: ["skills/demo/SKILL.md"], extensions: [{ entry: "ext.ts", tools: ["shared_tool"] }] }));
	assert.throws(() => g.discoverCapabilities(dupToolRoot), /CAPABILITY_INVALID/);

	const escExtRoot = path.join(root, "esc-ext-catalog");
	const e1 = pack(escExtRoot, "escape-ext");
	fs.writeFileSync(path.join(e1, "capability.json"), JSON.stringify({ id: "escape-ext", name: "Esc", description: "esc", skills: ["skills/demo/SKILL.md"], extensions: [{ entry: "../outside.js", tools: ["esc_tool"] }] }));
	assert.throws(() => g.discoverCapabilities(escExtRoot), /CAPABILITY_INVALID/);
});
