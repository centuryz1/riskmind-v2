import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { before, after, test } from "node:test";
import { discoverCapabilities } from "../../server/capabilities.ts";
import { createInteractionFixture, runAndSettle, type InteractionFixture } from "./helpers/interaction-fixture.ts";

const pack = fileURLToPath(new URL("../../capabilities/tabular-risk-modeling", import.meta.url));
let fixture: InteractionFixture;
before(async () => { fixture = await createInteractionFixture(); });
after(async () => { await fixture?.close(); });

test("the optional catalogue exposes two modeling Skills without enabling them by default", async () => {
	const definition = discoverCapabilities(path.dirname(pack)).find(c => c.id === "tabular-risk-modeling");
	assert.ok(definition, "The real modeling capability pack is missing");
	assert.equal(definition.skillPaths.length, 2);
	const ordinary = await fixture.createCase();
	await runAndSettle(fixture, ordinary, () => fixture.json(ordinary, "chat", { message: "写一个通用代码任务" }));
	const request = fixture.requests.find(r => r.caseId === ordinary)!.body;
	assert.doesNotMatch(JSON.stringify(request.messages.filter((m: any) => m.role === "system")), /scorecard-modeling|xgboost-modeling/);
	const managed = await fixture.app.sessionHost.ensureSession(ordinary);
	assert.ok(managed.runtime.session.getActiveToolNames().includes("python_exec"));
	fixture.scripts.set(ordinary, { step: 0, script: (_body, step) => step === 0 ? { tools: [{ name: "python_exec", args: {
		code: `load_resource_script(${JSON.stringify(path.join(pack, "scripts/demo.py"))})`,
	} }] } : { text: "当前项目未启用建模资源。" } });
	const denied = await runAndSettle(fixture, ordinary, () => fixture.json(ordinary, "chat", { message: "尝试读取未启用的建模脚本" }));
	assert.ok(denied.conversation.messages.some((m: any) => m.toolResult?.text?.includes("RESOURCE_ACCESS_DENIED")));
});

test("enabled Pi reads the Skills and runs the real two-model resource through unchanged generic tools", async () => {
	assert.ok(fs.existsSync(path.join(pack, "capability.json")), "The modeling pack must exist");
	const ordinary = await fixture.createCase();
	const response = await fetch(`${fixture.url}/api/v2/cases`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ caseId: "modeling-example", capabilityIds: ["tabular-risk-modeling"], goal: "合成数据建模示例" }) });
	assert.equal(response.status, 201, await response.clone().text());
	const id = (await response.json()).caseId;
	fixture.scripts.set(id, { step: 0, script: (_body, step) => step === 0 ? { tools: [
		{ name: "dev_read", args: { path: path.join(pack, "skills/scorecard-modeling/SKILL.md") } },
		{ name: "dev_read", args: { path: path.join(pack, "skills/xgboost-modeling/SKILL.md") } },
	] } : step === 1 ? { tools: [{ name: "python_exec", args: {
		code: `demo = load_resource_script(${JSON.stringify(path.join(pack, "scripts/demo.py"))})\nsummary = demo['run'](CASE_ROOT / 'workspace/modeling-demo')\nprint({k: v['test']['metrics'] for k, v in summary['models'].items()})`, label: "训练并保存两个示例模型",
	} }] } : { text: "两个模型已训练、保存并完成合成数据测试。" } });
	const general = await fixture.app.sessionHost.ensureSession(ordinary), enabled = await fixture.app.sessionHost.ensureSession(id);
	assert.deepEqual(enabled.runtime.session.getActiveToolNames(), general.runtime.session.getActiveToolNames());
	const detail = await runAndSettle(fixture, id, () => fixture.json(id, "chat", { message: "使用建模能力运行评分卡和 XGBoost 示例" }));
	const errors = detail.conversation.messages.filter((m: any) => m.role === "toolResult" && m.toolResult?.isError);
	assert.deepEqual(errors.map((m: any) => m.toolResult.text), []);
	const output = path.join(fixture.app.caseService.caseRoot(id), "workspace/modeling-demo");
	assert.ok(fs.existsSync(path.join(output, "summary.json")), "The actual Python resource must produce model artifacts");
	const summary = JSON.parse(fs.readFileSync(path.join(output, "summary.json"), "utf8"));
	for (const name of ["scorecard", "xgboost"]) {
		assert.ok(fs.existsSync(path.join(output, name, "model.json")));
		assert.ok(Number.isFinite(summary.models[name].test.metrics.auc));
		assert.equal(summary.models[name].model_sha256.length, 64);
	}
	const context = JSON.stringify(fixture.requests.find(r => r.caseId === id)!.body.messages.filter((m: any) => m.role === "system"));
	assert.match(context, /scorecard-modeling/); assert.match(context, /xgboost-modeling/);
	assert.doesNotMatch(context, /riskmind_cli|request_confirmation|load_dev_df/);
	const artifacts = detail.detail.artifacts;
	assert.ok(artifacts.some((f: any) => f.path === "workspace/modeling-demo/xgboost/model.json"));
	const report = await fixture.json(id, "files?path=workspace/modeling-demo/report.md");
	assert.equal(report.status, 200); assert.match(await report.text(), /合成数据/);
});
