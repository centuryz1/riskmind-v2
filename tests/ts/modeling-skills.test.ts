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

test("ordinary conversations discover modeling skills but open their resources only when needed", async () => {
	const definition = discoverCapabilities(path.dirname(pack)).find(c => c.id === "tabular-risk-modeling");
	assert.ok(definition, "The real modeling capability pack is missing");
	assert.equal(definition.skillPaths.length, 2);
	const ordinary = await fixture.createCase();
	await runAndSettle(fixture, ordinary, () => fixture.json(ordinary, "chat", { message: "写一个通用代码任务" }));
	const request = fixture.requests.find(r => r.caseId === ordinary)!.body;
	const prompt = JSON.stringify(request.messages.filter((m: any) => m.role === "system"));
	assert.match(prompt, /scorecard-modeling/);
	assert.match(prompt, /xgboost-modeling/);
	assert.doesNotMatch(prompt, /基线冻结后单独调用 deliver_scorecard_baseline/);
	const managed = await fixture.app.sessionHost.ensureSession(ordinary);
	assert.ok(managed.runtime.session.getActiveToolNames().includes("python_exec"));
	fixture.scripts.set(ordinary, { step: 0, script: (_body, step) => step === 0 ? { tools: [{ name: "python_exec", args: {
		code: `load_resource_script(${JSON.stringify(path.join(pack, "scripts/demo.py"))})`,
	} }] } : { text: "当前项目未启用建模资源。" } });
	const denied = await runAndSettle(fixture, ordinary, () => fixture.json(ordinary, "chat", { message: "尝试读取未启用的建模脚本" }));
	assert.ok(denied.conversation.messages.some((m: any) => m.toolResult?.text?.includes("RESOURCE_ACCESS_DENIED")));
});

test("an existing conversation opens modeling skills and keeps its Python variables", async () => {
	assert.ok(fs.existsSync(path.join(pack, "capability.json")), "The modeling pack must exist");
	const ordinary = await fixture.createCase();
	const id = await fixture.createCase((_body, step) => step === 0
		? { tools: [{ name: "python_exec", args: { code: "existing_value = 42" } }] }
		: { text: "已有分析" });
	const original = await runAndSettle(fixture, id, () => fixture.json(id, "chat", { message: "准备分析数据" }));
	fixture.scripts.set(id, { step: 0, script: (_body, step) => step === 0 ? { tools: [
		{ name: "dev_read", args: { path: path.join(pack, "skills/scorecard-modeling/SKILL.md") } },
		{ name: "dev_read", args: { path: path.join(pack, "skills/xgboost-modeling/SKILL.md") } },
	] } : step === 1 ? { tools: [{ name: "python_exec", args: {
		code: `assert existing_value == 42\ndemo = load_resource_script(${JSON.stringify(path.join(pack, "scripts/demo.py"))})\nsummary = demo['run'](CASE_ROOT / 'workspace/modeling-demo')\nprint({k: v['test']['metrics'] for k, v in summary['models'].items()})`, label: "训练并保存两个示例模型",
	} }] } : { text: "两个模型已训练、保存并完成合成数据测试。" } });
	const general = await fixture.app.sessionHost.ensureSession(ordinary), enabled = await fixture.app.sessionHost.ensureSession(id);
	assert.deepEqual(enabled.runtime.session.getActiveToolNames(), general.runtime.session.getActiveToolNames());
	assert.ok(!general.runtime.session.getActiveToolNames().includes("deliver_scorecard_baseline"));
	const detail = await runAndSettle(fixture, id, () => fixture.json(id, "chat", { message: "使用建模能力运行评分卡和 XGBoost 示例" }));
	assert.equal(detail.conversation.sessionId, original.conversation.sessionId);
	assert.ok(enabled.runtime.session.getActiveToolNames().includes("deliver_scorecard_baseline"));
	assert.ok(!general.runtime.session.getActiveToolNames().includes("deliver_scorecard_baseline"));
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

test("the delivery tool keeps the conversation running for a mixed call or a missing baseline", async () => {
	const id = "scorecard-not-ready";
	const created = await fetch(`${fixture.url}/api/v2/cases`, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ caseId: id, goal: "做一版贷前评分卡", capabilityIds: ["tabular-risk-modeling"] }),
	});
	assert.equal(created.status, 201, await created.text());
	const delivery = { name: "deliver_scorecard_baseline", args: {} };
	fixture.scripts.set(id, { step: 0, script: (_body, step) => {
		if (step === 0) return { tools: [delivery, { name: "dev_read", args: { path: "case.json" } }] };
		if (step === 1) return { tools: [delivery] };
		return { text: "基线还没有冻结。" };
	} });
	const done = await runAndSettle(fixture, id, () => fixture.json(id, "chat", { message: "交付评分卡" }));
	const errors = done.conversation.messages.filter((message: any) => message.toolResult?.toolName === delivery.name);
	assert.equal(errors.length, 2);
	assert.ok(errors.every((message: any) => message.toolResult.isError));
	assert.match(errors[0].text, /单独一次工具调用/);
	assert.match(errors[1].text, /评分卡尚未就绪/);
	assert.equal(done.conversation.messages.at(-1).text, "基线还没有冻结。");
});

