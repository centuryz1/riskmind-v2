import assert from "node:assert/strict";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import * as zlib from "node:zlib";
import { after, before, test } from "node:test";
import { createInteractionFixture, runAndSettle, type InteractionFixture } from "./helpers/interaction-fixture.ts";

let fixture: InteractionFixture;
before(async () => { fixture = await createInteractionFixture(); });
after(async () => { await fixture?.close(); });

function projectBytes(root: string): Record<string, string> {
	const hashes: Record<string, string> = {};
	function visit(directory: string) {
		for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
			if (entry.isSymbolicLink()) continue;
			const full = path.join(directory, entry.name);
			if (entry.isDirectory()) visit(full);
			else if (entry.isFile()) hashes[path.relative(root, full)] = crypto.createHash("sha256").update(fs.readFileSync(full)).digest("hex");
		}
	}
	visit(root);
	return hashes;
}

function history(root: string, filename: string, id: string, text: string, day: number, answer?: string) {
	const records: any[] = [
		{ type: "session", version: 3, id, cwd: root },
		{ type: "message", id: id + "-user", parentId: null, timestamp: "2026-11-01T00:00:00Z", message: { role: "user", content: text } },
	];
	if (answer) records.push({ type: "custom_message", customType: "riskmind_user_answer", display: true, id: id + "-answer", parentId: id + "-user", timestamp: "2026-11-01T00:00:01Z", content: answer });
	const file = path.join(root, "scratch/sessions", filename);
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, records.map(record => JSON.stringify(record)).join("\n") + "\n");
	const timestamp = new Date(Date.UTC(2026, 10, day));
	fs.utimesSync(file, timestamp, timestamp);
	return file;
}

test("concurrent same-name HTTP projects keep separate goals, active inputs and provenance", async () => {
	const contents = ["x,y\n" + "1,0\n2,1\n".repeat(20_000), "x,y\n" + "3,1\n4,0\n".repeat(20_000)];
	const sources = contents.map((content, index) => {
		const file = path.join(fixture.root, "concurrent-" + index + ".csv.gz");
		fs.writeFileSync(file, zlib.gzipSync(Buffer.from(content)));
		return file;
	});
	const created = await Promise.all(sources.map(async (datasetPath, index) => {
		const response = await fetch(fixture.url + "/api/v2/cases", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ caseId: "concurrent-project", goal: "project " + index, datasetPath }) });
		assert.equal(response.status, 201, await response.clone().text());
		return response.json();
	}));
	assert.equal(new Set(created.map(item => item.caseId)).size, 2);
	for (const [index, item] of created.entries()) {
		const root = fixture.app.caseService.caseRoot(item.caseId);
		const detail = fixture.app.caseService.getCaseDetail(item.caseId);
		assert.equal(detail.snapshot.goal, "project " + index);
		assert.equal(fs.readFileSync(path.join(root, "inputs/dataset.csv"), "utf8"), contents[index]);
		assert.equal(detail.dataFiles.dataset!.sourceSha256, crypto.createHash("sha256").update(fs.readFileSync(sources[index])).digest("hex"));
		assert.equal(detail.dataFiles.dataset!.sha256, crypto.createHash("sha256").update(contents[index]).digest("hex"));
	}
});

test("every legacy history can be selected read-only with displayed user answers and no writes", async () => {
	const id = "legacy-history-selection", root = fixture.app.caseService.caseRoot(id);
	fs.mkdirSync(root, { recursive: true });
	fs.writeFileSync(path.join(root, "case.json"), JSON.stringify({ case_id: id, phase: "PLANNED" }));
	const older = history(root, "older.jsonl", "older", "较早的历史", 1, "用户选择的答案");
	history(root, "newer.jsonl", "newer", "最新的历史", 2);
	const original = projectBytes(root), requestCount = fixture.requests.length;
	const latest = await (await fixture.json(id)).json();
	assert.equal(latest.conversation.sessionFiles.find((file: any) => file.active)?.filename, "newer.jsonl");
	const response = await fetch(fixture.url + "/api/v2/cases/" + id + "?sessionPath=" + encodeURIComponent(older));
	assert.equal(response.status, 200, await response.clone().text());
	const view = (await response.json()).conversation;
	assert.equal(view.readOnly, true);
	assert.equal(view.sessionId, "older");
	assert.deepEqual(view.messages.map((message: any) => message.text), ["较早的历史", "用户选择的答案"]);
	assert.deepEqual(view.activeTools, []);
	assert.equal(view.interaction, null);
	assert.equal(view.sessionFiles.find((file: any) => file.active)?.filename, "older.jsonl");
	assert.equal(view.sessionFiles.every((file: any) => file.readOnly && !file.compatible), true);
	assert.equal((await fixture.json(id, "session/switch", { sessionPath: older })).status, 409);
	assert.deepEqual(projectBytes(root), original);
	assert.equal(fs.existsSync(path.join(root, "runtime")), false);
	assert.equal(fixture.requests.length, requestCount);
});

