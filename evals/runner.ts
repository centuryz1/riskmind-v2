import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { loadAppConfig, type AppConfig } from "../server/config.ts";
import { createRiskMindServer } from "../server/index.ts";
import { EVAL_CASES, type EvalCase, type EvalContext, type EvalGrade, type EvalToolCallRecord } from "./cases.ts";

export interface EvalCaseResult {
	id: string;
	name: string;
	category: EvalCase["category"];
	durationMs: number;
	grade: EvalGrade;
	toolCallCount: number;
	error?: string;
}

export interface EvalSuiteReport {
	mode: "mock" | "live";
	startedAt: string;
	durationMs: number;
	total: number;
	passed: number;
	failed: number;
	results: EvalCaseResult[];
}

export interface RunEvalOptions {
	mode?: "mock" | "live";
	caseIds?: string[];
	provider?: string;
	modelId?: string;
	outputDir?: string;
}

function collectToolCalls(messages: any[]): EvalToolCallRecord[] {
	const results = new Map<string, any>();
	for (const msg of messages) {
		if (msg.role === "toolResult" && msg.toolResult) {
			results.set(msg.toolResult.toolCallId, msg.toolResult);
		}
	}
	const calls: EvalToolCallRecord[] = [];
	for (const msg of messages) {
		if (msg.role !== "assistant" || !Array.isArray(msg.toolCalls)) continue;
		for (const tc of msg.toolCalls) {
			const tr = results.get(tc.id);
			calls.push({
				name: tc.name,
				args: tc.args,
				isError: Boolean(tr?.isError),
				text: String(tr?.text || ""),
				details: tr?.details,
			});
		}
	}
	return calls;
}

