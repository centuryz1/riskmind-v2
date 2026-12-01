import assert from "node:assert/strict";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import * as zlib from "node:zlib";
import { DatabaseSync } from "node:sqlite";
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
	const timestamp = new Date(Date.UTC(2026, 10, day));
	const records: any[] = [
		{ type: "session", version: 3, id, cwd: root, timestamp: timestamp.toISOString() },
		{ type: "message", id: id + "-user", parentId: null, timestamp: timestamp.toISOString(), message: { role: "user", content: text } },
	];
	if (answer) records.push({ type: "custom_message", customType: "riskmind_user_answer", display: true, id: id + "-answer", parentId: id + "-user", timestamp: new Date(timestamp.getTime() + 1000).toISOString(), content: answer });
	const file = path.join(root, "scratch/sessions", filename);
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, records.map(record => JSON.stringify(record)).join("\n") + "\n");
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


function remove(caseId: string, sessionPath?: string) {
	const endpoint = fixture.url + "/api/v2/cases/" + caseId;
	const { instanceId } = fixture.app.caseService.getCaseDetail(caseId).snapshot;
	return fetch(sessionPath ? endpoint + "/session?sessionPath=" + encodeURIComponent(sessionPath) : endpoint, {
		method: "DELETE",
		headers: { "If-Match": JSON.stringify(instanceId) },
	});
}

test("HTTP project deletion recycles its files and closes its active session", async () => {
	const id = await fixture.createCase(), root = fixture.app.caseService.caseRoot(id);
	const untouched = await fixture.createCase();
	await runAndSettle(fixture, id, () => fixture.json(id, "chat", { message: "Save this project conversation" }));
	fs.writeFileSync(path.join(root, "workspace", "shared.txt"), "project output");
	// Closing the runtime checkpoints SQLite. Compare logical telemetry and the exact contents of the other files.
	const stableFiles = (directory: string) => Object.fromEntries(Object.entries(projectBytes(directory)).filter(([file]) => !path.basename(file).startsWith("telemetry.db")));
	const before = stableFiles(root);
	const telemetry = await (await fixture.json(id, "telemetry")).json();
	const events = await fixture.json(id, "events");
	assert.equal(events.status, 200);
	const eventText = events.text();

	const response = await remove(id);
	assert.equal(response.status, 200, await response.clone().text());
	assert.match(await eventText, /event: project_deleted/);
	assert.equal(fs.existsSync(root), false);
	assert.equal((await fixture.json(id)).status, 404);
	assert.equal((await fixture.json(untouched)).status, 200);
	const trash = path.join(fixture.config.workbenchRoot, "_trash", "projects");
	const [entry] = fs.readdirSync(trash);
	const recycled = path.join(trash, entry, id);
	assert.deepEqual(stableFiles(recycled), before);
	const db = new DatabaseSync(path.join(recycled, "runtime", "telemetry.db"), { readOnly: true });
	try {
		assert.equal(db.prepare("SELECT COUNT(*) AS count FROM runs").get()?.count, telemetry.summary.totalRuns);
	} finally { db.close(); }
	const { cases } = await (await fetch(fixture.url + "/api/v2/cases")).json();
	assert.equal(cases.some((project: any) => project.caseId === id), false);
});


test("an old delete confirmation cannot recycle a replacement project with the same name", async () => {
	const id = await fixture.createCase();
	const stale = fixture.app.caseService.getCaseDetail(id).snapshot;
	assert.equal((await remove(id)).status, 200);
	const endpoint = fixture.url + "/api/v2/cases";
	const next = await fetch(endpoint, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ caseId: id, goal: "replacement project" }) });
	assert.equal(next.status, 201);
	assert.equal((await next.json()).caseId, id);
	const response = await fetch(endpoint + "/" + id, {
		method: "DELETE",
		headers: { "If-Match": JSON.stringify(stale.instanceId) },
	});
	assert.equal(response.status, 412);
	assert.equal(fixture.app.caseService.getCaseDetail(id).snapshot.goal, "replacement project");
});