test("incompatible generic history is readable without creating or activating a runtime", async () => {
	const id = await fixture.createCase(), root = fixture.app.caseService.caseRoot(id);
	const file = history(root, "old.jsonl", "incompatible-history", "不兼容会话内容", 1, "历史真实回答");
	const original = projectBytes(root), requestCount = fixture.requests.length;
	const response = await fixture.json(id);
	assert.equal(response.status, 200);
	const view = (await response.json()).conversation;
	assert.equal(view.readOnly, true);
	assert.equal(view.sessionId, "incompatible-history");
	assert.deepEqual(view.messages.map((message: any) => message.text), ["不兼容会话内容", "历史真实回答"]);
	assert.equal(view.sessionFiles[0].compatible, false);
	assert.equal((await fixture.json(id, "session/switch", { sessionPath: file })).status, 409);
	assert.deepEqual(projectBytes(root), original);
	assert.equal(fixture.requests.length, requestCount);
});

test("history selection rejects cross-project paths and linked directories without side effects", async () => {
	const id = await fixture.createCase(), root = fixture.app.caseService.caseRoot(id);
	history(root, "own.jsonl", "own-history", "当前项目历史", 1);
	const otherId = await fixture.createCase(), other = fixture.app.caseService.caseRoot(otherId);
	const otherFile = history(other, "other.jsonl", "other-history", "其他项目的内容", 1);
	const link = path.join(root, "scratch/sessions/linked");
	fs.symlinkSync(path.join(other, "scratch/sessions"), link, "junction");
	const original = projectBytes(root), requestCount = fixture.requests.length;
	try {
		for (const candidate of [otherFile, "../../" + otherId + "/scratch/sessions/other.jsonl", path.join(link, "other.jsonl")]) {
			const response = await fetch(fixture.url + "/api/v2/cases/" + id + "?sessionPath=" + encodeURIComponent(candidate));
			assert.equal(response.status, 403, await response.clone().text());
		}
		assert.deepEqual(projectBytes(root), original);
		assert.equal(fixture.requests.length, requestCount);
	} finally { fs.unlinkSync(link); }
});