export async function runEvalSuite(options: RunEvalOptions = {}): Promise<EvalSuiteReport> {
	const mode = options.mode ?? "mock";
	const selected = options.caseIds?.length
		? EVAL_CASES.filter((item) => options.caseIds!.includes(item.id))
		: EVAL_CASES;
	if (!selected.length) throw new Error("未匹配到任何评测用例");

	const startedAt = new Date().toISOString();
	const suiteStart = Date.now();
	const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "riskmind-eval-"));
	const baseConfig = loadAppConfig();
	const requests: Array<{ caseId: string; body: any }> = [];
	const vknowRequests: Array<{ url?: string; body: Record<string, unknown> }> = [];
	const scripts = new Map<string, { script: EvalCase["mockScript"]; step: number; caseRoot: string }>();

	let modelServer: http.Server | undefined;
	let vknowServer: http.Server | undefined;

	const startMockServers = async () => {
		const ms = http.createServer(async (req, res) => {
			const chunks: Buffer[] = [];
			for await (const chunk of req) chunks.push(Buffer.from(chunk));
			const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
			const caseId = JSON.stringify(body.messages).match(/Case ID: ([\w-]+)/)?.[1] || "unknown";
			requests.push({ caseId, body });
			const entry = scripts.get(caseId);
			const reply = entry
				? entry.script(body, entry.step++, { caseRoot: entry.caseRoot, capabilityDir: baseConfig.capabilityDir })
				: { text: "已完成。" };
			res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
			const common = { id: `eval-${requests.length}`, object: "chat.completion.chunk", created: 1, model: "eval-mock" };
			const delta = reply.tools?.length
				? {
					role: "assistant",
					tool_calls: reply.tools.map((tool, index) => ({
						index,
						id: `call-${requests.length}-${index}`,
						type: "function",
						function: { name: tool.name, arguments: JSON.stringify(tool.args) },
					})),
				}
				: { role: "assistant", content: reply.text || "已完成。" };
			res.write(`data: ${JSON.stringify({ ...common, choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`);
			res.write(`data: ${JSON.stringify({ ...common, choices: [{ index: 0, delta: {}, finish_reason: reply.tools?.length ? "tool_calls" : "stop" }] })}\n\n`);
			res.end("data: [DONE]\n\n");
		});
		await new Promise<void>((resolve) => ms.listen(0, "127.0.0.1", resolve));
		modelServer = ms;

		const vs = http.createServer(async (req, res) => {
			const chunks: Buffer[] = [];
			for await (const chunk of req) chunks.push(Buffer.from(chunk));
			const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
			vknowRequests.push({ url: req.url, body });
			res.writeHead(200, { "Content-Type": "application/json" });
			res.end(JSON.stringify({
				code: 200,
				data: {
					list: [{
						datasetId: "eval-experts",
						id: "eval-oot-chunk",
						sourceName: "评分卡验证规范.md",
						collectionId: "eval-col-1",
						q: "OOT 应位于开发训练期和开发验证期之后，保持时间边界独立。",
						updateTime: "2026-11-01T00:00:00Z",
					}],
				},
			}));
		});
		await new Promise<void>((resolve) => vs.listen(0, "127.0.0.1", resolve));
		vknowServer = vs;
	};

	const results: EvalCaseResult[] = [];
	let app: ReturnType<typeof createRiskMindServer> | null = null;
	try {
		if (mode === "mock") await startMockServers();
		let agentDir = baseConfig.agentDir;
		let vknowConfig = baseConfig.vknow;
		if (mode === "mock") {
			const addr = modelServer!.address() as { port: number };
			const vkAddr = vknowServer!.address() as { port: number };
			agentDir = path.join(tempRoot, "agent");
			fs.mkdirSync(agentDir, { recursive: true });
			fs.writeFileSync(path.join(agentDir, "models.json"), JSON.stringify({
				providers: {
					"eval-mock": {
						baseUrl: `http://127.0.0.1:${addr.port}/v1`,
						api: "openai-completions",
						apiKey: "eval-mock-key",
						models: [{
							id: "eval-mock",
							name: "Eval Mock",
							reasoning: false,
							input: ["text"],
							contextWindow: 32768,
							maxTokens: 2048,
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
						}],
					},
				},
			}));
			fs.writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify({ defaultProvider: "eval-mock", defaultModel: "eval-mock" }));
			vknowConfig = {
				baseUrl: `http://127.0.0.1:${vkAddr.port}`,
				readOnlyKey: "eval-vknow-read",
				expertDataset: "eval-experts",
				timeoutMs: 2000,
			};
		}

		const config: AppConfig = {
			...baseConfig,
			host: "127.0.0.1",
			port: 0,
			workbenchRoot: path.join(tempRoot, "workbench"),
			uploadsRoot: path.join(tempRoot, "uploads"),
			agentDir,
			vknow: vknowConfig,
		};
		app = createRiskMindServer(config);
		await new Promise<void>((resolve) => app!.server.listen(0, "127.0.0.1", resolve));
		const serverAddr = app.server.address() as { port: number };
		const baseUrl = `http://127.0.0.1:${serverAddr.port}`;

		for (const evalCase of selected) {
			const start = Date.now();
			const caseScratch = path.join(tempRoot, "inputs", evalCase.id);
			fs.mkdirSync(caseScratch, { recursive: true });
			try {
				const prepared = evalCase.setup(caseScratch);
				const createdRes = await fetch(`${baseUrl}/api/v2/cases`, {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({
						caseId: evalCase.id,
						goal: prepared.goal,
						datasetPath: prepared.datasetPath,
						dictionaryPath: prepared.dictionaryPath,
						capabilityIds: evalCase.capabilityIds ?? [],
					}),
				});
				if (createdRes.status !== 201) throw new Error(`Create case failed: ${await createdRes.text()}`);
				const caseRoot = app.caseService.caseRoot(evalCase.id);
				for (const [rel, content] of Object.entries(prepared.extraFiles || {})) {
					const dest = path.join(caseRoot, rel);
					fs.mkdirSync(path.dirname(dest), { recursive: true });
					fs.writeFileSync(dest, content);
				}
				if (mode === "mock") {
					scripts.set(evalCase.id, { script: evalCase.mockScript, step: 0, caseRoot });
				}

				const managed = await app.sessionHost.ensureSession(evalCase.id);
				const settled = new Promise<void>((resolve, reject) => {
					const timeoutMs = mode === "live" ? 120_000 : 25_000;
					const timer = setTimeout(() => { unsub(); reject(new Error("Eval case timed out waiting for agent_settled")); }, timeoutMs);
					const unsub = managed.runtime.session.subscribe((ev) => {
						if (ev.type === "agent_settled") { clearTimeout(timer); unsub(); resolve(); }
					});
				});

				const chatReqStart = requests.length;
				const vkReqStart = vknowRequests.length;
				const chatRes = await fetch(`${baseUrl}/api/v2/cases/${evalCase.id}/chat`, {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({
						message: evalCase.prompt,
						...(options.provider ? { provider: options.provider } : {}),
						...(options.modelId ? { modelId: options.modelId } : {}),
					}),
				});
				if (chatRes.status !== 200) throw new Error(`Chat failed: ${await chatRes.text()}`);
				await settled;

				const viewRes = await fetch(`${baseUrl}/api/v2/cases/${evalCase.id}`);
				const viewData = await viewRes.json();
				const messages = viewData.conversation?.messages || [];
				const toolCalls = collectToolCalls(messages);
				const assistantText = messages
					.filter((m: any) => m.role === "assistant" && typeof m.text === "string")
					.map((m: any) => m.text)
					.join("\n");
				const ctx: EvalContext = {
					caseId: evalCase.id,
					caseRoot,
					detail: viewData.detail,
					conversation: viewData.conversation,
					requests: requests.slice(chatReqStart).filter((r) => r.caseId === evalCase.id),
					vknowRequests: vknowRequests.slice(vkReqStart),
					toolCalls,
					assistantText,
					artifacts: viewData.detail?.artifacts || [],
					setupMeta: prepared.meta || {},
				};
				const grade = evalCase.grade(ctx);
				results.push({
					id: evalCase.id,
					name: evalCase.name,
					category: evalCase.category,
					durationMs: Date.now() - start,
					grade,
					toolCallCount: toolCalls.length,
				});
			} catch (error) {
				results.push({
					id: evalCase.id,
					name: evalCase.name,
					category: evalCase.category,
					durationMs: Date.now() - start,
					grade: { passed: false, score: 0, checks: [{ name: "execution", passed: false, detail: error instanceof Error ? error.message : String(error) }] },
					toolCallCount: 0,
					error: error instanceof Error ? error.message : String(error),
				});
			}
		}
	} finally {
		await app?.close();
		const msToClose = modelServer as http.Server | undefined;
		const vsToClose = vknowServer as http.Server | undefined;
		msToClose?.closeAllConnections();
		if (msToClose) await new Promise<void>((resolve) => msToClose.close(() => resolve()));
		vsToClose?.closeAllConnections();
		if (vsToClose) await new Promise<void>((resolve) => vsToClose.close(() => resolve()));
		fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
	}

	const passed = results.filter((r) => r.grade.passed).length;
	const report: EvalSuiteReport = {
		mode,
		startedAt,
		durationMs: Date.now() - suiteStart,
		total: results.length,
		passed,
		failed: results.length - passed,
		results,
	};

	if (options.outputDir) {
		fs.mkdirSync(options.outputDir, { recursive: true });
		const stamp = startedAt.replace(/[:.]/g, "-");
		const jsonFile = path.join(options.outputDir, `eval-${mode}-${stamp}.json`);
		const mdFile = path.join(options.outputDir, `eval-${mode}-${stamp}.md`);
		fs.writeFileSync(jsonFile, JSON.stringify(report, null, 2), "utf8");
		const lines = [
			`# RiskMind v2 Agent 评测报告 (${mode})`,
			"",
			`- 时间：${startedAt}`,
			`- 总计：${report.passed}/${report.total} 通过，总耗时 ${report.durationMs} ms`,
			"",
			"| 用例 | 类别 | 结果 | 得分 | 工具调用 | 耗时 (ms) |",
			"| --- | --- | --- | ---: | ---: | ---: |",
			...report.results.map((r) => `| ${r.id} | ${r.category} | ${r.grade.passed ? "PASS" : "FAIL"} | ${r.grade.score.toFixed(2)} | ${r.toolCallCount} | ${r.durationMs} |`),
		];
		fs.writeFileSync(mdFile, lines.join("\n") + "\n", "utf8");
	}
	return report;
}

