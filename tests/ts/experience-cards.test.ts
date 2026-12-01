import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { listExperienceCards, saveResearchExperienceDraft } from "../../extensions/vknow/experience-cards.ts";
import { GENERIC_RUNTIME_PROFILE } from "../../server/project-storage.ts";
import { ResearchStateStore, type ExperimentRun, type ResearchState } from "../../server/research-state.ts";

function fixture(t: { after: (fn: () => void) => void }) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "research-experience-cards-"));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	fs.writeFileSync(path.join(root, "case.json"), JSON.stringify({ schema_version: "2.0", case_id: "case", runtime_profile: GENERIC_RUNTIME_PROFILE, capability_ids: [] }));
	const state = new ResearchStateStore(root).read();
	const run: ExperimentRun = {
		id: "EXP01", title: "开发期锚点", parentId: null, kind: "anchor", changedAxis: "eval_protocol",
		changeSummary: "实体隔离折内重选", hypothesis: "验证开发期表现", evalProtocolVersion: 1,
		metrics: { a_count: 2, b_count: 2, c_count: 2, d_count: 2, e_count: 2, f_count: 2, oof_auc: 0.78, oof_ks: 0.42 },
		critic: { verdict: "passed", checkedAt: "2026-12-01T00:00:00Z", singleVariableOk: true, leakageOk: true, guardrailsPassed: 5, guardrailsTotal: 5, guardrailFailures: [], warnings: [], antiPatternHits: [], summary: "通过" },
		decision: "promoted", createdAt: "2026-12-01T00:00:00Z",
	};
	state.runs.push(run);
	state.championRunId = run.id;
	state.evalProtocol.primaryMetric = "oof_auc";
	state.evalProtocol.secondaryMetrics = ["oof_ks"];
	return { root, state, folder: path.join(root, "runtime/vknow-experience-cards") };
}

function addBelief(state: ResearchState) {
	state.beliefs.push({ id: "belief-1", kind: "verified", title: "新增认知", detail: "已保存的开发期证据", evidenceRunIds: ["EXP01"], status: "active", createdAt: "2026-12-01T01:00:00Z" });
}

test("research cards distinguish selected features from the candidate pool", t => {
	const { root, state } = fixture(t);
	state.runs[0].metrics.selected_feature_count = 10;
	state.runs[0].metrics.candidate_feature_count = 11;
	const card = saveResearchExperienceDraft(root, "case", state);
	assert.match(card.text, /入模特征数：10 个（候选池 11 项）/);
	assert.match(card.text, /研究基准的选择不代表已重训冻结或完成独立 OOT 终验/);
});

test("research draft refreshes in place as experiments, beliefs and metrics change", t => {
	const { root, state, folder } = fixture(t);
	const first = saveResearchExperienceDraft(root, "case", state);
	assert.match(first.text, /基准指标：oof_auc=0\.7800，oof_ks=0\.4200/);
	addBelief(state);
	state.runs.push({ ...state.runs[0], id: "D01", parentId: "EXP01", kind: "diagnostic", decision: "diagnostic_done" });
	state.runs[0].metrics.oof_auc = 0.781;
	const updated = saveResearchExperienceDraft(root, "case", state);
	assert.equal(updated.id, first.id);
	assert.notEqual(updated.contentSha256, first.contentSha256);
	assert.match(updated.text, /新增认知/);
	assert.match(updated.text, /oof_auc=0\.7810/);
	assert.equal(listExperienceCards(root).length, 1);
	const history = fs.readdirSync(path.join(folder, "history"));
	assert.equal(history.length, 1);
	assert.equal(JSON.parse(fs.readFileSync(path.join(folder, "history", history[0]), "utf8")).text, first.text);
	assert.equal(saveResearchExperienceDraft(root, "case", state).id, first.id);
	assert.equal(fs.readdirSync(path.join(folder, "history")).length, 1);
});

test("legacy same-round duplicates are retained as history and only the current draft is listed", t => {
	const { root, state, folder } = fixture(t);
	fs.mkdirSync(folder, { recursive: true });
	const name = "RiskMind v2 受控实验与防坑经验卡 EXP01";
	for (const digit of ["a", "b"]) {
		const id = `rmv2-${digit.repeat(32)}`;
		fs.writeFileSync(path.join(folder, `${id}.json`), JSON.stringify({ id, name, text: "# 历史\n- 评估协议：v1（旧正文）", contentSha256: digit.repeat(64), modelSha256: digit.repeat(64) }));
	}
	const current = saveResearchExperienceDraft(root, "case", state);
	assert.equal(current.id, `rmv2-${"a".repeat(32)}`);
	assert.equal(listExperienceCards(root).length, 1);
	const old = JSON.parse(fs.readFileSync(path.join(folder, `rmv2-${"b".repeat(32)}.json`), "utf8"));
	assert.equal(old.supersededBy, current.id);
	assert.match(old.text, /旧正文/);
	assert.equal(fs.readdirSync(path.join(folder, "history")).length, 2);
});

test("champion changes replace the visible research draft while preserving the previous content", t => {
	const { root, state, folder } = fixture(t);
	const first = saveResearchExperienceDraft(root, "case", state);
	state.runs.push({ ...state.runs[0], id: "EXP02", parentId: "EXP01", kind: "ablation", decision: "promoted" });
	state.championRunId = "EXP02";
	const current = saveResearchExperienceDraft(root, "case", state);
	assert.notEqual(current.id, first.id);
	assert.equal(listExperienceCards(root).length, 1);
	assert.match(listExperienceCards(root)[0].text, /Champion）：`EXP02`/);
	const previous = JSON.parse(fs.readFileSync(path.join(folder, `${first.id}.json`), "utf8"));
	assert.equal(previous.text, first.text);
	assert.equal(previous.supersededBy, current.id);
});

test("published content and receipts remain unchanged when a new pending revision is distilled", t => {
	const { root, state, folder } = fixture(t);
	const first = saveResearchExperienceDraft(root, "case", state);
	const draftPath = path.join(folder, `${first.id}.json`);
	const publicationPath = path.join(folder, `${first.id}.publication.json`);
	fs.writeFileSync(publicationPath, JSON.stringify({ status: "published", datasetId: "test", contentSha256: first.contentSha256, approvedAt: "2026-12-01T00:00:00Z", collectionId: "test-receipt" }));
	const draftBytes = fs.readFileSync(draftPath);
	const receiptBytes = fs.readFileSync(publicationPath);
	assert.equal(saveResearchExperienceDraft(root, "case", state).id, first.id);
	addBelief(state);
	const revision = saveResearchExperienceDraft(root, "case", state);
	assert.notEqual(revision.id, first.id);
	state.runs[0].metrics.oof_auc = 0.782;
	assert.equal(saveResearchExperienceDraft(root, "case", state).id, revision.id);
	assert.deepEqual(fs.readFileSync(draftPath), draftBytes);
	assert.deepEqual(fs.readFileSync(publicationPath), receiptBytes);
	assert.deepEqual(listExperienceCards(root).map(card => card.status).sort(), ["pending", "published"]);
});