test("default Pi requests use general tools and execute project code without a modeling workflow", async () => {
	const id = await fixture.createCase((_body, step) => step === 0 ? { tools: [{ name: "dev_write", args: { path: "workspace/hello.py", content: "answer = 42" } }] } : step === 1 ? { tools: [{ name: "python_exec", args: { code: "(CASE_ROOT / 'workspace/result.txt').write_text(str(6 * 7))", label: "计算结果" } }] } : { text: "结果为 42。" });
	const managed = await fixture.app.sessionHost.ensureSession(id);
	const tools = managed.runtime.session.getActiveToolNames();
	for (const old of ["riskmind_cli", "request_confirmation", "set_project_modeling_params", "bash"]) assert.equal(tools.includes(old), false, old);
	await runAndSettle(fixture, id, () => fixture.json(id, "chat", { message: "计算并保存结果" }));
	assert.equal(fs.readFileSync(path.join(fixture.app.caseService.caseRoot(id), "workspace/result.txt"), "utf8"), "42");
	const request = fixture.requests.find(r => r.caseId === id)!.body;
	const context = JSON.stringify(request.messages.filter((m: any) => m.role === "system"));
	assert.doesNotMatch(context, /load_dev_df|riskmind_cli|request_confirmation|资深金融风控建模专家/);
});
test("explicit capability adds readable Skills and actual resource execution without changing tools", async () => {
	const pack = path.join(fixture.root, "capabilities/test-capability");
	fs.mkdirSync(path.join(pack, "skills/test"), { recursive: true }); fs.mkdirSync(path.join(pack, "scripts"));
	fs.writeFileSync(path.join(pack, "capability.json"), JSON.stringify({ id: "test-capability", name: "Test", description: "可选测试能力", skills: ["skills/test/SKILL.md"] }));
	fs.writeFileSync(path.join(pack, "skills/test/SKILL.md"), "---\nname: test-capability\ndescription: Execute a project helper when explicitly requested\n---\nUse the resource helper.");
	fs.writeFileSync(path.join(pack, "scripts/helper.py"), "def run(output):\n    from pathlib import Path\n    Path(output).write_text('resource-result')\n");
	(fixture.config as any).capabilityDir = path.dirname(pack);
	const response = await fetch(`${fixture.url}/api/v2/cases`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ caseId: "enabled-resource", capabilityIds: ["test-capability"] }) });
	assert.equal(response.status, 201, await response.clone().text());
	const id = (await response.json()).caseId;
	fixture.scripts.set(id, { step: 0, script: (_body, step) => step === 0 ? { tools: [{ name: "dev_read", args: { path: path.join(pack, "skills/test/SKILL.md") } }] } : step === 1 ? { tools: [{ name: "python_exec", args: { code: `helper = load_resource_script(${JSON.stringify(path.join(pack, "scripts/helper.py"))})\nhelper['run'](CASE_ROOT / 'workspace/resource.txt')` } }] } : { text: "已生成资源结果。" } });
	const ordinary = await fixture.createCase();
	const enabled = await fixture.app.sessionHost.ensureSession(id), plain = await fixture.app.sessionHost.ensureSession(ordinary);
	assert.deepEqual(enabled.runtime.session.getActiveToolNames(), plain.runtime.session.getActiveToolNames());
	await runAndSettle(fixture, id, () => fixture.json(id, "chat", { message: "使用测试能力" }));
	assert.equal(fs.readFileSync(path.join(fixture.app.caseService.caseRoot(id), "workspace/resource.txt"), "utf8"), "resource-result");
	assert.match(JSON.stringify(fixture.requests.find(r => r.caseId === id)!.body), /test-capability/);
});
test("legacy history is read without creating a session or mutating old state", async () => {
	const id = "legacy-pending", root = fixture.app.caseService.caseRoot(id);
	for (const directory of ["scratch/sessions", "decisions", "models"]) fs.mkdirSync(path.join(root, directory), { recursive: true });
	fs.writeFileSync(path.join(root, "case.json"), JSON.stringify({ case_id: id, phase: "PLANNED" }));
	fs.writeFileSync(path.join(root, "scratch/sessions/old.jsonl"), '{"type":"session","id":"old","version":3}\n{"type":"message","id":"m1","parentId":null,"timestamp":"2026-11-01T00:00:00Z","message":{"role":"user","content":"历史问题"}}\n');
	fs.writeFileSync(path.join(root, "decisions/oot-confirmation.json"), '{"approved":true}');
	const original = crypto.createHash("sha256").update(fs.readFileSync(path.join(root, "decisions/oot-confirmation.json"))).digest("hex");
	const response = await fixture.json(id); assert.equal(response.status, 200);
	const view = (await response.json()).conversation;
	assert.equal(view.readOnly, true); assert.deepEqual(view.activeTools, []);
	assert.equal(view.messages[0].text, "历史问题");
	assert.equal(fs.existsSync(path.join(root, "runtime")), false);
	assert.equal((await fixture.json(id, "chat", { message: "继续旧任务" })).status, 409);
	assert.equal(crypto.createHash("sha256").update(fs.readFileSync(path.join(root, "decisions/oot-confirmation.json"))).digest("hex"), original);
});
test("old execution routes are gone and artifacts downloads enforce real project boundaries", async () => {
	const id = await fixture.createCase();
	for (const route of ["confirm", "score"]) assert.equal((await fixture.json(id, route, { kind: "oot", approved: true })).status, 410);
	const root = fixture.app.caseService.caseRoot(id); fs.mkdirSync(path.join(root, "workspace/reports"), { recursive: true });
	fs.writeFileSync(path.join(root, "workspace/reports/result.md"), "# Project result");
	const artifacts = await (await fixture.json(id, "artifacts")).json();
	assert.ok(artifacts.items.some((a: any) => a.path === "workspace/reports/result.md"));
	const valid = await fixture.json(id, "files?path=workspace/reports/result.md"); assert.equal(valid.status, 200); assert.equal(await valid.text(), "# Project result");
	assert.equal((await fixture.json(id, "files?path=../../outside.txt")).status, 403);
	const link = path.join(root, "workspace/escaped");
	fs.symlinkSync(fixture.root, link, "junction");
	try { assert.equal((await fixture.json(id, "files?path=workspace/escaped/agent/models.json")).status, 403); }
	finally { fs.unlinkSync(link); }
});
