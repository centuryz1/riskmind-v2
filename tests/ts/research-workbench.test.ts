import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, before, describe, it } from "node:test";
import { GENERIC_RUNTIME_PROFILE } from "../../server/project-storage.ts";
import { ResearchStateStore } from "../../server/research-state.ts";
import { createInteractionFixture, runAndSettle, type InteractionFixture } from "./helpers/interaction-fixture.ts";

describe("ResearchStateStore & Critic engine", () => {
	const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "research-state-unit-"));
	after(() => {
		fs.rmSync(tempRoot, { recursive: true, force: true });
	});

	function makeCase(name: string): string {
		const root = path.join(tempRoot, name);
		fs.mkdirSync(root, { recursive: true });
		fs.writeFileSync(path.join(root, "case.json"), JSON.stringify({
			schema_version: "2.0",
			case_id: name,
			runtime_profile: GENERIC_RUNTIME_PROFILE,
			capability_ids: [],
		}));
		return root;
	}

	it("reads default empty state without creating runtime files", () => {
		const root = makeCase("pure-read");
		const store = new ResearchStateStore(root);
		assert.equal(store.hasState(), false);
		const state = store.read();
		assert.equal(state.championRunId, null);
		assert.equal(state.evalProtocol.ootLocked, true);
		assert.ok(state.guardrails.length >= 5);
		assert.equal(fs.existsSync(path.join(root, "runtime")), false);
	});

	it("rejects missing evidence before writing an experiment and accepts a root from JSON", () => {
		const root = makeCase("experiment-evidence");
		const store = new ResearchStateStore(root);
		const artifact = "workspace/metrics.json";
		const input = {
			title: "锚点",
			kind: "anchor" as const,
			parentId: "null",
			changedAxis: "eval_protocol" as const,
			changeSummary: "首版",
			hypothesis: "稳定",
			metrics: { oof_auc: 0.72 },
			artifactPaths: [artifact],
		};
		assert.throws(() => store.recordRun(input), /metrics\.json/);
		assert.equal(store.hasState(), false);
		fs.mkdirSync(path.join(root, "workspace"));
		fs.writeFileSync(path.join(root, artifact), "{}");
		const recorded = store.recordRun(input);
		assert.equal(recorded.run.id, "EXP01");
		assert.equal(recorded.run.parentId, null);
		assert.throws(() => store.recordRun({ ...input, chartFilenames: ["missing.png"] }), /missing\.png/);
		assert.throws(() => store.recordRun({ ...input, artifactPaths: ["../case.json"] }), /项目相对路径/);
		assert.equal(store.read().runs.length, 1);
		const chartDir = path.join(root, "scratch/charts");
		fs.mkdirSync(chartDir, { recursive: true });
		fs.writeFileSync(path.join(chartDir, "chart.png"), "local chart");
		fs.writeFileSync(path.join(chartDir, "index.json"), JSON.stringify([
			{ filename: "chart.png", title: "已落盘" },
			{ filename: "missing.png", title: "不存在" },
		]));
		store.setOotLocked(false);
		const report = store.generateReviewReport("experiment-evidence");
		assert.match(report.markdown, /独立 OOT 已解封）/);
		assert.match(report.markdown, /\]\(\.\.\/\.\.\/scratch\/charts\/chart\.png\)/);
		assert.doesNotMatch(report.markdown, /missing\.png/);
	});

	it("auto-numbers runs, computes deltas, and enforces Critic leakage/guardrail/noise checks", () => {
		const root = makeCase("critic-checks");
		const store = new ResearchStateStore(root);

		const anchor = store.recordRun({
			title: "5折企业级WOE-LR基线",
			kind: "anchor",
			changedAxis: "model",
			changeSummary: "建立5折严格单调基线",
			hypothesis: "建立可复核基线坐标系",
			metrics: {
				oof_auc: 0.660,
				oof_ks: 0.250,
				group_auc: 0.664,
				train_val_gap: 0.015,
				non_monotonic_count: 0,
				neg_coef_count: 0,
				max_vif: 2.5,
				max_feature_psi: 0.04,
				in_fold_reselection: true,
			},
		});
		assert.equal(anchor.run.id, "EXP01");
		assert.equal(anchor.state.championRunId, "EXP01");
		assert.equal(anchor.run.critic.verdict, "passed");

		// Leaky M1 run -> rejected & cannot be promoted
		const leaky = store.recordRun({
			title: "固定特征M1对比",
			kind: "ablation",
			changedAxis: "features",
			changeSummary: "固定全量筛选特征跑5折OOF",
			hypothesis: "测试固定特征OOF是否虚高",
			metrics: {
				oof_auc: 0.675,
				in_fold_reselection: false,
				non_monotonic_count: 0,
				neg_coef_count: 0,
				max_vif: 2.8,
				max_feature_psi: 0.04,
				train_val_gap: 0.018,
			},
		});
		assert.equal(leaky.run.critic.leakageOk, false);
		assert.equal(leaky.run.critic.verdict, "rejected");
		assert.ok(leaky.run.critic.antiPatternHits.includes("AP-10"));
		assert.throws(() => store.promoteRun(leaky.run.id), /防泄露拦截/);

		// Composite + statistical noise + group_auc drop -> warn
		const noisy = store.recordRun({
			title: "复合微调尝试",
			kind: "ablation",
			changedAxis: "composite",
			changeSummary: "同时改特征和正则",
			hypothesis: "测试微调是否提升",
			metrics: {
				oof_auc: 0.661,
				group_auc: 0.658,
				train_val_gap: 0.020,
				non_monotonic_count: 0,
				neg_coef_count: 0,
				max_vif: 2.9,
				max_feature_psi: 0.05,
			},
			bootstrapCi: { metric: "oof_auc", delta: 0.001, ciLow: -0.004, ciHigh: 0.006, significant: false },
		});
		assert.equal(noisy.run.critic.singleVariableOk, false);
		assert.equal(noisy.run.critic.verdict, "warn");
		assert.ok(noisy.run.critic.warnings.some((w) => w.includes("复合") || w.includes("composite")));
		assert.ok(noisy.run.critic.warnings.some((w) => w.includes("Bootstrap")));
		assert.ok(noisy.run.critic.warnings.some((w) => w.includes("拆东墙补西墙")));

		// Clean Pareto improvement -> promote -> add stricter guardrail -> reaudit triggers rejection on older runs
		const clean = store.recordRun({
			title: "禁政策红冲列 + 趋势特征",
			kind: "ablation",
			changedAxis: "features",
			changeSummary: "禁用失效红冲列并加入平滑趋势组",
			hypothesis: "降低跨期漂移并提升区分度",
			metrics: {
				oof_auc: 0.683,
				oof_ks: 0.275,
				group_auc: 0.673,
				train_val_gap: 0.014,
				non_monotonic_count: 0,
				neg_coef_count: 0,
				max_vif: 2.95,
				max_feature_psi: 0.0201,
			},
			diff: { featuresAdded: ["fe_trend_slope"], featuresRemoved: ["hc_amt"] },
		});
		assert.equal(clean.run.deltaVsParent?.oof_auc, 0.023);
		store.promoteRun(clean.run.id, "全红线绿灯且OOF与分组双涨");
		assert.equal(store.read().championRunId, clean.run.id);

		// Add stricter guardrail: max_feature_psi < 0.03 -> EXP01 (0.04) becomes rejected, clean (0.0201) stays passed
		const added = store.addGuardrail({
			name: "超严PSI红线",
			expression: "max_feature_psi < 0.03",
			category: "stability",
		});
		const exp01After = added.state.runs.find((r) => r.id === "EXP01")!;
		const cleanAfter = added.state.runs.find((r) => r.id === clean.run.id)!;
		assert.equal(exp01After.critic.verdict, "rejected");
		assert.equal(cleanAfter.critic.verdict, "passed");

		// Discard noisy run and record anti-pattern belief, then generate review report
		store.discardRun(noisy.run.id, "统计不显著且分组指标下滑", {
			kind: "anti_pattern",
			title: "禁止多轴混改并追逐统计噪声",
		});
		const cmp = store.compareRuns("EXP01", clean.run.id);
		assert.equal(cmp.sameProtocol, true);
		const rep = store.generateReviewReport("critic-checks");
		assert.ok(fs.existsSync(path.join(root, rep.reportPath)));
		assert.match(rep.markdown, /全链路控制变量实验总账/);
		assert.match(rep.markdown, /当前研究基准（Champion）/);
		assert.match(rep.markdown, /冻结模型及独立 OOT 验证以模型项目回执为准/);
		assert.match(rep.markdown, /禁止多轴混改并追逐统计噪声/);
	});
});