test("HTTP conversation deletion recycles only the selected history and resumes the latest remaining session", async () => {
	const id = await fixture.createCase(), root = fixture.app.caseService.caseRoot(id);
	const first = (await runAndSettle(fixture, id, () => fixture.json(id, "chat", { message: "First conversation" }))).conversation;
	const firstPath = first.sessionFiles.find((file: any) => file.active).path;
	const turn = first.messages.find((message: any) => message.role === "user");
	assert.equal((await fixture.json(id, "fork", { entryId: turn.entryId })).status, 200);
	const second = (await runAndSettle(fixture, id, () => fixture.json(id, "chat", { message: "Second conversation" }))).conversation;
	const secondPath = second.sessionFiles.find((file: any) => file.active).path;
	const shared = path.join(root, "workspace", "shared.txt");
	fs.writeFileSync(shared, "project output");
	const original = fs.readFileSync(secondPath);
	const other = await fixture.createCase();
	assert.equal((await remove(other, secondPath)).status, 403);

	const response = await remove(id, secondPath);
	assert.equal(response.status, 200, await response.clone().text());
	assert.equal((await response.json()).wasActive, true);
	assert.equal(fs.existsSync(secondPath), false);
	assert.equal(fs.readFileSync(shared, "utf8"), "project output");
	const trash = path.join(fixture.config.workbenchRoot, "_trash", "conversations", id);
	const [entry] = fs.readdirSync(trash);
	assert.deepEqual(fs.readFileSync(path.join(trash, entry, path.basename(secondPath))), original);
	const latest = (await (await fixture.json(id)).json()).conversation;
	assert.equal(latest.sessionFiles.find((file: any) => file.active).path, firstPath);
	assert.ok(latest.messages.some((message: any) => message.text === "First conversation"));
	assert.equal((await remove(id, firstPath)).status, 200);
	const empty = (await (await fixture.json(id)).json()).conversation;
	assert.deepEqual(empty.messages, []);
	assert.deepEqual(empty.sessionFiles, []);
	assert.equal(empty.readOnly, false);
	assert.equal(fs.existsSync(shared), true);
});


test("a failed conversation recycle keeps the selected conversation active", async () => {
	const id = await fixture.createCase();
	const first = (await runAndSettle(fixture, id, () => fixture.json(id, "chat", { message: "Earlier conversation" }))).conversation;
	const firstPath = first.sessionFiles.find((file: any) => file.active).path;
	const turn = first.messages.find((message: any) => message.role === "user");
	assert.equal((await fixture.json(id, "fork", { entryId: turn.entryId })).status, 200);
	const second = (await runAndSettle(fixture, id, () => fixture.json(id, "chat", { message: "Later conversation" }))).conversation;
	const secondPath = second.sessionFiles.find((file: any) => file.active).path;
	assert.equal((await fixture.json(id, "session/switch", { sessionPath: firstPath })).status, 200);
	const older = new Date("2026-01-01"), newer = new Date("2026-01-02");
	fs.utimesSync(firstPath, older, older);
	fs.utimesSync(secondPath, newer, newer);
	const blocked = path.join(fixture.config.workbenchRoot, "_trash", "conversations", id);
	fs.mkdirSync(path.dirname(blocked), { recursive: true });
	fs.writeFileSync(blocked, "This file blocks creation of the recycle directory.");

	assert.equal((await remove(id, firstPath)).status, 500);
	const current = (await (await fixture.json(id)).json()).conversation;
	assert.equal(current.sessionId, first.sessionId);
	assert.deepEqual(current.sessionFiles.map((file: any) => file.path).sort(), [firstPath, secondPath].sort());
});

test("deleting the last editable conversation opens a blank session with read-only history still available", async () => {
	const id = await fixture.createCase(), root = fixture.app.caseService.caseRoot(id);
	const current = (await runAndSettle(fixture, id, () => fixture.json(id, "chat", { message: "Only editable conversation" }))).conversation;
	const active = current.sessionFiles.find((file: any) => file.active).path;
	history(root, "readonly.jsonl", "readonly-history", "旧版只读历史", 1);
	assert.equal((await remove(id, active)).status, 200);
	const empty = (await (await fixture.json(id)).json()).conversation;
	assert.equal(empty.readOnly, false);
	assert.deepEqual(empty.messages, []);
	assert.deepEqual(empty.sessionFiles.map((file: any) => [file.filename, file.readOnly]), [["readonly.jsonl", true]]);
	await runAndSettle(fixture, id, () => fixture.json(id, "chat", { message: "New editable conversation" }));
});

test("HTTP deletion blocks a running project and conversation until execution is stopped", async () => {
	let entered!: () => void, release!: () => void;
	const started = new Promise<void>(resolve => { entered = resolve; });
	const hold = new Promise<void>(resolve => { release = resolve; });
	const id = await fixture.createCase(async () => { entered(); await hold; return { text: "done" }; });
	try {
		const response = await fixture.json(id, "chat", { message: "Test a running conversation" });
		assert.equal(response.status, 200, await response.clone().text());
		await started;
		const { conversation } = await (await fixture.json(id)).json();
		const active = conversation.sessionFiles.find((file: any) => file.active).path;
		assert.equal((await remove(id)).status, 409);
		assert.equal((await remove(id, active)).status, 409);
		assert.equal(fs.existsSync(active), true);
		assert.equal((await fixture.json(id, "session/cancel", { sessionId: conversation.sessionId })).status, 200);
		assert.equal((await remove(id, active)).status, 200);
	} finally { release(); }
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
	assert.equal((await remove(id, older)).status, 409);
	assert.equal((await remove(id)).status, 409);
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
	assert.equal((await remove(id, file)).status, 409);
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
