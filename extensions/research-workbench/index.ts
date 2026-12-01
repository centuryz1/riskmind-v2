import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { sanitizeToolOutput } from "../agent-workspace/guardrails.ts";
import {
	ResearchStateStore,
	type AutonomyMode,
	type ControlAxis,
	type ExperimentKind,
	type GuardrailCategory,
} from "../../server/research-state.ts";

export interface ResearchWorkbenchOptions {
	caseRoot: string;
	caseId: string;
	onResearchUpdate?: (caseId: string) => void;
	onCaseUpdate?: (caseId: string) => void;
}

const KIND_SCHEMA = Type.Union([
	Type.Literal("anchor"),
	Type.Literal("diagnostic"),
	Type.Literal("ablation"),
	Type.Literal("falsification"),
]);

const AXIS_SCHEMA = Type.Union([
	Type.Literal("data"),
	Type.Literal("split"),
	Type.Literal("features"),
	Type.Literal("encoding"),
	Type.Literal("model"),
	Type.Literal("eval_protocol"),
	Type.Literal("postprocess"),
	Type.Literal("composite"),
]);

export function createResearchWorkbenchExtension(options: ResearchWorkbenchOptions): ExtensionFactory {
	const store = new ResearchStateStore(options.caseRoot);
	const okText = (text: string, details: Record<string, unknown> = {}) => ({
		content: [{ type: "text" as const, text: sanitizeToolOutput(text, options.caseRoot, "research_workbench").text }],
		details,
	});
	const errText = (reason: string) => ({
		content: [{ type: "text" as const, text: sanitizeToolOutput(reason, options.caseRoot, "research_workbench_err").text }],
		details: { error: true },
		isError: true,
	});

	return (pi) => {
		pi.on("before_agent_start", (event) => {
			if (!store.hasState()) return;
			try {
				const summary = store.formatPromptSummary();
				if (summary.trim()) {
					const clean = sanitizeToolOutput(summary, options.caseRoot, "research_state", 4000, 90);
					event.systemPromptOptions.sections["research-state"] =
						`以下为当前项目的结构化研究状态与控制变量总账（runtime/research-state.json），请在规划实验前核对当前 Champion、生效红线与已证伪路线：\n${clean.text}`;
				}
			} catch {
				// Ignore unreadable state during prompt setup; tools will surface explicit errors.
			}
		});

		pi.registerTool({
			name: "research_state_read",
			label: "读取研究总账",
			description: "读取当前项目的结构化研究状态：Champion 基准、动态红线、评估协议、实验谱系 DAG、已验证认知/反模式及待审批提案。",
			promptSnippet: "Read the project's structured research state, champion, guardrails, experiment DAG and beliefs",
			parameters: Type.Object({}),
			executionMode: "sequential",
			async execute() {
				try {
					const state = store.read();
					return okText(JSON.stringify(state, null, 2), {
						championRunId: state.championRunId, runCount: state.runs.length, ootLocked: state.evalProtocol.ootLocked,
					});
				} catch (error) {
					return errText(error instanceof Error ? error.message : String(error));
				}
			},
		});

		pi.registerTool({
			name: "research_record_experiment",
			label: "登记受控实验",
			description: [
				"将一次锚定(anchor)、诊断拆解(diagnostic)、受控消融(ablation)或边界反证(falsification)实验写入实验台总账。",
				"自动计算相对父节点的指标 Delta，并由独立 Critic 审计防泄露、单变量控制、动态红线与统计显著性。",
				"登记时填写 title、kind、changedAxis、changeSummary、hypothesis 和 metrics。根实验传 JSON null，引用的产物先写盘再传项目相对路径。",
			].join(""),
			promptSnippet: "Record a controlled experiment run with hypothesis, single changed axis, metrics, and automatic Critic audit",
			parameters: Type.Object({
				id: Type.Optional(Type.String({ minLength: 1, maxLength: 32 })),
				title: Type.String({ minLength: 1, maxLength: 160 }),
				parentId: Type.Optional(Type.Union([Type.String(), Type.Null()])),
				kind: KIND_SCHEMA,
				changedAxis: AXIS_SCHEMA,
				changeSummary: Type.String({ minLength: 1, maxLength: 400 }),
				hypothesis: Type.String({ minLength: 1, maxLength: 600 }),
				metrics: Type.Record(Type.String(), Type.Union([Type.Number(), Type.Boolean(), Type.String(), Type.Null()])),
				bootstrapCi: Type.Optional(Type.Object({
					metric: Type.String(),
					delta: Type.Number(),
					ciLow: Type.Number(),
					ciHigh: Type.Number(),
					significant: Type.Boolean(),
				})),
				diff: Type.Optional(Type.Object({
					featuresAdded: Type.Optional(Type.Array(Type.String())),
					featuresRemoved: Type.Optional(Type.Array(Type.String())),
					paramsChanged: Type.Optional(Type.Record(Type.String(), Type.Object({
						from: Type.Unknown(),
						to: Type.Unknown(),
					}))),
					codeNote: Type.Optional(Type.String()),
				})),
				artifactPaths: Type.Optional(Type.Array(Type.String())),
				chartFilenames: Type.Optional(Type.Array(Type.String())),
				flags: Type.Optional(Type.Object({
					entityOverlap: Type.Optional(Type.Number()),
					timeLeakage: Type.Optional(Type.Boolean()),
					inFoldReselection: Type.Optional(Type.Boolean()),
					ootUsedForTuning: Type.Optional(Type.Boolean()),
					pureBadSlices: Type.Optional(Type.Number()),
					antiPatternHits: Type.Optional(Type.Array(Type.String())),
				})),
				autoPromote: Type.Optional(Type.Boolean()),
			}),
			executionMode: "sequential",
			async execute(_id, params) {
				try {
					const { state, run } = store.recordRun({
						id: params.id,
						title: params.title,
						parentId: params.parentId,
						kind: params.kind as ExperimentKind,
						changedAxis: params.changedAxis as ControlAxis,
						changeSummary: params.changeSummary,
						hypothesis: params.hypothesis,
						metrics: params.metrics,
						bootstrapCi: params.bootstrapCi,
						diff: params.diff,
						artifactPaths: params.artifactPaths,
						chartFilenames: params.chartFilenames,
						flags: params.flags,
						autoPromote: params.autoPromote,
					});
					options.onResearchUpdate?.(options.caseId);
					const primary = state.evalProtocol.primaryMetric;
					const delta = run.deltaVsParent?.[primary];
					const deltaText = typeof delta === "number" ? ` | Δ${primary}=${delta >= 0 ? "+" : ""}${delta.toFixed(4)}` : "";
					const receipt = [
						`已登记实验 ${run.id}（${run.kind} / ${run.changedAxis} ← ${run.parentId || "root"}）：${run.title}`,
						`主指标 ${primary}=${run.metrics[primary] ?? "-"}${deltaText} | 决策=${run.decision}`,
						`Critic 审计 [${run.critic.verdict}]：${run.critic.summary}（红线 ${run.critic.guardrailsPassed}/${run.critic.guardrailsTotal}）`,
						...(run.critic.guardrailFailures.length ? [`红线未通过：${run.critic.guardrailFailures.join("；")}`] : []),
						...(run.critic.warnings.length ? [`审计提醒：${run.critic.warnings.join("；")}`] : []),
						...(run.critic.antiPatternHits.length ? [`反模式命中：${run.critic.antiPatternHits.join(", ")}`] : []),
					].join("\n");
					return okText(receipt, { run, championRunId: state.championRunId });
				} catch (error) {
					return errText(error instanceof Error ? error.message : String(error));
				}
			},
		});

		pi.registerTool({
			name: "research_update_state",
			label: "更新研究状态与红线",
			description: [
				"更新实验决策、红线、评估协议、认知记录或生成评审报告。",
				"支持 action: promote | discard | add_guardrail | toggle_guardrail | add_belief | resolve_belief | update_protocol | set_autonomy | set_oot_lock | compare | export_report。",
			].join(""),
			promptSnippet: "Promote or discard runs, manage guardrails/beliefs/protocol, compare two runs, or export the review report",
			parameters: Type.Object({
				action: Type.Union([
					Type.Literal("promote"),
					Type.Literal("discard"),
					Type.Literal("add_guardrail"),
					Type.Literal("toggle_guardrail"),
					Type.Literal("add_belief"),
					Type.Literal("resolve_belief"),
					Type.Literal("update_protocol"),
					Type.Literal("set_autonomy"),
					Type.Literal("set_oot_lock"),
					Type.Literal("compare"),
					Type.Literal("export_report"),
				]),
				runId: Type.Optional(Type.String()),
				runIdB: Type.Optional(Type.String()),
				reason: Type.Optional(Type.String()),
				force: Type.Optional(Type.Boolean()),
				ruleId: Type.Optional(Type.String()),
				ruleName: Type.Optional(Type.String()),
				ruleCategory: Type.Optional(Type.Union([
					Type.Literal("leakage"),
					Type.Literal("stability"),
					Type.Literal("interpretability"),
					Type.Literal("performance"),
					Type.Literal("semantic"),
					Type.Literal("custom"),
				])),
				expression: Type.Optional(Type.String()),
				description: Type.Optional(Type.String()),
				active: Type.Optional(Type.Boolean()),
				beliefId: Type.Optional(Type.String()),
				beliefKind: Type.Optional(Type.Union([
					Type.Literal("verified"),
					Type.Literal("anti_pattern"),
					Type.Literal("open_anomaly"),
				])),
				beliefTitle: Type.Optional(Type.String()),
				beliefDetail: Type.Optional(Type.String()),
				evidenceRunIds: Type.Optional(Type.Array(Type.String())),
				code: Type.Optional(Type.String()),
				beliefStatus: Type.Optional(Type.Union([
					Type.Literal("active"),
					Type.Literal("resolved"),
					Type.Literal("superseded"),
				])),
				primaryMetric: Type.Optional(Type.String()),
				secondaryMetrics: Type.Optional(Type.Array(Type.String())),
				notes: Type.Optional(Type.String()),
				autonomyMode: Type.Optional(Type.Union([Type.Literal("copilot"), Type.Literal("stage_cruise")])),
				ootLocked: Type.Optional(Type.Boolean()),
			}),
			executionMode: "sequential",
			async execute(_id, params) {
				try {
					switch (params.action) {
						case "promote": {
							if (!params.runId) return errText("promote 需要提供 runId");
							const { state, run } = store.promoteRun(params.runId, params.reason, params.force);
							options.onResearchUpdate?.(options.caseId);
							return okText(`已将 ${run.id}（${run.title}）晋升为当前 Champion。`, { championRunId: state.championRunId });
						}
						case "discard": {
							if (!params.runId) return errText("discard 需要提供 runId");
							const { run } = store.discardRun(
								params.runId,
								params.reason || "效果未达预期或未通过红线",
								params.beliefTitle ? { title: params.beliefTitle, kind: params.beliefKind === "verified" ? "verified" : "anti_pattern", code: params.code } : undefined,
							);
							options.onResearchUpdate?.(options.caseId);
							return okText(`已将 ${run.id} 标记为 ${run.decision}：${run.decisionReason}`, { run });
						}
						case "add_guardrail": {
							const { rule } = store.addGuardrail({
								id: params.ruleId,
								name: params.ruleName || "",
								category: params.ruleCategory as GuardrailCategory | undefined,
								expression: params.expression,
								description: params.description,
								source: "agent",
							});
							options.onResearchUpdate?.(options.caseId);
							return okText(`已新增红线「${rule.name}」（${rule.expression || "语义约束"}），并重审既有实验。`, { rule });
						}
						case "toggle_guardrail": {
							if (!params.ruleId || typeof params.active !== "boolean") return errText("toggle_guardrail 需要 ruleId 和 active");
							store.toggleGuardrail(params.ruleId, params.active);
							options.onResearchUpdate?.(options.caseId);
							return okText(`已将红线 ${params.ruleId} 置为 ${params.active ? "生效" : "停用"}。`);
						}
						case "add_belief": {
							const { belief } = store.upsertBelief({
								id: params.beliefId,
								kind: params.beliefKind || "verified",
								title: params.beliefTitle || "",
								detail: params.beliefDetail || "",
								evidenceRunIds: params.evidenceRunIds,
								code: params.code,
							});
							options.onResearchUpdate?.(options.caseId);
							return okText(`已记录认知 [${belief.kind}]：${belief.title}`, { belief });
						}
						case "resolve_belief": {
							if (!params.beliefId) return errText("resolve_belief 需要 beliefId");
							store.resolveBelief(params.beliefId, params.beliefStatus || "resolved");
							options.onResearchUpdate?.(options.caseId);
							return okText(`已更新认知状态 ${params.beliefId} -> ${params.beliefStatus || "resolved"}。`);
						}
						case "update_protocol": {
							const state = store.updateEvalProtocol({
								primaryMetric: params.primaryMetric,
								secondaryMetrics: params.secondaryMetrics,
								notes: params.notes,
							});
							options.onResearchUpdate?.(options.caseId);
							return okText(`评估协议已升级至 v${state.evalProtocol.version}（主指标=${state.evalProtocol.primaryMetric}）。`, { evalProtocol: state.evalProtocol });
						}
						case "set_autonomy": {
							if (!params.autonomyMode) return errText("set_autonomy 需要 autonomyMode");
							const state = store.setAutonomyMode(params.autonomyMode as AutonomyMode);
							options.onResearchUpdate?.(options.caseId);
							return okText(`研究巡航模式已切换为 ${state.autonomyMode}。`);
						}
						case "set_oot_lock": {
							if (typeof params.ootLocked !== "boolean") return errText("set_oot_lock 需要 ootLocked");
							const state = store.setOotLocked(params.ootLocked, params.reason);
							options.onResearchUpdate?.(options.caseId);
							return okText(`独立 OOT 锁状态已更新为：${state.evalProtocol.ootLocked ? "已锁定" : "已解封"}。`, {
								ootLocked: state.evalProtocol.ootLocked, updatedAt: state.evalProtocol.updatedAt,
							});
						}
						case "compare": {
							if (!params.runId || !params.runIdB) return errText("compare 需要提供 runId 和 runIdB");
							const diff = store.compareRuns(params.runId, params.runIdB);
							return okText(JSON.stringify(diff, null, 2), { comparison: diff });
						}
						case "export_report": {
							const report = store.generateReviewReport(options.caseId);
							options.onCaseUpdate?.(options.caseId);
							options.onResearchUpdate?.(options.caseId);
							return okText(`已生成评审报告：${report.reportPath}`, { reportPath: report.reportPath });
						}
					}
				} catch (error) {
					return errText(error instanceof Error ? error.message : String(error));
				}
			},
		});

		pi.registerTool({
			name: "propose_experiments",
			label: "提出控制变量实验提案",
			description: [
				"向用户展示 1–5 个单变量对照/诊断/反证实验提案（提案点菜卡），供用户勾选要跑的方案并可补充想法。",
				"在 copilot（伴飞）模式下默认暂停等待用户在前端勾选并点击运行；在 stage_cruise（阶段巡航）模式下登记提案并直接返回继续执行。",
			].join(""),
			promptSnippet: "Propose 1-5 single-variable controlled experiments as a selectable menu card for the user",
			parameters: Type.Object({
				summary: Type.String({ minLength: 1, maxLength: 600 }),
				proposals: Type.Array(Type.Object({
					id: Type.Optional(Type.String({ minLength: 1, maxLength: 48 })),
					title: Type.String({ minLength: 1, maxLength: 160 }),
					parentId: Type.Optional(Type.Union([Type.String(), Type.Null()])),
					kind: KIND_SCHEMA,
					changedAxis: AXIS_SCHEMA,
					changeSummary: Type.String({ minLength: 1, maxLength: 400 }),
					hypothesis: Type.String({ minLength: 1, maxLength: 600 }),
					estimatedMinutes: Type.Optional(Type.Number()),
					recommended: Type.Optional(Type.Boolean()),
				}), { minItems: 1, maxItems: 5 }),
				pauseForApproval: Type.Optional(Type.Boolean()),
			}),
			executionMode: "sequential",
			async execute(_id, params) {
				try {
					const { state, batch } = store.createProposalBatch({
						summary: params.summary,
						proposals: params.proposals.map((p) => ({
							...p,
							kind: p.kind as ExperimentKind,
							changedAxis: p.changedAxis as ControlAxis,
						})),
					});
					options.onResearchUpdate?.(options.caseId);
					const shouldPause = params.pauseForApproval !== false && state.autonomyMode === "copilot";
					if (shouldPause) {
						return {
							content: [{
								type: "text" as const,
								text: `WAITING_PROPOSAL_APPROVAL: 已在对话下方与实验台展示 ${batch.proposals.length} 个受控实验提案（批次 ${batch.id}），请等待用户勾选并点击运行。`,
							}],
							details: { batchId: batch.id, status: "waiting_proposal_approval" },
							terminate: true,
						};
					}
					return okText(`已登记阶段巡航提案批次 ${batch.id}（${batch.proposals.length} 项），当前处于 ${state.autonomyMode} 模式，可按推荐项直接执行。`, { batch });
				} catch (error) {
					return errText(error instanceof Error ? error.message : String(error));
				}
			},
		});
	};
}