describe("Research Workbench Pi integration & HTTP API", () => {
	let fixture: InteractionFixture;
	before(async () => { fixture = await createInteractionFixture(); });
	after(async () => { await fixture?.close(); });

	it("requires an explicit boolean for OOT lock updates", async () => {
		const id = await fixture.createCase();
		for (const body of [{}, { ootLocked: "false" }, { ootLocked: null }]) {
			const reply = await fixture.json(id, "research/oot-lock", body);
			assert.equal(reply.status, 400);
		}
		const result = await (await fixture.json(id, "research")).json();
		assert.equal(result.state.evalProtocol.ootLocked, true);
		const updated = await (await fixture.json(id, "research/oot-lock", { ootLocked: false })).json();
		assert.equal(updated.state.evalProtocol.ootLocked, false);
	});

	it("rejects malformed research guardrail and promotion flags", async () => {
		const id = await fixture.createCase();
		const initial = await (await fixture.json(id, "research")).json();
		const rule = initial.state.guardrails[0];
		const toggle = await fetch(`${fixture.url}/api/v2/cases/${id}/research/guardrails/${rule.id}`, {
			method: "PATCH", headers: { "Content-Type": "application/json" }, body: "{}",
		});
		assert.equal(toggle.status, 400);
		const attempted = await fixture.json(id, "research/runs/EXP01/promote", { force: "false" });
		assert.equal(attempted.status, 400);
		const current = await (await fixture.json(id, "research")).json();
		assert.equal(current.state.guardrails[0].active, rule.active);
	});

	it("records experiments via tool, injects research-state into next turn, and resumes on proposal submit", async () => {
		const id = await fixture.createCase((_body, step) => {
			if (step === 0) {
				return {
					tools: [{
						name: "research_record_experiment",
						args: {
							title: "初始5折评分卡锚点",
							kind: "anchor",
							changedAxis: "model",
							changeSummary: "建立5折PAVA单调基线",
							hypothesis: "确立初始坐标系",
							metrics: {
								oof_auc: 0.665,
								oof_ks: 0.255,
								non_monotonic_count: 0,
								neg_coef_count: 0,
								max_vif: 2.1,
								max_feature_psi: 0.03,
								train_val_gap: 0.012,
							},
						},
					}],
				};
			}
			if (step === 1) {
				return {
					tools: [{
						name: "propose_experiments",
						args: {
							summary: "基于 EXP01，建议选择以下单变量对照方向：",
							proposals: [
								{
									id: "opt-trend",
									title: "加入平滑趋势衍生组",
									kind: "ablation",
									changedAxis: "features",
									changeSummary: "仅追加3个趋势特征",
									hypothesis: "平滑趋势比单月特征更稳",
									recommended: true,
								},
								{
									id: "opt-ceil",
									title: "跑4档天花板诊断拆解",
									kind: "diagnostic",
									changedAxis: "model",
									changeSummary: "对比 HGB_d2 vs HGB_d1 vs LR",
									hypothesis: "拆解非线性与筛选损失",
								},
							],
						},
					}],
				};
			}
			return { text: "已收到提案与研究状态。" };
		});

		const first = await runAndSettle(fixture, id, () => fixture.json(id, "chat", { message: "开始建基线并给下一步提案" }));
		const toolErrors = first.conversation.messages.filter((m: any) => m.role === "toolResult" && m.toolResult?.isError);
		assert.deepEqual(toolErrors, []);

		const resGet = await (await fixture.json(id, "research")).json();
		assert.equal(resGet.state.championRunId, "EXP01");
		assert.equal(resGet.state.proposalBatches.length, 1);
		assert.equal(resGet.state.proposalBatches[0].status, "pending");

		// Verify next turn receives research-state in system prompt and executes selected proposal
		const batchId = resGet.state.proposalBatches[0].id;
		fixture.scripts.set(id, {
			step: 0,
			script: (body) => {
				const sys = JSON.stringify(body.messages.filter((m: any) => m.role === "system"));
				assert.match(sys, /EXP01/);
				assert.match(sys, /初始5折评分卡锚点/);
				return { text: "已按勾选方案 opt-trend 执行完成。" };
			},
		});

		const continued = await runAndSettle(fixture, id, () =>
			fixture.json(id, `research/proposals/${batchId}/submit`, { selectedIds: ["opt-trend"], userNote: "优先看分组AUC" }));
		assert.match(continued.conversation.messages.at(-1).text, /opt-trend/);

		const afterSubmit = await (await fixture.json(id, "research")).json();
		assert.equal(afterSubmit.state.proposalBatches[0].status, "submitted");

		// Generate review report & distill experience card
		const repRes = await fixture.json(id, "research/report", {});
		assert.equal(repRes.status, 200);
		const repJson = await repRes.json();
		assert.equal(repJson.reportPath, "workspace/research/review-report.md");

		const distRes = await fixture.json(id, "research/distill-experience", {});
		assert.equal(distRes.status, 200);
		const distJson = await distRes.json();
		assert.ok(distJson.experienceCards.length >= 1);
	});

	it("keeps legacy read-only projects untouched on GET /research and rejects writes", async () => {
		const legacyId = "legacy-research-ro";
		const root = fixture.app.caseService.caseRoot(legacyId);
		fs.mkdirSync(root, { recursive: true });
		fs.writeFileSync(path.join(root, "case.json"), JSON.stringify({ case_id: legacyId, phase: "PLANNED" }));

		const getRes = await fixture.json(legacyId, "research");
		assert.equal(getRes.status, 200);
		const payload = await getRes.json();
		assert.equal(payload.state.championRunId, null);
		assert.equal(fs.existsSync(path.join(root, "runtime")), false);

		const writeRes = await fixture.json(legacyId, "research/guardrails", { name: "非法写入" });
		assert.equal(writeRes.status, 409);
	});
});