test("scorecard resumes after service restart and ends the turn with a verified delivery", { timeout: 65_000 }, async () => {
    const id = "resume-scorecard";
    const source = path.join(fixture.root, "credit.csv");
    const rows = Array.from({ length: 80 }, (_, i) => {
        const date = new Date(Date.UTC(2022, 0, i + 1)).toISOString().slice(0, 10);
        return [`app-${i}`, date, (i * 17) % 100, i % 3 === 0 ? 1 : 0].join(",");
    });
    fs.writeFileSync(source, ["id,date,usage,flag", ...rows].join("\n"));
    const response = await fetch(`${fixture.url}/api/v2/cases`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ caseId: id, goal: "做一版贷前评分卡", datasetPath: source }),
    });
    assert.equal(response.status, 201, await response.text());
    const resource = JSON.stringify(path.join(pack, "scripts/scorecard_project.py"));
    const load = `proj = load_resource_script(${resource})`;
    const python = (...lines: string[]) => ({ name: "python_exec", args: { code: lines.join("\n") } });
    const question = { id: "label", question: "flag=1 的判定标准和表现期是什么？" };
    const label = "1为放款后180天内逾期满30天，否则为0";
    const skillPath = path.join(pack, "skills/scorecard-modeling/SKILL.md");
    fixture.scripts.set(id, { step: 0, script: (_body, step) => step === 0
        ? { tools: [{ name: "dev_read", args: { path: skillPath } }] }
        : { tools: [{ name: "ask_user", args: { questions: [question] } }] } });
    const asked = await runAndSettle(fixture, id, () => fixture.json(id, "chat", { message: "用这份宽表做第一版评分卡" }));
    const { sessionId, request } = asked.conversation.interaction;
    const skillText = asked.conversation.messages.find((m: any) => m.toolResult?.toolName === "dev_read").toolResult.text;
    assert.match(skillText, /scorecard_project\.py/);
    assert.ok(skillText.includes(`资源目录：${path.resolve(pack).split(path.sep).join("/")}`));
    const terms = {
        target: "flag", sample_unit: "申请", prediction_time: "申请日", label_definition: label,
        performance_window: "180天", split_rule: "前50笔训练，后30笔验证", id_column: "id", time_column: "date",
        sources: { label_definition: { session_id: sessionId, request_id: request.id, question_id: question.id, quote: label } },
    };
    const fit = python(
        load, "df = load_table('inputs/dataset.csv')",
        "df.iloc[:50].to_csv('workspace/train.csv', index=False)",
        "df.iloc[50:].to_csv('workspace/validation.csv', index=False)",
        `terms = ${JSON.stringify(terms)}`,
        "revision = proj['record_scope'](CASE_ROOT, terms)['revision']",
        "print(proj['baseline'](CASE_ROOT, revision, 'workspace/train.csv', 'workspace/validation.csv', ['usage']))",
    );
    fixture.scripts.set(id, { step: 0, script: (body, step) => {
        if (step > 0) return { error: { status: 400, message: "test interruption after fitting" } };
        return JSON.stringify(body.messages).includes(label) ? { tools: [fit] } : { text: "缺少真实回答" };
    } });
    const stopped = await runAndSettle(fixture, id, () =>
        fixture.json(id, `interactions/${request.id}/answer`, { sessionId, answers: { label } }));
    const fitReply = fixture.requests.filter(request => request.caseId === id).at(-1)!.body.messages.findLast((message: any) => message.role === "tool");
    assert.match(JSON.stringify(fitReply), /工作台已确认基线冻结/);
    const frozen = stopped.detail.artifacts.filter((f: any) => f.name === "freeze.json");
    assert.equal(frozen.length, 1, JSON.stringify(stopped.conversation.messages.filter((m: any) => m.toolResult?.isError)));
    assert.equal(stopped.conversation.interaction.status, "failed");
    const freezeFile = path.join(fixture.app.caseService.caseRoot(id), frozen[0].path);
    const before = fs.readFileSync(freezeFile, "utf8");
    const mtime = fs.statSync(freezeFile).mtimeMs;
    await fixture.restart();
    const requestCount = fixture.requests.filter((request) => request.caseId === id).length;
    fixture.scripts.set(id, { step: 0, script: (_body, step) =>
        step === 0 ? { tools: [{ name: "deliver_scorecard_baseline", args: {} }] } : { text: "额外模型请求" } });
    const eventStream = await fetch(`${fixture.url}/api/v2/cases/${id}/events`, { signal: AbortSignal.timeout(15_000) });
    assert.equal(eventStream.status, 200);
    const reader = eventStream.body!.getReader();
    const deliveryEvents = (async () => {
        const decoder = new TextDecoder();
        let frames = "";
        const seen: string[] = [];
        try {
            for (;;) {
                const chunk = await reader.read();
                assert.equal(chunk.done, false, "event stream closed before delivery ended");
                frames += decoder.decode(chunk.value, { stream: true });
                const parts = frames.split("\n\n");
                frames = parts.pop()!;
                for (const part of parts) {
                    const status = /^event: (chart_saved|tool_end)\ndata: (.+)$/m.exec(part);
                    if (!status) continue;
                    const payload = JSON.parse(status[2]);
                    if (status[1] === "chart_saved") seen.push(payload.filename);
                    else if (payload.toolName === "deliver_scorecard_baseline") return [...seen, "delivery-ended"];
                }
            }
        } finally { await reader.cancel().catch(() => {}); }
    })();
    const [done, chartsDuringDelivery] = await Promise.all([
        runAndSettle(fixture, id, () => fixture.json(id, "session/resume", { sessionId })),
        deliveryEvents,
    ]);
    assert.equal(done.conversation.sessionId, sessionId);
    assert.equal(done.conversation.interaction.status, "idle");
    assert.equal(done.conversation.messages.filter((m: any) => m.toolResult?.toolName === "ask_user").length, 1);
    const csv = done.detail.artifacts.find((a: any) => a.name === "development-predictions.csv");
    assert.ok(csv, JSON.stringify(done.conversation.messages.filter((m: any) => m.toolResult?.isError)));
    assert.equal(fixture.requests.filter((request) => request.caseId === id).length, requestCount + 1);
    const resumedRequest = fixture.requests.findLast((request) => request.caseId === id)!.body;
    assert.match(JSON.stringify(resumedRequest.messages.filter((message: any) => message.role === "system")), /正等待开发验证核验/);
    const reply = done.conversation.messages.at(-1);
    assert.equal(reply.role, "assistant");
    assert.ok(reply.text.includes(label));
    assert.match(reply.text, /30 笔.*AUC.*KS/);
    assert.match(reply.text, /分数越高，模型预测的坏样本概率越低/);
    assert.ok(reply.text.includes(csv.path) && reply.text.includes("development-verification.json"));
    assert.doesNotMatch(reply.text, /分档|额外模型请求/);
    const download = await fixture.json(id, `files?path=${encodeURIComponent(csv.path)}`);
    assert.equal(download.status, 200);
    assert.equal((await download.text()).trim().split(/\r?\n/).length, 31);
    assert.equal(fs.readFileSync(freezeFile, "utf8"), before);
    assert.equal(fs.statSync(freezeFile).mtimeMs, mtime);
    assert.equal(done.detail.charts.length, 3);
    assert.deepEqual(chartsDuringDelivery, [...done.detail.charts.map((chart: any) => chart.filename), "delivery-ended"]);
    const chartFile = await fetch(new URL(done.detail.charts[0].url, fixture.url));
    assert.equal(chartFile.headers.get("content-type"), "image/png");
});

