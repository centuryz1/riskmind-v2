import * as fs from "node:fs";
import * as path from "node:path";
import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import { formatSkillsForPrompt, resizeImage, type ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { assertWorkspaceReadAllowed, assertWorkspaceWriteAllowed, sanitizeToolOutput, realPath, isWithin } from "./guardrails.ts";
import { MODEL_CHART_IMAGE_BUDGET, pruneContextForPayloadLimit } from "./context-budget.ts";
import { KernelManager } from "./python-kernel-client.ts";

export const CAPABILITY_LOADED_ENTRY = "riskmind_capability_loaded";

const RUN_PROJECT_SCRIPT = "import runpy; runpy.run_path(str(CASE_ROOT / 'workspace/prep.py'), run_name='__main__')";

function escapeRegExp(text: string): string {
	return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function globToRegExp(rawPattern: string): RegExp {
	const normalized = rawPattern.replace(/\\/g, "/").replace(/^\.\//, "");
	let regex = "^";
	for (let i = 0; i < normalized.length; i++) {
		const ch = normalized[i];
		if (ch === "*") {
			if (normalized[i + 1] === "*") {
				if (normalized[i + 2] === "/") {
					regex += "(?:.*/)?";
					i += 2;
				} else {
					regex += ".*";
					i += 1;
				}
			} else {
				regex += "[^/]*";
			}
		} else if (ch === "?") {
			regex += "[^/]";
		} else {
			regex += escapeRegExp(ch);
		}
	}
	regex += "$";
	return new RegExp(regex);
}

function collectAllowedFiles(startPath: string, caseRoot: string, guards: { caseRoot: string; resourceRoots: string[] }): string[] {
	const results: string[] = [];
	const rootStat = fs.lstatSync(startPath, { throwIfNoEntry: false });
	if (!rootStat || rootStat.isSymbolicLink()) return results;
	if (rootStat.isFile()) {
		if (assertWorkspaceReadAllowed(guards, startPath).allowed) results.push(startPath);
		return results;
	}
	if (!rootStat.isDirectory()) return results;

	const queue = [startPath];
	while (queue.length > 0 && results.length < 4000) {
		const current = queue.shift()!;
		let entries: fs.Dirent[];
		try {
			entries = fs.readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
		} catch {
			continue;
		}
		for (const entry of entries) {
			if (entry.isSymbolicLink()) continue;
			const full = path.join(current, entry.name);
			const check = assertWorkspaceReadAllowed(guards, full);
			if (!check.allowed || !check.resolvedPath) continue;
			const relToCase = path.relative(caseRoot, check.resolvedPath).replace(/\\/g, "/").toLowerCase();
			if (relToCase === "inputs/versions" || relToCase.startsWith("inputs/versions/") || relToCase.startsWith("runtime/telemetry.db")) {
				continue;
			}
			if (entry.isDirectory()) queue.push(check.resolvedPath);
			else if (entry.isFile()) results.push(check.resolvedPath);
		}
	}
	return results;
}

export interface AgentWorkspaceOptions {
	workbenchRoot: string;
	caseId: string;
	pythonExe: string;
	workerScriptPath: string;
	notebookScriptPath: string;
	kernelManager?: KernelManager;
	resourceRoots: string[];
	capabilities?: { id: string; root: string; skillPaths: string[]; tools?: string[] }[];
	onCaseUpdate?: (caseId: string) => void;
}

export function createAgentWorkspaceExtension(options: AgentWorkspaceOptions): ExtensionFactory {
	const caseRoot = realPath(path.join(options.workbenchRoot, options.caseId));
	if (!isWithin(caseRoot, realPath(options.workbenchRoot))) throw new Error("项目目录越界");
	const guards = { caseRoot, resourceRoots: options.resourceRoots };
	const manager = options.kernelManager ?? new KernelManager(options.pythonExe, options.workerScriptPath);
	const blocked = (reason: string) => ({ content: [{ type: "text" as const, text: reason }], details: { blocked: true } as Record<string, unknown>, isError: true });
	return pi => {
		pi.on("context", (event) => ({
			messages: pruneContextForPayloadLimit(event.messages),
		}));
		pi.on("before_agent_start", event => {
			// Pi 1.6 only emits its built-in Skill section when read/bash is active.
			// This host uses a scoped reader; expose the actual loaded Skills here.
			const skills = formatSkillsForPrompt(event.systemPromptOptions.skills, "indirect");
			if (skills) event.systemPromptOptions.sections.skills = `按当前任务选择 Skill，先使用 dev_read 读取其完整说明。读取能力包的 Skill 会加载关联的只读资源与工具。\n${skills}`;

			const memCheck = assertWorkspaceReadAllowed(guards, "workspace/project-memory.md");
			if (memCheck.allowed && memCheck.resolvedPath && fs.existsSync(memCheck.resolvedPath)) {
				try {
					const lst = fs.lstatSync(memCheck.resolvedPath);
					if (!lst.isSymbolicLink() && lst.isFile() && lst.size > 0 && lst.size <= 64 * 1024) {
						const rawMem = fs.readFileSync(memCheck.resolvedPath, "utf8").trim().slice(0, 6000);
						if (rawMem) {
							const cleanMem = sanitizeToolOutput(rawMem, caseRoot, "project_memory", 6500, 120);
							event.systemPromptOptions.sections["project-memory"] = `以下为本项目记录的工作记忆（workspace/project-memory.md），继续执行前请先核对：\n${cleanMem.text}`;
						}
					}
				} catch {
					// Ignore unreadable memory file
				}
			}
		});
		pi.registerTool({
			name: "python_exec", label: "Python 执行",
			description: [
				"在当前项目的持久 Python 内核执行代码。load_table(path)、load_dictionary()、list_raw_files()、load_raw_df(name)、save_chart(name, title) 与 load_resource_script(path) 都是内核预置的全局函数，直接调用，无需 import。",
				"例如 df = load_table('inputs/dataset.csv')；使用 load_resource_script(path) 加载已启用能力的只读 Python 脚本。",
				"load_resource_script 返回字典，使用 script['函数名'](...)，无需通过 importlib 或 sys.modules 手工装载。",
				`项目脚本在当前内核中执行，例如 ${RUN_PROJECT_SCRIPT}。内核禁止启动外部子进程或运行 shell 命令。`,
				"save_chart(name, title) 或 plt.show() 自动记录图表。代码和结果写入 workspace/，临时文件写入 scratch/。输入和宿主记录只读。",
			].join("\n"),
			promptSnippet: "Execute stateful project Python code, tables, charts and enabled resource scripts",
			parameters: Type.Object({ code: Type.String(), label: Type.Optional(Type.String()), timeout_seconds: Type.Optional(Type.Number()) }),
			async execute(_id, params, signal, onUpdate, ctx) {
				const timeout = Math.min(Math.max((params.timeout_seconds ?? 120) * 1000, 1000), 300000);
				const result = await manager.get(caseRoot, options.resourceRoots).exec(params.code, params.label ?? "", timeout, signal, options.resourceRoots,
					(chart) => onUpdate?.({ content: [], details: { chart } }));
				const missingHelper = result.error?.match(/^ModuleNotFoundError: No module named '(load_table|load_dictionary|list_raw_files|load_raw_df|save_chart|load_resource_script)'$/)?.[1];
				let recoveryHint: string | undefined;
				if (missingHelper) {
					recoveryHint = `执行提示：${missingHelper} 是 Python 内核预置的全局函数。删除对应 import，直接调用 ${missingHelper}(...)。`;
				} else if (result.error?.startsWith("PermissionError: WORKSPACE_PROCESS_DENIED:")) {
					recoveryHint = `执行提示：项目内的 Python 脚本应在当前内核运行。例如 ${RUN_PROJECT_SCRIPT}，将示例路径换成目标脚本。外部命令仍不可运行。`;
				}
				const raw = [`[Cell #${result.cell_index} | ${result.ok ? "OK" : "ERROR"} | ${result.duration_ms}ms]`, recoveryHint, result.stdout, result.result, result.stderr, result.error,
					...result.charts.map(c => `${c.title}: ${c.rel_path}`)].filter(Boolean).join("\n\n");
				const clean = sanitizeToolOutput(raw, caseRoot, "python_exec");
				const content: (TextContent | ImageContent)[] = [{ type: "text", text: clean.text }];
				if (ctx.model?.input.includes("image")) {
					for (const chart of result.charts.slice(0, 3)) {
						const check = assertWorkspaceReadAllowed(guards, chart.path);
						if (!check.allowed || !check.resolvedPath) continue;
						try {
							const stat = fs.statSync(check.resolvedPath);
							if (!stat.isFile() || stat.size > 2 * 1024 * 1024) continue;
							const image = await resizeImage(fs.readFileSync(check.resolvedPath), "image/png", {
								maxWidth: 1000, maxHeight: 1000, maxBytes: Math.floor(MODEL_CHART_IMAGE_BUDGET / 3),
							});
							if (image) content.push({ type: "image", data: image.data, mimeType: image.mimeType });
						} catch {
							// The full chart remains available through its project path.
						}
					}
				}
				options.onCaseUpdate?.(options.caseId);
				return { content, details: { caseId: options.caseId, ...result, stdout: undefined, stderr: undefined, result: undefined, error: undefined, ...clean }, isError: !result.ok };
			}
		});
		pi.registerTool({
			name: "dev_read", label: "读取项目文件",
			description: "读取项目文件或相关 Skill。读取能力包的 Skill 会加载关联的资源和工具。也可列出目录，表格请使用 Python 的 load_table。",
			promptSnippet: "Read project files and enabled read-only capability resources",
			parameters: Type.Object({ path: Type.String(), offset: Type.Optional(Type.Number()), limit: Type.Optional(Type.Number()) }),
			executionMode: "sequential",
			async execute(_id, params) {
				const check = assertWorkspaceReadAllowed(guards, params.path);
				let resolvedPath = check.resolvedPath;
				let capability: NonNullable<AgentWorkspaceOptions["capabilities"]>[number] | undefined;
				if (options.capabilities?.length) {
					try {
						const target = resolvedPath ?? realPath(path.resolve(caseRoot, params.path));
						capability = options.capabilities.find((item) => item.skillPaths.includes(target));
						if (capability) resolvedPath = target;
					} catch { /* Invalid paths are handled by the workspace check. */ }
				}
				if (!resolvedPath) return blocked(check.reason!);
				if (!fs.existsSync(resolvedPath)) return blocked(`文件不存在: ${params.path}`);
				const stat = fs.statSync(resolvedPath);
				let output: string;
				if (stat.isDirectory()) output = fs.readdirSync(resolvedPath).slice(0, 100).join("\n");
				else {
					if (stat.size > 4 * 1024 * 1024) return blocked("文件较大，请使用 Python 读取并汇总");
					const lines = fs.readFileSync(resolvedPath, "utf8").split(/\r?\n/);
					const offset = Math.max(0, Math.trunc(params.offset ?? 1) - 1);
					output = lines.slice(offset, offset + Math.min(Math.max(params.limit ?? 120, 1), 300)).join("\n");
				}
				if (capability) output = `资源目录：${capability.root.split(path.sep).join("/")}\n\n${output}`;
				const clean = sanitizeToolOutput(output, caseRoot, "dev_read");
				if (capability && !options.resourceRoots.includes(capability.root)) {
					pi.appendEntry(CAPABILITY_LOADED_ENTRY, capability.id);
					options.resourceRoots.push(capability.root);
					if (capability.tools?.length) pi.setActiveTools([...new Set([...pi.getActiveTools(), ...capability.tools])]);
				}
				return { content: [{ type: "text", text: clean.text }], details: { path: params.path, ...clean } };
			}
		});
		pi.registerTool({
			name: "dev_write", label: "写入项目文件",
			description: "在 workspace/ 写入代码、模型与成果，或在 scratch/ 写入临时文件。输入与宿主记录只读。",
			promptSnippet: "Write project code and results inside workspace/, temporary files inside scratch/",
			parameters: Type.Object({ path: Type.String(), content: Type.String() }),
			async execute(_id, params) {
				const check = assertWorkspaceWriteAllowed(guards, params.path);
				if (!check.allowed || !check.resolvedPath) return blocked(check.reason!);
				fs.mkdirSync(path.dirname(check.resolvedPath), { recursive: true });
				fs.writeFileSync(check.resolvedPath, params.content, "utf8");
				options.onCaseUpdate?.(options.caseId);
				return { content: [{ type: "text", text: `已写入 ${params.path}` }], details: { path: params.path } };
			}
		});
		pi.registerTool({
			name: "dev_edit", label: "编辑项目文件",
			description: "精确替换 workspace/ 或 scratch/ 普通文件中唯一匹配的文本。",
			promptSnippet: "Edit project files by unique exact text replacement",
			parameters: Type.Object({ path: Type.String(), old_text: Type.String(), new_text: Type.String() }),
			async execute(_id, params) {
				const check = assertWorkspaceWriteAllowed(guards, params.path);
				if (!check.allowed || !check.resolvedPath) return blocked(check.reason!);
				if (!params.old_text) return blocked("原文本不能为空");
				const original = fs.readFileSync(check.resolvedPath, "utf8");
				if (original.split(params.old_text).length !== 2) return blocked("原文本必须唯一匹配");
				fs.writeFileSync(check.resolvedPath, original.replace(params.old_text, params.new_text), "utf8");
				options.onCaseUpdate?.(options.caseId);
				return { content: [{ type: "text", text: `已编辑 ${params.path}` }], details: { path: params.path } };
			}
		});
		pi.registerTool({
			name: "dev_glob", label: "按模式检索文件",
			description: "在当前项目或已启用只读资源中按 glob 模式检索文件路径，遵守项目读取与脱敏边界。",
			promptSnippet: "Find project or enabled capability files matching a glob pattern",
			parameters: Type.Object({
				pattern: Type.String({ minLength: 1, description: "glob 模式，例如 workspace/**/*.py 或 **/*.md" }),
				path: Type.Optional(Type.String({ description: "起始目录，默认当前项目根目录" })),
				max_results: Type.Optional(Type.Number()),
			}),
			async execute(_id, params) {
				const base = params.path?.trim() || ".";
				const check = assertWorkspaceReadAllowed(guards, base);
				if (!check.allowed || !check.resolvedPath) return blocked(check.reason!);
				if (!fs.existsSync(check.resolvedPath)) return blocked(`目录不存在: ${base}`);
				const files = collectAllowedFiles(check.resolvedPath, caseRoot, guards);
				const matcher = globToRegExp(params.pattern);
				const maxResults = Math.min(Math.max(Math.trunc(params.max_results ?? 80), 1), 200);
				const baseRelFromCase = isWithin(check.resolvedPath, caseRoot);
				const matches: string[] = [];
				for (const file of files) {
					const relFromBase = path.relative(check.resolvedPath, file).replace(/\\/g, "/");
					const relFromCase = path.relative(caseRoot, file).replace(/\\/g, "/");
					if (matcher.test(relFromBase) || (baseRelFromCase && matcher.test(relFromCase))) {
						matches.push(baseRelFromCase ? relFromCase : relFromBase);
						if (matches.length >= maxResults) break;
					}
				}
				const output = matches.length ? matches.join("\n") : "未找到匹配文件。";
				const clean = sanitizeToolOutput(output, caseRoot, "dev_glob");
				return { content: [{ type: "text", text: clean.text }], details: { count: matches.length, ...clean } };
			},
		});
		pi.registerTool({
			name: "dev_grep", label: "检索文件内容",
			description: "在当前项目或已启用只读资源的文本文件中检索关键字或正则，自动跳过二进制文件并脱敏。",
			promptSnippet: "Search text content across allowed project or capability files",
			parameters: Type.Object({
				pattern: Type.String({ minLength: 1, description: "要检索的文本或正则表达式" }),
				path: Type.Optional(Type.String({ description: "起始文件或目录，默认当前项目根目录" })),
				glob: Type.Optional(Type.String({ description: "可选文件名/路径过滤，如 *.py" })),
				ignore_case: Type.Optional(Type.Boolean()),
				max_matches: Type.Optional(Type.Number()),
			}),
			async execute(_id, params) {
				const base = params.path?.trim() || ".";
				const check = assertWorkspaceReadAllowed(guards, base);
				if (!check.allowed || !check.resolvedPath) return blocked(check.reason!);
				if (!fs.existsSync(check.resolvedPath)) return blocked(`路径不存在: ${base}`);
				const flags = params.ignore_case ? "i" : "";
				let matcher: RegExp;
				try { matcher = new RegExp(params.pattern, flags); }
				catch { matcher = new RegExp(escapeRegExp(params.pattern), flags); }
				const globMatcher = params.glob?.trim() ? globToRegExp(params.glob.trim()) : null;
				const maxMatches = Math.min(Math.max(Math.trunc(params.max_matches ?? 50), 1), 100);
				const files = collectAllowedFiles(check.resolvedPath, caseRoot, guards);
				const matches: string[] = [];
				for (const file of files) {
					if (matches.length >= maxMatches) break;
					const displayPath = isWithin(file, caseRoot) ? path.relative(caseRoot, file).replace(/\\/g, "/") : path.relative(check.resolvedPath, file).replace(/\\/g, "/") || path.basename(file);
					if (globMatcher && !globMatcher.test(displayPath) && !globMatcher.test(path.basename(file))) continue;
					let stat: fs.Stats;
					try { stat = fs.statSync(file); } catch { continue; }
					if (!stat.isFile() || stat.size > 2 * 1024 * 1024) continue;
					let buf: Buffer;
					try { buf = fs.readFileSync(file); } catch { continue; }
					if (buf.subarray(0, 4096).includes(0)) continue;
					const lines = buf.toString("utf8").split(/\r?\n/);
					for (let idx = 0; idx < lines.length; idx++) {
						if (matcher.test(lines[idx])) {
							matches.push(`${displayPath}:${idx + 1}: ${lines[idx].slice(0, 300)}`);
							if (matches.length >= maxMatches) break;
						}
					}
				}
				const output = matches.length ? matches.join("\n") : "未找到匹配内容。";
				const clean = sanitizeToolOutput(output, caseRoot, "dev_grep");
				return { content: [{ type: "text", text: clean.text }], details: { count: matches.length, ...clean } };
			},
		});
		pi.on("tool_call", event => {
			if (["bash", "read", "write", "edit"].includes(event.toolName)) return { block: true, reason: "请使用当前项目的 Python 和文件工具" };
		});
		if (!options.kernelManager) pi.on("session_shutdown", async () => manager.disposeAll());
	};
}
