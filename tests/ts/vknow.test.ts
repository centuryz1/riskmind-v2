import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { test, type TestContext } from "node:test";
import { saveExperienceDraft } from "../../extensions/vknow/experience-cards.ts";
import { loadVKnowConfig } from "../../extensions/vknow/index.ts";
import { createInteractionFixture, runAndSettle } from "./helpers/interaction-fixture.ts";

const hit = (datasetId: string, id: string, sourceName: string, q: string) => ({
	datasetId, id, sourceName, q, collectionId: `collection-${id}`, updateTime: "2026-11-01T00:00:00Z",
});

async function setup(t: TestContext, dropPublicationResponse = false) {
	const requests: Array<{ url?: string; authorization?: string; body: Record<string, unknown> }> = [];
	const service = http.createServer(async (request, response) => {
		const chunks: Buffer[] = [];
		for await (const chunk of request) chunks.push(Buffer.from(chunk));
		const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
		requests.push({ url: request.url, authorization: request.headers.authorization, body });
		if (request.url === "/api/core/dataset/collection/create/text") {
			if (dropPublicationResponse) {
				response.destroy();
				return;
			}
			response.writeHead(200, { "Content-Type": "application/json" });
			response.end(JSON.stringify({ code: 200, data: { collectionId: "stub-published-collection" } }));
			return;
		}
		if (String(body.text).includes("PSI")) return;
		const hits = body.datasetId === "historical" ? [
			hit("unrelated", "wrong-dataset", "其他库", "不应该返回的内容"),
			hit("historical", "published", "评分卡建模经验卡.md", "开发期交叉验证采用时间切分。"),
		] : String(body.text).includes("WOE") ? [] : [
			hit("unrelated", "wrong-dataset", "其他库", "不应该返回的内容"),
			hit("experts", "oot-source", "评分卡验证方法.md", "OOT 应在训练期之后，保持时间边界独立。"),
		];
		response.writeHead(200, { "Content-Type": "application/json" });
		response.end(JSON.stringify({ code: 200, data: { list: hits } }));
	});
	await new Promise<void>(resolve => service.listen(0, "127.0.0.1", resolve));
	t.after(async () => {
		service.closeAllConnections();
		await new Promise<void>(resolve => service.close(() => resolve()));
	});
	const address = service.address();
	assert.ok(address && typeof address === "object");
	const fixture = await createInteractionFixture({ vknow: {
		baseUrl: `http://127.0.0.1:${address.port}`, readOnlyKey: "test-credential", expertDataset: "experts",
		experimentDataset: "historical", writeKey: "test-write-credential", timeoutMs: 350,
	} });
	t.after(() => fixture.close());
	return { fixture, requests };
}

function startLookup(scope: string, topic: string, terms: string[]) {
	return { tools: [{ name: "search_vknow", args: { scope, topic, terms } }] };
}

function lookupResult(result: any) {
	return result.conversation.messages.find((entry: any) => entry.toolResult?.toolName === "search_vknow")?.toolResult;
}