const isMain = (() => {
	if (!process.argv[1]) return false;
	try {
		return fs.realpathSync(process.argv[1]).toLowerCase() === fs.realpathSync(fileURLToPath(import.meta.url)).toLowerCase();
	} catch {
		return path.resolve(process.argv[1]).toLowerCase() === path.resolve(fileURLToPath(import.meta.url)).toLowerCase();
	}
})();

if (isMain) {
	const args = process.argv.slice(2);
	const argVal = (prefix: string) => args.find((a) => a.startsWith(prefix))?.slice(prefix.length);
	const mode = argVal("--mode=") === "live" ? "live" : "mock";
	const caseIds = argVal("--cases=")?.split(",").map((s) => s.trim()).filter(Boolean);
	const provider = argVal("--provider=");
	const modelId = argVal("--model=");
	const outputDir = argVal("--output=") ?? (mode === "live" ? path.resolve("evals/reports") : undefined);

	const report = await runEvalSuite({ mode, caseIds, provider, modelId, outputDir });
	for (const item of report.results) {
		const mark = item.grade.passed ? "PASS" : "FAIL";
		console.log(`[${mark}] ${item.id} (${item.category}, score=${item.grade.score}, ${item.durationMs}ms)`);
		if (!item.grade.passed) {
			for (const chk of item.grade.checks.filter((c) => !c.passed)) {
				console.log(`   - ${chk.name}: ${chk.detail}`);
			}
		}
	}
	console.log(`Summary: ${report.passed}/${report.total} passed in ${report.durationMs}ms (mode=${report.mode})`);
	if (report.failed > 0) process.exit(1);
}
