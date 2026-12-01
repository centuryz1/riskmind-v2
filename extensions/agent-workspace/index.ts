import * as fs from "node:fs";
import * as path from "node:path";
import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import { formatSkillsForPrompt, type ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { assertWorkspaceReadAllowed, assertWorkspaceWriteAllowed, sanitizeToolOutput, realPath, isWithin } from "./guardrails.ts";
import { KernelManager } from "./python-kernel-client.ts";

export const CAPABILITY_LOADED_ENTRY = "riskmind_capability_loaded";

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
		pi.on("before_agent_start", event => {
			// Pi 1.6 only emits its built-in Skill section when read/bash is active.
			// This host uses a scoped reader; expose the actual loaded Skills here.
			const skills = formatSkillsForPrompt(event.systemPromptOptions.skills, "indirect");
			if (skills) event.systemPromptOptions.sections.skills = `按当前任务选择 Skill，先使用 dev_read 读取其完整说明。读取能力包的 Skill 会加载关联的只读资源与工具。\n${skills}`;
		});
		pi.registerTool({
			name: "python_exec", label: "Python 执行",
			description: "在当前项目的持久 Python 内核执行代码。使用 load_table(path) 读取表格，load_dictionary() 读取字典，list_raw_files()/load_raw_df(name) 读取输入。save_chart(name,title) 或 plt.show() 自动记录图表。load_resource_script(path) 加载已启用能力的只读脚本。代码和结果写入 workspace/，临时文件写入 scratch/；输入和宿主记录只读。",
			promptSnippet: "Execute stateful project Python code, tables, charts and enabled resource scripts",
			parameters: Type.Object({ code: Type.String(), label: Type.Optional(Type.String()), timeout_seconds: Type.Optional(Type.Number()) }),
			async execute(_id, params, signal) {
				const timeout = Math.min(Math.max((params.timeout_seconds ?? 120) * 1000, 1000), 300000);
				const result = await manager.get(caseRoot, options.resourceRoots).exec(params.code, params.label ?? "", timeout, signal, options.resourceRoots);
				const raw = [`[Cell #${result.cell_index} | ${result.ok ? "OK" : "ERROR"} | ${result.duration_ms}ms]`, result.stdout, result.result, result.stderr, result.error,
					...result.charts.map(c => `${c.title}: ${c.rel_path}`)].filter(Boolean).join("\n\n");
				const clean = sanitizeToolOutput(raw, caseRoot, "python_exec");
				const content: (TextContent | ImageContent)[] = [{ type: "text", text: clean.text }];
				for (const chart of result.charts.slice(0, 3)) {
					const check = assertWorkspaceReadAllowed(guards, chart.path);
					if (check.allowed && check.resolvedPath && fs.existsSync(check.resolvedPath) && fs.statSync(check.resolvedPath).size <= 2 * 1024 * 1024) {
						content.push({ type: "image", data: fs.readFileSync(check.resolvedPath).toString("base64"), mimeType: "image/png" });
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
		pi.on("tool_call", event => {
			if (["bash", "read", "write", "edit"].includes(event.toolName)) return { block: true, reason: "请使用当前项目的 Python 和文件工具" };
		});
		if (!options.kernelManager) pi.on("session_shutdown", async () => manager.disposeAll());
	};
}
