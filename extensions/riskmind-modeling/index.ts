import * as fs from "node:fs";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import { resizeImage, type ExtensionAPI, type ExtensionContext, type ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { MODEL_CHART_IMAGE_BUDGET, pruneContextForPayloadLimit } from "../agent-workspace/context-budget.ts";
import {
	assertDevReadAllowed,
	assertScratchWriteAllowed,
	checkPythonCodeGuard,
	isSplitLocked,
	sanitizeToolOutput,
} from "./guardrails.ts";
import { KernelManager } from "./python-kernel-client.ts";
import { type RiskMindCliConfig, runRiskMindCli } from "./riskmind-cli-runner.ts";
import {
	buildEffectiveModelingYaml,
	DEFAULT_MODELING_RULES,
	type ModelingRuleSettings,
	sanitizeModelingRules,
} from "./settings.ts";

export interface PendingConfirmation {
	id: string;
	kind: "data" | "plan" | "oot";
	title: string;
	summary: string;
	proposed?: {
		label?: string;
		subject_id?: string;
		observation_date?: string;
		model_id?: string;
		note?: string;
	};
	created_at: string;
	status: "PENDING" | "CONFIRMED" | "REJECTED";
}

export interface RiskMindExtensionOptions {
	workbenchRoot: string;
	caseId?: string;
	pythonExe: string;
	riskmindSrcDir: string;
	modelingConfigPath?: string;
	workerScriptPath: string;
	notebookScriptPath: string;
	kernelManager?: KernelManager;
	onCaseUpdate?: (caseId: string) => void;
	onPendingConfirmation?: (caseId: string, pending: PendingConfirmation) => void;
}

const ALLOWED_CLI_COMMANDS = new Set([
	"case:status",
	"data:audit",
	"data:split",
	"features:analyze",
	"features:fit",
	"model:train",
	"model:compare",
	"model:freeze",
	"model:validate",
	"delivery:package",
	"score:run",
]);

function readJsonIfExists(filePath: string): any | null {
	try {
		if (!fs.existsSync(filePath)) return null;
		return JSON.parse(fs.readFileSync(filePath, "utf-8"));
	} catch {
		return null;
	}
}

export function readCaseSnapshot(caseRoot: string): {
	exists: boolean;
	caseId: string;
	phase: string;
	goal: string;
	datasetSha: string;
	hasDataset: boolean;
	datasetName: string | null;
	hasDictionary: boolean;
	dictionaryName: string | null;
	rawFileCount: number;
	rawFiles: string[];
	dataConfirmed: boolean;
	planConfirmed: boolean;
	ootConfirmed: boolean;
	splitLocked: boolean;
	validated: boolean;
	selectedModelId: string | null;
	chartCount: number;
	exploratoryExpCount: number;
	formalExpCount: number;
	pendingConfirmation: PendingConfirmation | null;
} {
	const meta = readJsonIfExists(path.join(caseRoot, "case.json"));
	const exists = meta !== null;
	const datasetVersion = readJsonIfExists(path.join(caseRoot, "manifests", "dataset-version.json"));
	const inputsDir = path.join(caseRoot, "inputs");
	let datasetFile: string | null = null;
	let dictFile: string | null = null;
	if (fs.existsSync(inputsDir)) {
		for (const ent of fs.readdirSync(inputsDir, { withFileTypes: true })) {
			if (!ent.isFile()) continue;
			const low = ent.name.toLowerCase();
			if (!datasetFile && low.startsWith("dataset")) datasetFile = ent.name;
			if (!dictFile && low.startsWith("dictionary")) dictFile = ent.name;
		}
	}
	const rawDir = path.join(inputsDir, "raw");
	const rawFiles = fs.existsSync(rawDir)
		? fs
				.readdirSync(rawDir, { withFileTypes: true })
				.filter((e) => e.isFile())
				.map((e) => e.name)
				.sort()
		: [];
	const datasetSha = String(meta?.active_dataset_sha256 || datasetVersion?.sha256 || "");
	const hasDataset = Boolean(datasetVersion && datasetFile && datasetSha);
	const datasetName = hasDataset ? String(datasetVersion?.source_file_name || datasetFile) : null;
	const artifactManifest = readJsonIfExists(path.join(caseRoot, "manifests", "artifact-manifest.json"));
	const dictArtifact = Array.isArray(artifactManifest?.artifacts)
		? artifactManifest.artifacts.find((a: any) => a?.role === "dictionary")
		: null;
	const hasDictionary = Boolean(dictFile);
	const dictionaryName = hasDictionary
		? String(datasetVersion?.dictionary?.name || dictArtifact?.name || dictFile)
		: null;

	const dataConfirmed = fs.existsSync(path.join(caseRoot, "decisions", "data-confirmation.json"));
	const planConfirmed = fs.existsSync(path.join(caseRoot, "decisions", "plan-confirmation.json"));
	const ootConfirmed = fs.existsSync(path.join(caseRoot, "decisions", "oot-confirmation.json"));
	const splitLocked = isSplitLocked(caseRoot);
	const validated = fs.existsSync(path.join(caseRoot, "validation", "report.json"));
	const chartsIndex = readJsonIfExists(path.join(caseRoot, "scratch", "charts", "index.json"));
	const exploratoryExps = readJsonIfExists(path.join(caseRoot, "scratch", "exploratory_experiments.json"));
	const pending = readJsonIfExists(path.join(caseRoot, "scratch", "pending_confirmation.json")) as PendingConfirmation | null;

	let formalExpCount = 0;
	const expDir = path.join(caseRoot, "experiments");
	if (fs.existsSync(expDir)) {
		for (const ent of fs.readdirSync(expDir, { withFileTypes: true })) {
			if (ent.isDirectory() && fs.existsSync(path.join(expDir, ent.name, "metrics.json"))) {
				formalExpCount += 1;
			}
		}
	}

	const rawPhase = String(meta?.phase || (hasDataset ? "CREATED" : "DRAFT"));
	const phase = !hasDataset && (rawPhase === "CREATED" || rawPhase === "DRAFT") ? "DRAFT" : rawPhase;

	return {
		exists,
		caseId: meta?.case_id ?? path.basename(caseRoot),
		phase,
		goal: meta?.goal ?? "",
		datasetSha,
		hasDataset,
		datasetName,
		hasDictionary,
		dictionaryName,
		rawFileCount: rawFiles.length,
		rawFiles,
		dataConfirmed,
		planConfirmed,
		ootConfirmed,
		splitLocked,
		validated,
		selectedModelId: meta?.selected_model_id ?? null,
		chartCount: Array.isArray(chartsIndex) ? chartsIndex.length : 0,
		exploratoryExpCount: Array.isArray(exploratoryExps) ? exploratoryExps.length : 0,
		formalExpCount,
		pendingConfirmation: pending && pending.status === "PENDING" ? pending : null,
	};
}

function buildCaseStateSection(caseRoot: string): string {
	const snap = readCaseSnapshot(caseRoot);
	if (!snap.exists) {
		return [
			`Current case directory: ${caseRoot.replace(/\\/g, "/")}`,
			"Case status: NOT INITIALIZED (wait for user to create/upload a case first).",
		].join("\n");
	}

	if (!snap.hasDataset) {
		const rawSummary =
			snap.rawFileCount > 0
				? `${snap.rawFileCount} 个（${snap.rawFiles.slice(0, 10).join("、")}${snap.rawFiles.length > 10 ? " 等" : ""}）`
				: "0 个";
		return [
			`Case ID: ${snap.caseId}`,
			`Goal: ${snap.goal}`,
			`Phase: ${snap.phase} (尚未挂载正式建模宽表)`,
			`Dataset Status: NO_DATASET (宽表未挂载；数据字典: ${snap.hasDictionary ? snap.dictionaryName : "未上传"}；原始多表素材: ${rawSummary})`,
			`Workspace Artifacts: charts=${snap.chartCount}, exploratory_experiments=${snap.exploratoryExpCount}`,
			"",
			"Current mode guidance:",
			"- You can directly answer credit-risk methodology, label/window design, or business questions without requiring a wide table.",
			"- If raw tables are uploaded under `inputs/raw/`, use `python_exec` with `list_raw_files()`, `load_raw_df(name)`, and `load_dictionary()` to inspect, clean, plot, and assemble a leak-free modeling wide table into `scratch/` (e.g. `scratch/wide_table.parquet`).",
			"- Do NOT call `load_dev_df()` or dataset-dependent `riskmind_cli` commands (`data audit`/`data split`/etc.) before a formal wide table is attached. When the user is ready for formal modeling, remind them to click「数据管理」in the UI to upload a wide table, choose a preset, or lock a table generated in `scratch/`.",
		].join("\n");
	}

	const ootState = snap.validated
		? "UNLOCKED_CONSUMED (独立验证已完成，禁止再调参)"
		: snap.splitLocked
			? "LOCKED (evaluation.parquet 与 inputs/ 原始数据物理封锁，仅可探索 development.parquet 与顶层字典)"
			: "PRE_SPLIT (尚未切分，可只读原始表做前期体检与趋势图)";

	const lines = [
		`Case ID: ${snap.caseId}`,
		`Goal: ${snap.goal}`,
		`Phase: ${snap.phase}`,
		`Dataset: ${snap.datasetName ?? "inputs/dataset"} (SHA-256: ${snap.datasetSha.slice(0, 16)}...)`,
		`Dictionary: ${snap.hasDictionary ? snap.dictionaryName : "未上传（可选，支持随时在数据管理补传）"}`,
		`Raw Tables: ${snap.rawFileCount} 个${snap.rawFileCount > 0 && !snap.splitLocked ? ` (${snap.rawFiles.slice(0, 8).join("、")})` : ""}`,
		`Confirmations: data=${snap.dataConfirmed ? "CONFIRMED" : "PENDING"}, plan=${snap.planConfirmed ? "CONFIRMED" : "PENDING"}, oot_unlock=${snap.ootConfirmed ? "CONFIRMED" : "PENDING"}`,
		`OOT Vault Status: ${ootState}`,
		`Selected Model: ${snap.selectedModelId ?? "(none)"}`,
		`Workspace Artifacts: charts=${snap.chartCount}, exploratory_experiments=${snap.exploratoryExpCount}, formal_experiments=${snap.formalExpCount}`,
		"",
		"Dual-track rules:",
		"- Exploratory zone (`python_exec`, `dev_read/write/edit`): freely explore DEV data, plot charts, test LightGBM/SHAP/derivations, and call `log_experiment(...)` for `[EXPLORATORY]` runs.",
		"- Formal delivery zone (`riskmind_cli` + `request_confirmation`): deterministic audit/split/in-fold WOE-LR/freeze/OOT validation/packaging. NEVER fabricate metrics; NEVER bypass `request_confirmation`.",
	];
	const overrideJsonPath = path.join(caseRoot, "scratch", "modeling_override.json");
	if (fs.existsSync(overrideJsonPath)) {
		try {
			const ov = JSON.parse(fs.readFileSync(overrideJsonPath, "utf-8"));
			if (ov?.overrides && Object.keys(ov.overrides).length > 0) {
				lines.push(`Project Modeling Overrides (仅对本项目生效): ${JSON.stringify(ov.overrides)}`);
			}
		} catch {
			// ignore
		}
	}
	if (snap.pendingConfirmation) {
		lines.push(
			`Pending User Confirmation: kind=${snap.pendingConfirmation.kind} (${snap.pendingConfirmation.title}) — wait for the user to confirm in UI before running dependent steps.`,
		);
	}
	return lines.join("\n");
}

function updateUiStatus(ctx: ExtensionContext, caseRoot: string): void {
	if (!ctx.hasUI) return;
	const snap = readCaseSnapshot(caseRoot);
	if (!snap.exists) return;
	const ootBadge = !snap.hasDataset ? "待挂载宽表" : snap.validated ? "OOT已验" : snap.splitLocked ? "OOT锁定" : "待切分";
	ctx.ui.setStatus("riskmind", `RiskMind | ${snap.caseId} | ${snap.phase} | ${ootBadge}`);
	ctx.ui.setWidget("riskmind-guardrails", [
		`Case: ${snap.caseId} | 阶段: ${snap.phase} | ${ootBadge}`,
		`确认: 口径[${snap.dataConfirmed ? "✓" : "○"}] 计划[${snap.planConfirmed ? "✓" : "○"}] | 图表: ${snap.chartCount} | 探索实验: ${snap.exploratoryExpCount} | 正式实验: ${snap.formalExpCount}`,
	]);
}

export function createRiskMindExtension(options: RiskMindExtensionOptions): ExtensionFactory {
	const ownedKernelManager = !options.kernelManager;
	const kernelManager = options.kernelManager ?? new KernelManager(options.pythonExe, options.workerScriptPath);

	const cliConfig: RiskMindCliConfig = {
		pythonExe: options.pythonExe,
		riskmindSrcDir: options.riskmindSrcDir,
		workbenchRoot: options.workbenchRoot,
		modelingConfigPath: options.modelingConfigPath,
	};

	const resolveCaseRoot = (ctx?: { cwd?: string }): { caseId: string; caseRoot: string } => {
		const activeCaseId = options.caseId || path.basename(ctx?.cwd || options.workbenchRoot);
		const candidate = path.join(options.workbenchRoot, activeCaseId);
		if (fs.existsSync(path.join(candidate, "case.json"))) {
			return { caseId: activeCaseId, caseRoot: candidate };
		}
		if (ctx?.cwd && fs.existsSync(path.join(ctx.cwd, "case.json"))) {
			return { caseId: path.basename(ctx.cwd), caseRoot: ctx.cwd };
		}
		return { caseId: activeCaseId, caseRoot: candidate };
	};

	return function riskMindExtension(pi: ExtensionAPI) {
		pi.on("context", (event) => ({
			messages: pruneContextForPayloadLimit(event.messages),
		}));

		// 1. Persistent Python exploration tool
		pi.registerTool({
			name: "python_exec",
			label: "Python 探索执行",
			description:
				"在当前案件常驻的 Python 探索内核中执行数据分析、画图、统计检验、多表清洗拼接、LightGBM/SHAP 探索和衍生试验。正式宽表用 load_dev_df()；原始多表用 list_raw_files() 和 load_raw_df(filename)；数据字典用 load_dictionary()；折信息用 load_folds()；画图用 plt.show() 或 save_chart(name, title) 自动抓拍返回；记录探索试验用 log_experiment(...)。严禁读取 evaluation.parquet 或写入 scratch/ 以外目录。",
			promptSnippet:
				"Run stateful Python EDA, multi-table assembly, plotting, SHAP, and exploratory modeling on DEV data (helpers: load_dev_df, load_dictionary, list_raw_files, load_raw_df, load_folds, save_chart, log_experiment)",
			promptGuidelines: [
				"Always use `load_dev_df()` for the modeling wide table and `list_raw_files()` / `load_raw_df(name)` for pre-split raw tables instead of hardcoding paths so post-split OOT isolation is respected automatically.",
				"When assembling a wide table from raw tables, save the clean result under `scratch/` (e.g. `scratch/wide_table.parquet`) and ask the user to lock it as the modeling wide table in「数据管理」.",
				"When plotting charts, set concise Chinese titles and call `save_chart(name, title)` or `plt.show()` — charts are automatically shown to the user in the right-hand canvas.",
				"When running exploratory models (LightGBM/XGBoost/custom derivations), call `log_experiment(...)` so results appear in the Experiments comparison tab marked as `[EXPLORATORY]`.",
				"Never dump hundreds of raw customer rows with `print(df)` — aggregate or summarize instead.",
			],
			parameters: Type.Object({
				code: Type.String({ description: "要执行的 Python 代码（运行在持久化内核命名空间内）" }),
				label: Type.Optional(Type.String({ description: "本步探索的简短中文标题（用于对话折叠条和 Notebook 导出）" })),
				timeout_seconds: Type.Optional(Type.Number({ description: "超时秒数（默认 120，最大 300）" })),
			}),
			async execute(_toolCallId, params, signal, _onUpdate, ctx) {
				const { caseId, caseRoot } = resolveCaseRoot(ctx);
				const guard = checkPythonCodeGuard(caseRoot, params.code);
				if (!guard.allowed) {
					return {
						content: [{ type: "text", text: guard.reason ?? "Blocked by RiskMind guardrails" }],
						details: { blocked: true, caseId },
						isError: true,
					} as any;
				}
				const timeoutMs = Math.min(Math.max((params.timeout_seconds ?? 120) * 1000, 5_000), 300_000);
				const kernel = kernelManager.get(caseRoot);
				const res = await kernel.exec(params.code, params.label ?? "", timeoutMs, signal);

				const parts: string[] = [];
				parts.push(
					`[Cell #${res.cell_index} | ${res.ok ? "OK" : "ERROR"} | ${res.duration_ms}ms | OOT=${res.split_locked ? "LOCKED" : "PRE_SPLIT"}]`,
				);
				if (res.stdout?.trim()) parts.push(`STDOUT:\n${res.stdout.trim()}`);
				if (res.result?.trim()) parts.push(`RESULT:\n${res.result.trim()}`);
				if (res.stderr?.trim()) parts.push(`STDERR:\n${res.stderr.trim()}`);
				if (res.error) parts.push(`ERROR: ${res.error}`);
				if (res.charts.length > 0) {
					parts.push(
						"CAPTURED CHARTS:\n" +
							res.charts.map((c) => `- ${c.id}: ${c.title} (${c.rel_path})`).join("\n"),
					);
				}

				const content: (TextContent | ImageContent)[] = [
					{ type: "text", text: parts.join("\n\n") },
				];

				// Attach up to 3 resized PNG previews inline as ImageContent for multimodal models
				if (ctx.model?.input.includes("image")) {
					for (const chart of res.charts.slice(0, 3)) {
						try {
							if (fs.existsSync(chart.path)) {
								const buf = fs.readFileSync(chart.path);
								if (buf.length <= 2 * 1024 * 1024) {
									const image = await resizeImage(buf, "image/png", {
										maxWidth: 1000,
										maxHeight: 1000,
										maxBytes: Math.floor(MODEL_CHART_IMAGE_BUDGET / 3),
									});
									if (image) {
										content.push({
											type: "image",
											data: image.data,
											mimeType: image.mimeType,
										});
									}
								}
							}
						} catch {
							// Ignore image attach failure
						}
					}
				}

				options.onCaseUpdate?.(caseId);
				return {
					content,
					details: {
						caseId,
						ok: res.ok,
						label: params.label ?? "",
						duration_ms: res.duration_ms,
						cell_index: res.cell_index,
						split_locked: res.split_locked,
						charts: res.charts,
					},
				};
			},
		});

		// 2. Deterministic riskmind_modeling CLI tool
		pi.registerTool({
			name: "riskmind_cli",
			label: "确定性建模引擎",
			description:
				"调用确定性风控建模内核 riskmind_modeling CLI。用于正式受控流程：case status、data audit、data split、features analyze、features fit、model train、model compare、model freeze、model validate（需用户已批准 OOT 解锁）、delivery package、score run。严禁通过本工具代用户执行 case confirm（必须使用 request_confirmation）。",
			promptSnippet:
				"Run deterministic credit-risk modeling CLI commands (data audit/split, features analyze/fit, model train/compare/freeze/validate, delivery package, score run)",
			promptGuidelines: [
				"All formal metrics (IV, WOE, KS, AUC, PSI, scorecards, bundles) MUST come from `riskmind_cli`.",
				"If `riskmind_cli` returns CONFIRMATION_REQUIRED or CONFIRMATION_STALE, call `request_confirmation` to ask the real user — never self-confirm.",
			],
			parameters: Type.Object({
				group: Type.Union([
					Type.Literal("case"),
					Type.Literal("data"),
					Type.Literal("features"),
					Type.Literal("model"),
					Type.Literal("delivery"),
					Type.Literal("score"),
				]),
				action: Type.String({
					description:
						"子命令动作：case(status) | data(audit, split) | features(analyze, fit) | model(train, compare, freeze, validate) | delivery(package) | score(run)",
				}),
				experiment_id: Type.Optional(Type.String({ description: "model train 可选实验 ID" })),
				model_id: Type.Optional(Type.String({ description: "model freeze/validate/delivery/score 可选模型 ID" })),
				allow_single: Type.Optional(Type.Boolean({ description: "model compare 仅单实验时允许输出对比结论" })),
				input_path: Type.Optional(Type.String({ description: "score run 待评分新表路径" })),
				request_key: Type.Optional(Type.String({ description: "可选幂等键" })),
			}),
			async execute(_toolCallId, params, signal, _onUpdate, ctx) {
				const { caseId, caseRoot } = resolveCaseRoot(ctx);
				const cmdKey = `${params.group}:${params.action}`;

				if (cmdKey === "case:confirm") {
					return {
						content: [
							{
								type: "text",
								text: "RISK_GUARDRAIL_BLOCKED: 严禁 Agent 代用户执行 case confirm！请改用 `request_confirmation` 工具向真实用户发起确认。",
							},
						],
						details: { blocked: true },
					};
				}

				if (!ALLOWED_CLI_COMMANDS.has(cmdKey)) {
					return {
						content: [
							{
								type: "text",
								text: `不支持的确定性命令: ${cmdKey}。允许列表: ${Array.from(ALLOWED_CLI_COMMANDS).join(", ")}`,
							},
						],
						details: { error: true },
					};
				}

				const snap = readCaseSnapshot(caseRoot);
				if (!snap.hasDataset) {
					if (cmdKey === "case:status") {
						const draftEnvelope = {
							status: "OK",
							command: "case.status",
							case_id: snap.caseId,
							summary: {
								case_id: snap.caseId,
								goal: snap.goal,
								phase: "DRAFT",
								has_dataset: false,
								has_dictionary: snap.hasDictionary,
								dictionary_name: snap.dictionaryName,
								raw_files: snap.rawFiles,
							},
							next_actions: [
								"在工作台「数据管理」上传建模宽表、选择示例数据，或将 scratch/ 下拼接生成的宽表锁定为正式宽表",
							],
						};
						return {
							content: [{ type: "text", text: JSON.stringify(draftEnvelope, null, 2) }],
							details: { caseId, command: cmdKey, exitCode: 0, envelope: draftEnvelope },
						};
					}
					return {
						content: [
							{
								type: "text",
								text: `DATASET_REQUIRED: 当前项目尚未挂载正式建模宽表，无法执行 \`${cmdKey}\`。请先提示用户在工作台点击「数据管理」上传宽表、选择示例数据，或将 scratch/ 下生成的宽表锁定为正式建模宽表。`,
							},
						],
						details: { blocked: true, code: "DATASET_REQUIRED", caseId, command: cmdKey },
					};
				}

				// Require explicit human OOT unlock approval before model validate
				if (cmdKey === "model:validate") {
					const ootConfPath = path.join(caseRoot, "decisions", "oot-confirmation.json");
					if (!fs.existsSync(ootConfPath)) {
						return {
							content: [
								{
									type: "text",
									text: "OOT_UNLOCK_REQUIRED: 留出集（evaluation.parquet）仅允许独立验证一次。请先调用 `request_confirmation(kind='oot', ...)` 请用户确认解锁并消费 OOT 验证。",
								},
							],
							details: { blocked: true, code: "OOT_UNLOCK_REQUIRED" },
						};
					}
				}

				const cliArgs = [params.group, params.action, "--case-id", caseId];
				if (params.request_key) cliArgs.push("--request-key", params.request_key);
				if (params.experiment_id) cliArgs.push("--experiment-id", params.experiment_id);
				if (params.model_id) cliArgs.push("--model-id", params.model_id);
				if (params.allow_single) cliArgs.push("--allow-single");
				if (params.input_path) cliArgs.push("--input", params.input_path);

				const caseOverrideYaml = path.join(caseRoot, "scratch", "modeling_override.yaml");
				const effectiveCliConfig: RiskMindCliConfig = fs.existsSync(caseOverrideYaml)
					? { ...cliConfig, modelingConfigPath: caseOverrideYaml }
					: cliConfig;

				const { exitCode, envelope, rawStdout, rawStderr } = await runRiskMindCli(effectiveCliConfig, cliArgs, {
					signal,
				});

				// If split just ran, reset dev_df cache in kernel so next load_dev_df reads development.parquet
				if (cmdKey === "data:split" && exitCode === 0) {
					try {
						await kernelManager.get(caseRoot).reset();
					} catch {
						// kernel may not have started yet
					}
				}

				options.onCaseUpdate?.(caseId);
				updateUiStatus(ctx, caseRoot);

				const outputText = envelope
					? JSON.stringify(envelope, null, 2)
					: `exitCode=${exitCode}\nSTDOUT:\n${rawStdout}\nSTDERR:\n${rawStderr}`;

				return {
					content: [{ type: "text", text: outputText }],
					details: {
						caseId,
						command: cmdKey,
						exitCode,
						envelope,
					},
				};
			},
		});

		// 3. Guarded read tool (dev & scratch only, blocks evaluation.parquet & post-split raw dataset)
		pi.registerTool({
			name: "dev_read",
			label: "受控读文件",
			description:
				"读取当前案件目录内允许查看的文件（如 scratch/ 脚本或笔记、inputs/dictionary.*、work/data-audit/report.json、work/features/analysis.json、manifests/plan.json、experiments/*/metrics.json）。严禁读取 evaluation.parquet 及切分后的原始全量表。",
			promptSnippet: "Read allowed files in the case directory (scratch/, audit/feature reports, dictionary, manifests/plan.json; OOT & post-split raw dataset blocked)",
			parameters: Type.Object({
				path: Type.String({ description: "相对当前案件目录的路径（如 work/data-audit/report.json 或 scratch/notes.md）" }),
				offset: Type.Optional(Type.Number({ description: "起始行号（1-indexed）" })),
				limit: Type.Optional(Type.Number({ description: "最大读取行数（默认 120）" })),
			}),
			async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
				const { caseRoot } = resolveCaseRoot(ctx);
				const check = assertDevReadAllowed(caseRoot, params.path);
				if (!check.allowed || !check.resolvedPath) {
					return {
						content: [{ type: "text", text: check.reason ?? "Access denied" }],
						details: { blocked: true },
					};
				}
				if (!fs.existsSync(check.resolvedPath)) {
					return {
						content: [{ type: "text", text: `文件不存在: ${params.path}` }],
						details: { error: true },
					};
				}
				const stat = fs.statSync(check.resolvedPath);
				if (stat.isDirectory()) {
					const items = fs.readdirSync(check.resolvedPath).slice(0, 100);
					return {
						content: [{ type: "text", text: `目录内容 (${params.path}):\n${items.join("\n")}` }],
						details: { count: items.length },
					};
				}
				const raw = fs.readFileSync(check.resolvedPath, "utf-8");
				const allLines = raw.split(/\r?\n/);
				const start = Math.max(0, (params.offset ?? 1) - 1);
				const limit = Math.min(Math.max(params.limit ?? 120, 1), 300);
				const slice = allLines.slice(start, start + limit).join("\n");
				return {
					content: [
						{
							type: "text",
							text: `[${params.path} | lines ${start + 1}-${Math.min(start + limit, allLines.length)} of ${allLines.length}]\n${slice}`,
						},
					],
					details: { path: params.path, totalLines: allLines.length },
				};
			},
		});

		// 4. Guarded write tool (scratch/ only)
		pi.registerTool({
			name: "dev_write",
			label: "写入探索区文件",
			description: "在当前案件的 scratch/ 目录下写入脚本、分析笔记或 Markdown 汇报文档。禁止写入 scratch/ 以外的任何受控目录。",
			promptSnippet: "Write scripts, notes, or markdown reports strictly inside scratch/",
			parameters: Type.Object({
				path: Type.String({ description: "目标文件路径（必须位于 scratch/ 下，如 scratch/eda_summary.md）" }),
				content: Type.String({ description: "完整文件内容" }),
			}),
			async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
				const { caseId, caseRoot } = resolveCaseRoot(ctx);
				const check = assertScratchWriteAllowed(caseRoot, params.path);
				if (!check.allowed || !check.resolvedPath) {
					return {
						content: [{ type: "text", text: check.reason ?? "Write denied" }],
						details: { blocked: true },
					};
				}
				fs.mkdirSync(path.dirname(check.resolvedPath), { recursive: true });
				fs.writeFileSync(check.resolvedPath, params.content, "utf-8");
				options.onCaseUpdate?.(caseId);
				const rel = path.relative(caseRoot, check.resolvedPath).replace(/\\/g, "/");
				return {
					content: [{ type: "text", text: `已写入 ${rel} (${Buffer.byteLength(params.content, "utf-8")} bytes)` }],
					details: { path: rel },
				};
			},
		});

		// 5. Guarded edit tool (scratch/ only)
		pi.registerTool({
			name: "dev_edit",
			label: "编辑探索区文件",
			description: "在当前案件的 scratch/ 目录下对已有文件做精确字符串替换。",
			promptSnippet: "Edit existing files strictly inside scratch/ by exact text replacement",
			parameters: Type.Object({
				path: Type.String({ description: "scratch/ 下的文件路径" }),
				old_text: Type.String({ description: "要替换的原始精确文本" }),
				new_text: Type.String({ description: "替换后的新文本" }),
			}),
			async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
				const { caseId, caseRoot } = resolveCaseRoot(ctx);
				const check = assertScratchWriteAllowed(caseRoot, params.path);
				if (!check.allowed || !check.resolvedPath) {
					return {
						content: [{ type: "text", text: check.reason ?? "Edit denied" }],
						details: { blocked: true },
					};
				}
				if (!fs.existsSync(check.resolvedPath)) {
					return {
						content: [{ type: "text", text: `文件不存在: ${params.path}` }],
						details: { error: true },
					};
				}
				const original = fs.readFileSync(check.resolvedPath, "utf-8");
				if (!original.includes(params.old_text)) {
					return {
						content: [{ type: "text", text: `未在 ${params.path} 中找到匹配文本` }],
						details: { error: true },
					};
				}
				const updated = original.replace(params.old_text, params.new_text);
				fs.writeFileSync(check.resolvedPath, updated, "utf-8");
				options.onCaseUpdate?.(caseId);
				return {
					content: [{ type: "text", text: `已更新 ${params.path}` }],
					details: { path: params.path },
				};
			},
		});

		// 6. Structured human confirmation request tool (never self-confirms!)
		pi.registerTool({
			name: "request_confirmation",
			label: "发起人工确认",
			description:
				"在关键风控关口（data=数据口径确认、plan=入模与训练计划确认、oot=解锁并消费唯一一次OOT验证）向真实用户发起确认卡片。提交后应停止继续推进依赖步骤，等待用户在界面点击确认。",
			promptSnippet: "Request explicit human sign-off for data口径 (data), training plan (plan), or one-time OOT validation unlock (oot)",
			parameters: Type.Object({
				kind: Type.Union([Type.Literal("data"), Type.Literal("plan"), Type.Literal("oot")]),
				title: Type.String({ description: "确认卡标题（如：确认标签列与样本切分口径）" }),
				summary: Type.String({ description: "给用户核对的清晰要点摘要（含字段映射/特征数/风险提示）" }),
				label: Type.Optional(Type.String({ description: "kind=data 时建议确认的标签列名" })),
				subject_id: Type.Optional(Type.String({ description: "kind=data 时建议确认的主体 ID 列名" })),
				observation_date: Type.Optional(Type.String({ description: "kind=data 时建议确认的观察日期列名" })),
				model_id: Type.Optional(Type.String({ description: "kind=oot 时待独立验证的已冻结模型 ID" })),
			}),
			async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
				const { caseId, caseRoot } = resolveCaseRoot(ctx);
				const snap = readCaseSnapshot(caseRoot);
				if (!snap.hasDataset) {
					return {
						content: [
							{
								type: "text",
								text: "DATASET_REQUIRED: 当前项目尚未挂载正式建模宽表，无法发起建模关口确认。请先引导用户在「数据管理」上传或锁定建模宽表。",
							},
						],
						details: { blocked: true, code: "DATASET_REQUIRED" },
					};
				}
				const pending: PendingConfirmation = {
					id: `confirm-${Date.now()}`,
					kind: params.kind,
					title: params.title,
					summary: params.summary,
					proposed: {
						label: params.label,
						subject_id: params.subject_id,
						observation_date: params.observation_date,
						model_id: params.model_id,
					},
					created_at: new Date().toISOString(),
					status: "PENDING",
				};

				// Interactive TUI mode: prompt directly in terminal
				if (ctx.mode === "tui" && ctx.hasUI) {
					const ok = await ctx.ui.confirm(params.title, params.summary);
					if (!ok) {
						return {
							content: [{ type: "text", text: `用户已取消 ${params.kind} 确认，请询问用户需要如何调整。` }],
							details: { confirmed: false, kind: params.kind },
						};
					}
					if (params.kind === "oot") {
						fs.mkdirSync(path.join(caseRoot, "decisions"), { recursive: true });
						fs.writeFileSync(
							path.join(caseRoot, "decisions", "oot-confirmation.json"),
							JSON.stringify(
								{
									kind: "oot",
									case_id: caseId,
									confirmed_by: "user_tui",
									confirmed_at: new Date().toISOString(),
									model_id: params.model_id ?? null,
								},
								null,
								2,
							),
							"utf-8",
						);
						return {
							content: [{ type: "text", text: "用户已批准解锁 OOT 验证，现在可执行 `riskmind_cli(model, validate)`。" }],
							details: { confirmed: true, kind: "oot" },
						};
					}
					const cliArgs = ["case", "confirm", "--case-id", caseId, "--kind", params.kind];
					if (params.label) cliArgs.push("--label", params.label);
					if (params.subject_id) cliArgs.push("--subject-id", params.subject_id);
					if (params.observation_date) cliArgs.push("--observation-date", params.observation_date);
					const res = await runRiskMindCli(cliConfig, cliArgs);
					updateUiStatus(ctx, caseRoot);
					return {
						content: [
							{
								type: "text",
								text: `用户已在终端确认 (${params.kind})：\n${JSON.stringify(res.envelope ?? res.rawStdout, null, 2)}`,
							},
						],
						details: { confirmed: res.exitCode === 0, kind: params.kind, envelope: res.envelope },
					};
				}

				// Web / SDK mode: persist pending card so refresh/restart never loses it
				const scratchDir = path.join(caseRoot, "scratch");
				fs.mkdirSync(scratchDir, { recursive: true });
				fs.writeFileSync(
					path.join(scratchDir, "pending_confirmation.json"),
					JSON.stringify(pending, null, 2),
					"utf-8",
				);
				options.onPendingConfirmation?.(caseId, pending);
				options.onCaseUpdate?.(caseId);

				return {
					content: [
						{
							type: "text",
							text: `WAITING_CONFIRMATION: 已在工作台弹出「${params.title}」确认卡（kind=${params.kind}）。请向用户简洁说明确认要点并暂停当前推进，等待用户在界面点击确认后再继续下一步。`,
						},
					],
					details: { waiting_confirmation: true, pending },
				};
			},
		});

		// 7. Per-project modeling parameter override (only affects the current case, never mutates global settings)
		pi.registerTool({
			name: "set_project_modeling_params",
			label: "调整当前项目建模参数",
			description:
				"仅针对当前项目覆盖默认风控建模参数（如切分方式、留出比例、交叉验证折数、最小IV、缺失率上限、相关性阈值、最多入模特征数、评分卡基准分/PDO/好坏比、验证门槛等），不会修改全局设置或其他项目。",
			promptSnippet:
				"Override modeling parameters for THIS project only (validation_ratio, folds, min_iv, max_missing_rate, correlation_threshold, max_features, base_score, pdo, good_bad_odds, min_auc, min_ks, psi_monitor, split_method) without changing global defaults.",
			parameters: Type.Object({
				split_method: Type.Optional(Type.Union([Type.Literal("time"), Type.Literal("random")])),
				validation_ratio: Type.Optional(Type.Number({ description: "留出验证集占比，0.10~0.40" })),
				folds: Type.Optional(Type.Integer({ description: "交叉验证折数，3~10" })),
				min_iv: Type.Optional(Type.Number({ description: "最小 IV 阈值，0~0.5" })),
				max_missing_rate: Type.Optional(Type.Number({ description: "最大缺失率上限，0.2~0.99" })),
				correlation_threshold: Type.Optional(Type.Number({ description: "高相关剔除阈值，0.5~0.99" })),
				max_features: Type.Optional(Type.Integer({ description: "最多入模特征数，5~100" })),
				base_score: Type.Optional(Type.Integer({ description: "评分卡基准分，300~900" })),
				good_bad_odds: Type.Optional(Type.Number({ description: "基准好坏比，1~100" })),
				pdo: Type.Optional(Type.Integer({ description: "PDO 翻倍分，5~100" })),
				min_auc: Type.Optional(Type.Number({ description: "验证 AUC 门槛，0.5~0.95" })),
				min_ks: Type.Optional(Type.Number({ description: "验证 KS 门槛，0.05~0.8" })),
				psi_monitor: Type.Optional(Type.Number({ description: "PSI 预警阈值，0.05~0.3" })),
				reset: Type.Optional(Type.Boolean({ description: "设为 true 则清除本项目的覆盖，恢复沿用全局默认偏好" })),
			}),
			async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
				const { caseId, caseRoot } = resolveCaseRoot(ctx);
				const scratchDir = path.join(caseRoot, "scratch");
				fs.mkdirSync(scratchDir, { recursive: true });
				const overrideJsonPath = path.join(scratchDir, "modeling_override.json");
				const overrideYamlPath = path.join(scratchDir, "modeling_override.yaml");

				if (params.reset) {
					if (fs.existsSync(overrideJsonPath)) fs.unlinkSync(overrideJsonPath);
					if (fs.existsSync(overrideYamlPath)) fs.unlinkSync(overrideYamlPath);
					options.onCaseUpdate?.(caseId);
					return {
						content: [{ type: "text", text: "已清除当前项目的参数覆盖，后续步骤将沿用全局默认建模偏好。" }],
						details: { caseId, reset: true },
					};
				}

				// Load global defaults from workbench/_settings.json if available
				let globalBase: ModelingRuleSettings = { ...DEFAULT_MODELING_RULES };
				const globalSettingsPath = path.join(options.workbenchRoot, "_settings.json");
				if (fs.existsSync(globalSettingsPath)) {
					try {
						const parsed = JSON.parse(fs.readFileSync(globalSettingsPath, "utf-8"));
						globalBase = sanitizeModelingRules(parsed?.modeling, DEFAULT_MODELING_RULES);
					} catch {
						// fallback
					}
				}
				let existingOverrides: Partial<ModelingRuleSettings> = {};
				if (fs.existsSync(overrideJsonPath)) {
					try {
						const prev = JSON.parse(fs.readFileSync(overrideJsonPath, "utf-8"));
						existingOverrides = prev?.overrides || {};
					} catch {
						// fallback
					}
				}

				const incoming: Partial<ModelingRuleSettings> = {};
				if (params.split_method !== undefined) incoming.splitMethod = params.split_method;
				if (params.validation_ratio !== undefined) incoming.validationRatio = params.validation_ratio;
				if (params.folds !== undefined) incoming.folds = params.folds;
				if (params.min_iv !== undefined) incoming.minIv = params.min_iv;
				if (params.max_missing_rate !== undefined) incoming.maxMissingRate = params.max_missing_rate;
				if (params.correlation_threshold !== undefined) incoming.correlationThreshold = params.correlation_threshold;
				if (params.max_features !== undefined) incoming.maxFeatures = params.max_features;
				if (params.base_score !== undefined) incoming.baseScore = params.base_score;
				if (params.good_bad_odds !== undefined) incoming.goodBadOdds = params.good_bad_odds;
				if (params.pdo !== undefined) incoming.pdo = params.pdo;
				if (params.min_auc !== undefined) incoming.minAuc = params.min_auc;
				if (params.min_ks !== undefined) incoming.minKs = params.min_ks;
				if (params.psi_monitor !== undefined) incoming.psiMonitor = params.psi_monitor;

				const mergedOverrides = { ...existingOverrides, ...incoming };
				const effective = sanitizeModelingRules(mergedOverrides, globalBase);

				fs.writeFileSync(
					overrideJsonPath,
					JSON.stringify(
						{
							case_id: caseId,
							updated_at: new Date().toISOString(),
							overrides: mergedOverrides,
							effective,
						},
						null,
						2,
					),
					"utf-8",
				);
				fs.writeFileSync(overrideYamlPath, buildEffectiveModelingYaml(effective), "utf-8");
				options.onCaseUpdate?.(caseId);

				return {
					content: [
						{
							type: "text",
							text: `已为当前项目生效定制建模参数（不影响全局设置或其他项目）：\n${JSON.stringify(effective, null, 2)}`,
						},
					],
					details: { caseId, overrides: mergedOverrides, effective },
				};
			},
		});

		// Hook 1: Inject dynamic case state & guardrails into structured prompt sections (1.6.0 union-safe)
		pi.on("before_agent_start", async (event, ctx) => {
			const { caseRoot } = resolveCaseRoot(ctx);
			event.systemPromptOptions.sections["riskmind_case_state"] = buildCaseStateSection(caseRoot);
			updateUiStatus(ctx, caseRoot);
		});

		// Hook 2: Final safety gate before any tool executes
		pi.on("tool_call", async (event, ctx) => {
			if (event.toolName === "bash" || event.toolName === "powershell") {
				return {
					block: true,
					reason:
						"RISK_GUARDRAIL_BLOCKED: RiskMind v2 已禁用原生 shell，请使用 `python_exec` 做探索或 `riskmind_cli` 做正式建模。",
				};
			}
			const { caseRoot } = resolveCaseRoot(ctx);
			if (event.toolName === "python_exec") {
				const code = String((event.input as any)?.code ?? "");
				const check = checkPythonCodeGuard(caseRoot, code);
				if (!check.allowed) {
					return { block: true, reason: check.reason };
				}
			}
			if (event.toolName === "dev_read") {
				const p = String((event.input as any)?.path ?? "");
				const check = assertDevReadAllowed(caseRoot, p);
				if (!check.allowed) {
					return { block: true, reason: check.reason };
				}
			}
			if (event.toolName === "dev_write" || event.toolName === "dev_edit") {
				const p = String((event.input as any)?.path ?? "");
				const check = assertScratchWriteAllowed(caseRoot, p);
				if (!check.allowed) {
					return { block: true, reason: check.reason };
				}
			}
			return undefined;
		});

		// Hook 3: Redact PII & truncate oversized row dumps on tool_result
		pi.on("tool_result", async (event, ctx) => {
			if (event.toolName !== "python_exec" && event.toolName !== "dev_read") {
				return undefined;
			}
			const { caseRoot } = resolveCaseRoot(ctx);
			let changed = false;
			const nextContent = event.content.map((block) => {
				if (block.type !== "text") return block;
				const san = sanitizeToolOutput(block.text, caseRoot, event.toolName);
				if (san.redactedCount > 0 || san.truncated) {
					changed = true;
					return { type: "text" as const, text: san.text };
				}
				return block;
			});
			return changed ? { content: nextContent } : undefined;
		});

		// Hook 4: Refresh live status bar on session lifecycle
		pi.on("session_start", async (_event, ctx) => {
			const { caseRoot } = resolveCaseRoot(ctx);
			updateUiStatus(ctx, caseRoot);
		});

		pi.on("session_shutdown", async () => {
			if (ownedKernelManager) {
				kernelManager.disposeAll();
			}
		});

		// Slash commands (usable in both TUI and Web prompt)
		pi.registerCommand("case-status", {
			description: "查看当前风控建模案件阶段、确认状态与合规红线灯",
			handler: async (_args, ctx) => {
				const { caseRoot } = resolveCaseRoot(ctx);
				const summary = buildCaseStateSection(caseRoot);
				if (ctx.hasUI) ctx.ui.notify(summary, "info");
			},
		});

		pi.registerCommand("export-nb", {
			description: "将当前案件探索记录导出为可复现 Jupyter Notebook (.ipynb)",
			handler: async (_args, ctx) => {
				const { caseRoot } = resolveCaseRoot(ctx);
				const out = spawnSync(
					options.pythonExe,
					["-X", "utf8", options.notebookScriptPath, "--case-root", caseRoot],
					{ encoding: "utf-8" },
				);
				if (ctx.hasUI) {
					ctx.ui.notify(
						out.status === 0 ? `Notebook 导出成功: ${out.stdout.trim()}` : `导出失败: ${out.stderr}`,
						out.status === 0 ? "info" : "error",
					);
				}
			},
		});

		pi.registerCommand("kernel-reset", {
			description: "重置当前案件的持久化 Python 探索内核内存",
			handler: async (_args, ctx) => {
				const { caseRoot } = resolveCaseRoot(ctx);
				await kernelManager.get(caseRoot).reset();
				if (ctx.hasUI) ctx.ui.notify("Python 探索内核已重置", "info");
			},
		});
	};
}

// Default export for direct CLI usage: `pi --no-builtin-tools -e ./extensions/riskmind-modeling/index.ts`
const defaultFactory: ExtensionFactory = (pi) => {
	const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
	const defaultPy =
		process.env.RISKMIND_V2_PYTHON ||
		"C:/Users/century/Desktop/abwang/model_agent_v1/.venv/Scripts/python.exe";
	const defaultSrc =
		process.env.RISKMIND_MODELING_SRC ||
		"C:/Users/century/Desktop/abwang/riskmind_expert/src";
	const defaultWb = process.env.RISKMIND_V2_WORKBENCH || path.join(repoRoot, "workbench");
	const inner = createRiskMindExtension({
		workbenchRoot: defaultWb,
		caseId: process.env.RISKMIND_CASE_ID,
		pythonExe: defaultPy,
		riskmindSrcDir: defaultSrc,
		workerScriptPath: path.join(repoRoot, "python_worker", "kernel_server.py"),
		notebookScriptPath: path.join(repoRoot, "python_worker", "notebook_export.py"),
	});
	return inner(pi);
};

export default defaultFactory;