test("xgboost delivery tool activates via capability skill and writes a verified xgboost experience card", { timeout: 35_000 }, async () => {
	const id = "xgboost-delivery-case";
	const source = path.join(fixture.root, "xgb-credit.csv");
	const rows = Array.from({ length: 80 }, (_, i) => {
		const date = new Date(Date.UTC(2023, 0, i + 1)).toISOString().slice(0, 10);
		return [`app-${i}`, date, (i * 19) % 100, i % 4 === 0 ? 1 : 0].join(",");
	});
	fs.writeFileSync(source, ["id,date,usage,flag", ...rows].join("\n"));
	const created = await fetch(`${fixture.url}/api/v2/cases`, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ caseId: id, goal: "训练首版 XGBoost 模型并交付", datasetPath: source }),
	});
	assert.equal(created.status, 201, await created.text());
	const managed = await fixture.app.sessionHost.ensureSession(id);
	assert.equal(managed.runtime.session.getActiveToolNames().includes("deliver_xgboost_baseline"), false);
	const skillPath = path.join(pack, "skills/xgboost-modeling/SKILL.md");
	const xgbProjectScript = JSON.stringify(path.join(pack, "scripts/xgboost_project.py"));
	const terms = {
		target: "flag", sample_unit: "申请", prediction_time: "申请日", label_definition: "1=逾期30天",
		performance_window: "180天", split_rule: "前50笔训练，后30笔验证", id_column: "id", time_column: "date",
		sources: { label: "项目约定" },
	};
	fixture.scripts.set(id, { step: 0, script: (body, step) => {
		if (step === 0) return { tools: [{ name: "dev_read", args: { path: skillPath } }] };
		if (step === 1) {
			const code = [
				`proj = load_resource_script(${xgbProjectScript})`,
				"df = load_table('inputs/dataset.csv')",
				"df.iloc[:50].to_csv('workspace/train.csv', index=False)",
				"df.iloc[50:].to_csv('workspace/validation.csv', index=False)",
				`rev = proj['record_scope'](CASE_ROOT, ${JSON.stringify(terms)})['revision']`,
				"import json", "print(json.dumps({'revision': rev}))",
			].join("\n");
			return { tools: [{ name: "python_exec", args: { code } }] };
		}
		if (step === 2) {
			const rev = body.messages.filter((m: any) => m.role === "tool")
				.flatMap((m: any) => String(m.content).match(/"revision":\s*"([a-f0-9]+)"/)?.[1] ?? []).at(-1);
			return { tools: [{ name: "deliver_xgboost_baseline", args: {
				fit: { revision: rev, trainPath: "workspace/train.csv", validationPath: "workspace/validation.csv", features: ["usage"] },
				note: "独立 OOT 尚未执行。",
			} }] };
		}
		return { text: "额外调用" };
	} });
	const result = await runAndSettle(fixture, id, () => fixture.json(id, "chat", { message: "交付首版 XGBoost 模型" }));
	assert.equal(managed.runtime.session.getActiveToolNames().includes("deliver_xgboost_baseline"), true);
	const reply = result.conversation.messages.at(-1).text;
	assert.match(reply, /XGBoost 模型已完成开发验证核验/);
	assert.match(reply, /独立 OOT 尚未执行/);
	assert.doesNotMatch(reply, /额外调用/);
	const [card] = result.detail.experienceCards ?? [];
	assert.ok(card);
	assert.match(card.name, /XGBoost/);
	assert.match(card.text, /XGBoost/);
});