test("an unpinned project can consult vKnow and preserve the cited expert snippet", async t => {
	const { fixture, requests } = await setup(t);
	const caseId = await fixture.createCase((body, step) => {
		if (step === 0) {
			return body.tools.some((tool: any) => tool.function.name === "search_vknow")
				? startLookup("expert", "validation", ["OOT", "时间切分", "时间外推", "样本", "样本准出"]) : { text: "没有知识库工具。" };
		}
		const toolText = body.messages.findLast((message: any) => message.role === "tool")?.content;
		const link = JSON.stringify(toolText).match(/#vknow-[a-f0-9]{20}-1/)?.[0];
		return { text: `按时间留出 OOT。[评分卡验证方法](${link})` };
	});
	const result = await runAndSettle(fixture, caseId, () => fixture.json(caseId, "chat", {
		message: "企业A，内部行号SENSITIVE-ROW，评分卡的OOT怎么按时间切分？",
	}));
	assert.equal(requests.length, 1);
	assert.equal(requests[0].url, "/api/core/dataset/searchTest");
	assert.equal(requests[0].authorization, "Bearer test-credential");
	assert.equal(requests[0].body.datasetId, "experts");
	assert.match(String(requests[0].body.text), /OOT 时间切分 时间外推/);
	assert.doesNotMatch(JSON.stringify(requests[0].body), /SENSITIVE-ROW|企业A/);
	const lookup = lookupResult(result);
	assert.equal(lookup.details.vknowStatus, "found");
	assert.equal(lookup.details.vknowSources.length, 1);
	assert.equal(lookup.details.vknowSources[0].title, "评分卡验证方法.md");
	assert.equal(lookup.details.vknowSources[0].chunkId, "oot-source");
	assert.match(result.conversation.messages.at(-1).text, /#vknow-/);
	assert.doesNotMatch(JSON.stringify(result), /test-credential/);
});

test("no matches and timeouts leave the chat able to finish with distinct statuses", async t => {
	const { fixture, requests } = await setup(t);
	for (const [term, status] of [["WOE", "no_match"], ["PSI", "timeout"]]) {
		const id = await fixture.createCase((_body, step) => step === 0
			? startLookup("expert", "validation", [term]) : { text: "我可以基于当前信息继续。" });
		const result = await runAndSettle(fixture, id, () => fixture.json(id, "chat", { message: `查看 ${term}` }));
		assert.equal(lookupResult(result)?.details.vknowStatus, status);
		assert.equal(result.conversation.messages.at(-1).text, "我可以基于当前信息继续。");
	}
	assert.equal(requests.length, 2);
});

test("a standalone v2 project can cite a published historical card as reference", async t => {
	const { fixture, requests } = await setup(t);
	const caseId = await fixture.createCase((_body, step) => step === 0
		? startLookup("experiments", "training", ["评分卡"]) : { text: "检索结束。" });
	const result = await runAndSettle(fixture, caseId, () => fixture.json(caseId, "chat", { message: "找相关的历史评分卡案例" }));
	assert.equal(requests.length, 1);
	assert.equal(requests[0].body.datasetId, "historical");
	assert.equal(JSON.stringify(requests[0].body).includes(caseId), false);
	const lookup = lookupResult(result);
	assert.equal(lookup.details.vknowStatus, "found");
	assert.equal(lookup.details.vknowSources.length, 1);
	assert.equal(lookup.details.vknowSources[0].usage, "historical_reference");
	assert.match(lookup.details.vknowSources[0].excerpt, /开发期交叉验证采用时间切分/);
	assert.match(lookup.text, /作为历史参考/);
	assert.doesNotMatch(JSON.stringify(lookup), /不应该返回的内容/);
});

test("verified scorecard delivery preserves citations and publishes its reviewed experience card only once", { timeout: 35_000 }, async t => {
	const { fixture, requests } = await setup(t);
	const caseId = "scorecard-with-knowledge";
	const pack = path.resolve(fixture.config.capabilityDir, "tabular-risk-modeling");
	const datasetPath = path.join(fixture.root, "credit.csv");
	const dictionaryPath = path.join(fixture.root, "credit-dictionary.csv");
	const rows = Array.from({ length: 60 }, (_, i) => {
		const date = new Date(Date.UTC(2024, 0, i + 1)).toISOString().slice(0, 10);
		return [`app-${i}`, date, i % 13, i % 3 === 0 ? 1 : 0].join(",");
	});
	fs.writeFileSync(datasetPath, ["id,date,usage,flag", ...rows].join("\n"));
	fs.writeFileSync(dictionaryPath, "field,definition\nflag,放款后 180 日事件。统计截至 2025-07-31，标签表现期完整。\n");
	const created = await fetch(`${fixture.url}/api/v2/cases`, {
		method: "POST", headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ caseId, datasetPath, dictionaryPath, goal: "做首版评分卡并说明 OOT" }),
	});
	assert.equal(created.status, 201, await created.text());
	const bogus = "vknow-00000000000000000000-1";
	const note = "独立 OOT 待模型冻结后用后续标签成熟期复核。";
	const unsupported = "最晚申请日对应表现期末约 2024-12-22，标签已成熟。";
	let citation: string | undefined;
	fixture.scripts.set(caseId, { step: 0, script: (body, step) => {
		if (step === 0) return { tools: [{ name: "dev_read", args: { path: path.join(pack, "skills/scorecard-modeling/SKILL.md") } }] };
		if (step === 1) return startLookup("expert", "validation", ["OOT", "时间切分"]);
		if (step === 2) {
			citation = JSON.stringify(body.messages.findLast((m: any) => m.role === "tool")?.content).match(/#(vknow-[a-f0-9]{20}-1)/)?.[1];
			const terms = { target: "flag", sample_unit: "申请", prediction_time: "申请日", label_definition: "1为事件", performance_window: "180日",
				split_rule: "开发验证/OOT 口径草稿", id_column: "id", time_column: "date", sources: { label: "合成测试字典" } };
			const code = [
				`proj = load_resource_script(${JSON.stringify(path.join(pack, "scripts/scorecard_project.py"))})`,
				"df = load_table('inputs/dataset.csv')", "df.iloc[:40].to_csv('workspace/train.csv', index=False)",
				"df.iloc[40:].to_csv('workspace/validation.csv', index=False)",
				`revision = proj['record_scope'](CASE_ROOT, ${JSON.stringify(terms)})['revision']`,
				"import json", "print(json.dumps({'revision': revision}))",
			].join("\n");
			return { tools: [{ name: "python_exec", args: { code } }] };
		}
		if (step === 3 || step === 4) {
			const revision = body.messages.filter((m: any) => m.role === "tool").flatMap((m: any) =>
				String(m.content).match(/"revision":\s*"([a-f0-9]+)"/)?.[1] ?? []).at(-1);
			const fit = { revision, trainPath: "workspace/train.csv", validationPath: "workspace/validation.csv", features: ["usage"] };
			return { tools: [{ name: "deliver_scorecard_baseline", args: { fit, note: note + unsupported, citationIds: [step === 3 ? bogus : citation] } }] };
		}
		return { text: "交付后出现额外请求" };
	} });
	const result = await runAndSettle(fixture, caseId, () => fixture.json(caseId, "chat", { message: "交付首版评分卡，解释 OOT 并附出处" }));
	assert.ok(citation);
	const delivery = result.conversation.messages.filter((m: any) => m.toolResult?.toolName === "deliver_scorecard_baseline");
	assert.equal(delivery.length, 2);
	assert.equal(delivery[0].toolResult.isError, true);
	assert.match(delivery[0].text, /引用.*未检索/);
	assert.equal(delivery[1].toolResult.isError, false);
	const reply = result.conversation.messages.at(-1).text;
	assert.match(reply, /开发验证样本.*2024-02-10.*2024-02-29/);
	assert.match(reply, /标签字典.*2025-07-31.*标签表现期完整/);
	assert.doesNotMatch(reply, /开发验证\/OOT|额外请求|2024-12-22/);
	assert.ok(reply.includes(note) && reply.includes(`#${citation}`) && !reply.includes(bogus));
	const [draft] = result.detail.experienceCards ?? [];
	assert.ok(draft, "verified delivery must create a reviewable draft");
	assert.equal(draft.status, "pending");
	assert.equal(draft.datasetId, "historical");
	assert.match(draft.text, /开发验证.*20 笔/);
	assert.doesNotMatch(draft.text, /ID\s*app-0|app-0,|独立 OOT 待|vknow-[a-f0-9]{20}/);
	const writes = () => requests.filter(r => r.url === "/api/core/dataset/collection/create/text");
	assert.equal(writes().length, 0);
	const publish = (body: Record<string, unknown>, origin = fixture.url) => fetch(`${fixture.url}/api/v2/cases/${caseId}/experience-cards/${draft.id}/publish`, {
		method: "POST", headers: { "Content-Type": "application/json", Origin: origin }, body: JSON.stringify(body),
	});
	const request = { approved: true, contentSha256: draft.contentSha256, datasetId: draft.datasetId };
	assert.equal((await publish(request, "http://other.invalid")).status, 403);
	assert.equal((await publish({ ...request, approved: false })).status, 400);
	assert.equal((await publish({ ...request, contentSha256: "stale" })).status, 409);
	assert.equal(writes().length, 0);
	const attempts = await Promise.all([publish(request), publish(request)]);
	assert.ok(attempts.some(r => r.status === 200));
	assert.ok(attempts.every(r => r.status === 200 || r.status === 409));
	assert.equal(writes().length, 1);
	assert.equal(writes()[0].authorization, "Bearer test-write-credential");
	assert.equal(writes()[0].body.text, draft.text);
	assert.equal(writes()[0].body.datasetId, draft.datasetId);
	await fixture.restart();
	const again = await publish(request);
	assert.equal(again.status, 200);
	assert.equal((await again.json()).collectionId, "stub-published-collection");
	assert.equal(writes().length, 1);
});

test("an unacknowledged publication remains visible for reconciliation after restart", async t => {
	const { fixture, requests } = await setup(t, true);
	const id = await fixture.createCase();
	saveExperienceDraft(fixture.app.caseService.caseRoot(id), id, {
		modelSha256: "a".repeat(64), featureCount: 2, train: { rows: 40, window: "" },
		validation: { rows: 20, window: "", auc: 0.72, ks: 0.39 },
	});
	const draft = (await (await fixture.json(id)).json()).detail.experienceCards[0];
	const approve = () => fetch(`${fixture.url}/api/v2/cases/${id}/experience-cards/${draft.id}/publish`, {
		method: "POST", headers: { "Content-Type": "application/json", Origin: fixture.url },
		body: JSON.stringify({ approved: true, contentSha256: draft.contentSha256, datasetId: draft.datasetId }),
	});
	assert.equal((await approve()).status, 502);
	await fixture.restart();
	const record = (await (await fixture.json(id)).json()).detail.experienceCards[0];
	assert.equal(record.status, "unknown");
	assert.equal(record.canPublish, false);
	assert.equal((await approve()).status, 409);
	assert.equal(requests.filter(r => r.url === "/api/core/dataset/collection/create/text").length, 1);
});

test("vKnow config supports extraTerms and pending experience cards can be edited with redaction before publishing", async t => {
	const cfgDir = path.join(os.tmpdir(), `vknow-extra-${Date.now()}`);
	fs.mkdirSync(path.join(cfgDir, "config"), { recursive: true });
	t.after(() => fs.rmSync(cfgDir, { recursive: true, force: true }));
	fs.writeFileSync(path.join(cfgDir, "config/vknow.local.json"), JSON.stringify({
		baseUrl: "http://127.0.0.1:3000", readOnlyKey: "rk", expertDataset: "exp", extraTerms: ["Vintage", ""], extraTopics: { monitoring: "贷后监控" },
	}));
	const loaded = loadVKnowConfig(cfgDir);
	assert.deepEqual(loaded?.extraTerms, ["Vintage"]);
	assert.deepEqual(loaded?.extraTopics, { monitoring: "贷后监控" });

	const { fixture } = await setup(t);
	const id = await fixture.createCase();
	saveExperienceDraft(fixture.app.caseService.caseRoot(id), id, {
		modelSha256: "b".repeat(64), modelType: "xgboost", featureCount: 2, features: ["usage", "income"],
		topFeatures: [{ name: "usage", importance: 12.5 }],
		train: { rows: 40, window: "" }, validation: { rows: 20, window: "", auc: 0.78, ks: 0.41 },
		oot: { rows: 15, window: "2025-01 至 2025-02", auc: 0.75, ks: 0.36, psi: 0.04 },
	});
	const initial = (await (await fixture.json(id)).json()).detail.experienceCards[0];
	assert.match(initial.name, /XGBoost/);
	assert.match(initial.text, /独立 OOT 验证.*PSI 0\.0400/);

	const edit = (text: string, origin = fixture.url) => fetch(`${fixture.url}/api/v2/cases/${id}/experience-cards/${initial.id}`, {
		method: "PUT", headers: { "Content-Type": "application/json", Origin: origin }, body: JSON.stringify({ text }),
	});
	assert.equal((await edit("跨源修改", "http://other.invalid")).status, 403);
	const editedRes = await edit("人工审核补充：联系 13800138000，已核对 OOT。");
	assert.equal(editedRes.status, 200);
	const edited = await editedRes.json();
	assert.notEqual(edited.contentSha256, initial.contentSha256);
	assert.match(edited.text, /PHONE_REDACTED/);
	assert.doesNotMatch(edited.text, /13800138000/);

	const pub = await fetch(`${fixture.url}/api/v2/cases/${id}/experience-cards/${initial.id}/publish`, {
		method: "POST", headers: { "Content-Type": "application/json", Origin: fixture.url },
		body: JSON.stringify({ approved: true, contentSha256: edited.contentSha256, datasetId: initial.datasetId }),
	});
	assert.equal(pub.status, 200);
	assert.equal((await edit("已发布不能改")).status, 409);
});
