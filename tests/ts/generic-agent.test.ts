import assert from "node:assert/strict";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { after, before, test } from "node:test";
import { createInteractionFixture, runAndSettle, type InteractionFixture } from "./helpers/interaction-fixture.ts";

let fixture: InteractionFixture;
before(async () => { fixture = await createInteractionFixture(); });
after(async () => { await fixture?.close(); });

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
