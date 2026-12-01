import * as fs from "node:fs";
import * as path from "node:path";
import type { ServerResponse } from "node:http";
import {
	type AgentSession,
	type AgentSessionEvent,
	type AgentSessionRuntime,
	type CreateAgentSessionRuntimeFactory,
	createAgentSessionFromServices,
	createAgentSessionRuntime,
	createAgentSessionServices,
	ModelRuntime,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { CAPABILITY_LOADED_ENTRY, createAgentWorkspaceExtension } from "../extensions/agent-workspace/index.ts";
import { assertMutableProject, isLegacyProject, GENERIC_RUNTIME_PROFILE, readProjectMetadata, projectPath } from "./project-storage.ts";
import { discoverCapabilities, loadCapabilityExtensions, resolveCapabilities } from "./capabilities.ts";
import { realPath, isWithin } from "../extensions/agent-workspace/guardrails.ts";
import { createAgentInteractionsExtension } from "../extensions/agent-interactions/index.ts";
import { createResearchWorkbenchExtension } from "../extensions/research-workbench/index.ts";
import { createPiPluginsExtension } from "../extensions/pi-plugins/index.ts";
import { createVKnowExtension } from "../extensions/vknow/index.ts";
import { saveExperienceDraft } from "../extensions/vknow/experience-cards.ts";
import { hasModelAssetsConfig, type ModelAssetsReader } from "../extensions/model-assets/index.ts";
import { createModelAssetsToolExtension } from "../extensions/model-assets/tool-extension.ts";
import { KernelManager } from "../extensions/agent-workspace/python-kernel-client.ts";
import type { AppConfig } from "./config.ts";
import type { CaseService } from "./case-service.ts";
import { CaseServiceError } from "./case-service.ts";
import { ChatAttachmentService, type ChatAttachment } from "./chat-attachments.ts";
import type { UserPreferences, ThinkingLevelPref } from "./settings-service.ts";
import { AgentInteractionStore, type InteractionView } from "./agent-interactions.ts";

const RISKMIND_V2_SYSTEM_PROMPT = `你是 RiskMind v2，一个通用代码与分析 Agent。
根据用户目标组织代码、文件处理、数据分析、研究与报告任务，按实际需要选择方法和已启用的 Skill。
使用项目工具读取输入，代码和结果保存到 workspace/，临时文件保存到 scratch/。如实区分已执行结果、推测、合成示例与真实业务结论。
核对文件时，用具体文件与章节支撑关键结论。字段可用时点只用于判断能否在当时使用，字段与结果的关系要有实测证据。涉及数值推导、规则适用或完成状态时，先核对必要前提，缺少证据就写明条件或待确认事项。用户要求一页中文说明且未指定字数时，以约 500 到 700 字为目标，从短清单或对照表中选一种，最多列五条，不重复汇总。交付前核对出处与篇幅。
跨多轮分析或长任务时，可将已核实的业务口径、数据排雷结论与未决事项记录到 workspace/project-memory.md，便于压缩和重启后延续。
开展多轮建模迭代、诊断归因、消融对比或边界反证时，使用 research_state_read、research_record_experiment、research_update_state 与 propose_experiments 维护外部化研究总账、动态红线与证据绑定认知，严格控制单变量变更并接受自动 Critic 审计。
先用上下文和工具解决技术细节。只有缺失信息影响结果且无法自行核实时才调用 ask_user；收到 WAITING_USER 后停止执行，等待用户真实回答。
尊重暂停、取消和会话归属；恢复时读取适用的 Skill、已保存的决定和任务产物，核对进度后继续原任务，不代用户回答。用清晰简洁的中文交流。`;

const MODEL_CONFIGURATION_REQUIRED = "尚未配置可用的对话模型。请先完成模型连接配置，再通过对话区的「选择模型」选择可用模型后重试。";
const MODEL_CREDENTIALS_REQUIRED = "所选模型尚未配置有效的访问凭据，请完成模型连接配置，再在对话区的「选择模型」选择可用模型后重试。";
const MODEL_ENDPOINT_REQUIRED = "所选模型尚未配置匹配的接口，请完成模型连接配置，再在对话区的「选择模型」选择可用模型后重试。";


interface ConversationMessage {
    entryId: string; role: string; text: string; timestamp: string;
    errorMessage?: string; thinking?: string; attachments?: ChatAttachment[];
    toolCalls?: Array<{ id: string; name: string; args: unknown }>;
    toolResult?: { toolCallId: string; toolName: string; isError: boolean; text: string; details?: any };
}

interface ManagedCaseSession {
	caseId: string;
	caseRoot: string;
	runtime: AgentSessionRuntime;
	unsubscribe: () => void;
	clients: Set<ServerResponse>;
	interactions: AgentInteractionStore;
	continuations: Map<AgentSession, Promise<void>>;
	promptPreflights: Map<Promise<unknown>, AgentSession>;
	stopping: { session: AgentSession; promise: Promise<void> } | null;
}

export class SessionHost {
	private readonly config: AppConfig;
	private readonly caseService: CaseService;
	private readonly kernelManager: KernelManager;
	private readonly getPreferences?: () => UserPreferences;
	private readonly sessions = new Map<string, ManagedCaseSession>();
	private readonly sessionLoads = new Map<string, Promise<ManagedCaseSession>>();
	private readonly sessionRestarts = new Map<string, string | null>();
	private disposal: Promise<void> | null = null;
	private modelRuntimePromise: Promise<ModelRuntime> | null = null;
	private readonly attachmentService: ChatAttachmentService;
	private readonly getModelAssets?: () => Promise<ModelAssetsReader>;

	constructor(
		config: AppConfig,
		caseService: CaseService,
		getPreferences?: () => UserPreferences,
		attachmentService?: ChatAttachmentService,
		getModelAssets?: () => Promise<ModelAssetsReader>,
	) {
		this.config = config;
		this.caseService = caseService;
		this.getPreferences = getPreferences;
		this.kernelManager = new KernelManager(config.pythonExe, config.workerScriptPath);
		this.attachmentService = attachmentService || new ChatAttachmentService(caseService);
		this.getModelAssets = getModelAssets;
	}

	private getModelRuntime(): Promise<ModelRuntime> {
		if (!this.modelRuntimePromise) {
			const authPath = path.join(this.config.agentDir, "auth.json");
			const modelsPath = path.join(this.config.agentDir, "models.json");
			this.modelRuntimePromise = ModelRuntime.create({
				authPath,
				modelsPath,
				allowModelNetwork: false,
				refreshOnCreate: false,
			});
		}
		return this.modelRuntimePromise;
	}

	private readPreferredModelSpec(): { provider?: string; modelId?: string } {
		const settingsPath = path.join(this.config.agentDir, "settings.json");
		try {
			if (fs.existsSync(settingsPath)) {
				const raw = JSON.parse(fs.readFileSync(settingsPath, "utf-8"));
				if (raw.defaultProvider && raw.defaultModel) {
					return { provider: String(raw.defaultProvider), modelId: String(raw.defaultModel) };
				}
			}
		} catch {
			// ignore
		}
		return {};
	}

	private modelUsesConfiguredAuthEndpoint(model: { provider: string; baseUrl: string }): boolean {
		const endpoint = process.env.ANTHROPIC_BASE_URL;
		if (model.provider !== "anthropic" || !endpoint || !process.env.ANTHROPIC_AUTH_TOKEN) return true;
		try {
			const authPath = path.join(this.config.agentDir, "auth.json");
			const credential = fs.existsSync(authPath) ? JSON.parse(fs.readFileSync(authPath, "utf8")).anthropic : undefined;
			if (credential?.type === "api_key" || credential?.type === "oauth") return true;
			const normalize = (url: string) => { const parsed = new URL(url); return parsed.origin + parsed.pathname.replace(/\/+$/, ""); };
			return normalize(endpoint) === normalize(model.baseUrl);
		} catch { return false; }
	}

	private async isModelConfigured(model: { provider: string; baseUrl: string }): Promise<boolean> {
		if (!this.modelUsesConfiguredAuthEndpoint(model)) return false;
		const mr = await this.getModelRuntime();
		return Boolean(await mr.checkAuth(model.provider));
	}

	async listAvailableModels() {
		const mr = await this.getModelRuntime();
		const pref = this.readPreferredModelSpec();
		const configuredModels: Array<{ provider: string; id: string; name: string; isDefault: boolean; input: string[]; supportsImages: boolean; reasoning: boolean; thinkingLevels: string[] }> = [];

		// Prefer providers defined explicitly in ~/.pi/agent/models.json first
		const modelsJsonPath = path.join(this.config.agentDir, "models.json");
		const customProviders = new Set<string>();
		try {
			if (fs.existsSync(modelsJsonPath)) {
				const raw = JSON.parse(fs.readFileSync(modelsJsonPath, "utf-8"));
				for (const pname of Object.keys(raw.providers || {})) {
					customProviders.add(pname);
				}
			}
		} catch {
			// ignore
		}

		const available = await mr.getAvailable();
		for (const m of available) {
			if (!this.modelUsesConfiguredAuthEndpoint(m)) continue;
			if (customProviders.size > 0 && !customProviders.has(m.provider) && m.provider !== pref.provider && !m.input.includes("image")) {
				continue;
			}
			configuredModels.push({
				provider: m.provider,
				id: m.id,
				name: m.name || m.id,
				isDefault: m.provider === pref.provider && m.id === pref.modelId,
				input: m.input,
				supportsImages: m.input.includes("image"),
				reasoning: Boolean(m.reasoning),
				thinkingLevels: m.reasoning ? ["off", "low", "medium", "high"] : ["off"],
			});
		}

		if (configuredModels.length === 0) {
			for (const m of available.filter((model) => this.modelUsesConfiguredAuthEndpoint(model)).slice(0, 20)) {
				configuredModels.push({
					provider: m.provider,
					id: m.id,
					name: m.name || m.id,
					isDefault: m.provider === pref.provider && m.id === pref.modelId,
					input: m.input,
					supportsImages: m.input.includes("image"),
					reasoning: Boolean(m.reasoning),
					thinkingLevels: m.reasoning ? ["off", "low", "medium", "high"] : ["off"],
				});
			}
		}
		return configuredModels;
	}

	private async resolveModel(provider?: string, modelId?: string) {
		const mr = await this.getModelRuntime();
		if (provider && modelId) {
			const explicit = mr.getModel(provider, modelId);
			if (explicit) {
				if (!this.modelUsesConfiguredAuthEndpoint(explicit)) throw new CaseServiceError(400, MODEL_ENDPOINT_REQUIRED);
				if (!await mr.checkAuth(explicit.provider)) throw new CaseServiceError(400, MODEL_CREDENTIALS_REQUIRED);
				return explicit;
			}
		}
		const pref = this.readPreferredModelSpec();
		if (pref.provider && pref.modelId) {
			const preferred = mr.getModel(pref.provider, pref.modelId);
			if (preferred && await this.isModelConfigured(preferred)) return preferred;
		}
		const available = await mr.getAvailable();
		return available.find((model) => this.modelUsesConfiguredAuthEndpoint(model));
	}

	broadcastResearchUpdate(caseId: string): void {
		this.broadcast(caseId, "research_updated", { caseId });
	}

	broadcastCaseUpdate(caseId: string): void {
		this.broadcast(caseId, "case_updated", { caseId });
	}

	private broadcast(caseId: string, eventName: string, data: unknown): void {
		const managed = this.sessions.get(caseId);
		if (!managed) return;
		const payload = `event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`;
		for (const res of managed.clients) {
			try {
				res.write(payload);
			} catch {
				managed.clients.delete(res);
			}
		}
	}

	private attachSessionSubscription(managed: ManagedCaseSession, session: AgentSession): void {
		managed.unsubscribe?.();
		let pendingFailure: { message: string; retryMessage?: unknown } | undefined;
		let recoveryScheduled = false;
		managed.unsubscribe = session.subscribe((event: AgentSessionEvent) => {
			if (event.type === "message_start" && event.message.role === "user" && pendingFailure && !recoveryScheduled) {
				// This is a new queued request, rather than recovery of the failed
				// one. Its later success must not erase the preceding request's error.
				this.broadcast(managed.caseId, "error", pendingFailure);
				pendingFailure = undefined;
			}
			if (event.type === "message_end" && event.message.role === "assistant") recoveryScheduled = false;
			if (event.type === "message_end" && event.message.role === "toolResult" && event.message.toolName === "ask_user" && managed.interactions.blocked(session.sessionId)) {
				// The result is already in the transcript. Abort without awaiting from
				// this callback, which itself participates in settling the same run.
				void session.abort().catch((error) => this.broadcast(managed.caseId, "error", { message: String(error) }));
			}
			if (event.type === "message_end" && event.message.role === "assistant" && event.message.stopReason === "error") {
				// Pending follow-ups may be visible in the client but are not yet in SDK messages.
				const user = session.messages.slice().reverse().find((message) => message.role === "user");
				const prompt = typeof user?.content === "string"
					? user.content
					: Array.isArray(user?.content) ? user.content.filter((block) => block.type === "text").map((block) => block.text).join("\n") : "";
				const presentation = user ? this.attachmentService.presentationResolver(managed.caseId)(prompt) : undefined;
				// Pi may compact or retry after this attempt. Defer the final failure
				// until settlement or the next independent request starts.
				pendingFailure = {
					message: event.message.errorMessage || "模型请求失败，请重试。",
					retryMessage: presentation ? { caseId: managed.caseId, text: presentation.text, attachments: presentation.attachments || [] } : undefined,
				};
				return;
			}
			if (event.type === "message_end" && event.message.role === "assistant") pendingFailure = undefined;
			if (event.type === "message_update") {
				const sub = event.assistantMessageEvent;
				if (sub.type === "text_delta") {
					this.broadcast(managed.caseId, "text_delta", { delta: sub.delta });
				} else if (sub.type === "thinking_delta") {
					this.broadcast(managed.caseId, "thinking_delta", { delta: sub.delta });
				}
				return;
			}
			if (event.type === "tool_execution_start") {
				this.broadcast(managed.caseId, "tool_start", {
					toolCallId: event.toolCallId,
					toolName: event.toolName,
					args: event.args,
				});
				return;
			}
			if (event.type === "tool_execution_update") {
				if (event.toolName === "python_exec" || event.toolName === "deliver_scorecard_baseline") {
					const chart = event.partialResult?.details?.chart;
					if (typeof chart?.filename === "string" && typeof chart.title === "string") {
						this.broadcast(managed.caseId, "chart_saved", { id: chart.id, filename: chart.filename, title: chart.title });
					}
				}
				return;
			}
			if (event.type === "tool_execution_end") {
				this.broadcast(managed.caseId, "tool_end", {
					toolCallId: event.toolCallId,
					toolName: event.toolName,
					isError: event.isError,
					details: event.result?.details ?? null,
					textPreview: Array.isArray(event.result?.content)
						? event.result.content
								.filter((c: any) => c.type === "text")
								.map((c: any) => c.text)
								.join("\n")
								.slice(0, 4000)
						: "",
				});
				this.broadcast(managed.caseId, "case_updated", { caseId: managed.caseId });
				return;
			}
			if (event.type === "agent_start") {
				if (!managed.interactions.blocked(session.sessionId)) managed.interactions.setStatus(session.sessionId, "running");
				this.emitInteraction(managed, session);
				this.broadcast(managed.caseId, "agent_start", { caseId: managed.caseId });
				return;
			}
			if (event.type === "agent_end") {
				this.broadcast(managed.caseId, "agent_end", {
					caseId: managed.caseId,
					willRetry: event.willRetry,
				});
				return;
			}
			if (event.type === "agent_settled") {
				const status = managed.interactions.view(session.sessionId).status;
				if (pendingFailure && !event.aborted && !managed.interactions.blocked(session.sessionId)) {
					managed.interactions.setStatus(session.sessionId, "failed", pendingFailure.message);
					this.broadcast(managed.caseId, "error", pendingFailure);
				} else if ((status === "pausing" && managed.stopping?.session !== session) || (status === "running" && event.aborted)) managed.interactions.setStatus(session.sessionId, "paused");
				else if (status === "running") managed.interactions.setStatus(session.sessionId, "idle");
				pendingFailure = undefined;
				recoveryScheduled = false;
				this.emitInteraction(managed, session);
				this.broadcast(managed.caseId, "agent_settled", { caseId: managed.caseId });
				this.broadcast(managed.caseId, "case_updated", { caseId: managed.caseId });
				return;
			}
			if (event.type === "auto_retry_start") {
				recoveryScheduled = true;
				this.broadcast(managed.caseId, "retry", {
					attempt: event.attempt,
					maxAttempts: event.maxAttempts,
					errorMessage: event.errorMessage,
				});
				return;
			}
			if (event.type === "compaction_start" || event.type === "compaction_end") {
				if (event.reason === "overflow") recoveryScheduled = event.type === "compaction_start" || event.willRetry;
				if (event.type === "compaction_end" && event.reason !== "manual" && event.errorMessage && !event.aborted) {
					pendingFailure = { ...pendingFailure, message: event.errorMessage };
				}
				this.broadcast(managed.caseId, event.type, {
					caseId: managed.caseId,
					reason: event.reason,
					...(event.type === "compaction_end" ? { aborted: event.aborted, willRetry: event.willRetry, errorMessage: event.errorMessage } : {}),
				});
			}
		});
	}

	async ensureSession(caseId: string): Promise<ManagedCaseSession> {
		if (this.disposal) throw new Error("Session host is closing");
		const existing = this.sessions.get(caseId);
		if (existing) return existing;
		const pending = this.sessionLoads.get(caseId);
		if (pending) return pending;
		const load = this.createCaseSession(caseId);
		this.sessionLoads.set(caseId, load);
		try { return await load; }
		finally { if (this.sessionLoads.get(caseId) === load) this.sessionLoads.delete(caseId); }
	}

	private async createCaseSession(caseId: string): Promise<ManagedCaseSession> {

		const caseRoot = this.caseService.caseRoot(caseId);
		assertMutableProject(caseRoot);
		const meta = readProjectMetadata(caseRoot)!;
		const catalog = discoverCapabilities(this.config.capabilityDir);
		const pinned = resolveCapabilities(catalog, meta.capability_ids);
		const extraRoots = this.config.additionalSkillPaths.map(p => realPath(fs.statSync(p).isFile() ? path.dirname(p) : p));
		const capabilities = catalog.map((item) => {
			const tools = item.extensions.flatMap((ext) => ext.tools);
			return {
				...item,
				tools: tools.length ? tools : undefined,
			};
		});
		if (!fs.existsSync(path.join(caseRoot, "case.json"))) {
			throw new Error(`案件不存在: ${caseId}`);
		}
		const sessionDir = this.sessionDirectory(caseRoot);
		fs.mkdirSync(sessionDir, { recursive: true });
		const interactions = new AgentInteractionStore(caseRoot);

		const modelRuntime = await this.getModelRuntime();

		const settingsManager = SettingsManager.inMemory({
			compaction: { enabled: true },
			retry: { enabled: true, maxRetries: 2 },
		});

		const prefs = this.getPreferences?.();
		const styleAddendum =
			prefs?.reportStyle === "detailed"
				? "\n表达偏好：给出核心结论和必要的过程、证据与参数依据。"
				: "\n表达偏好：先简洁给出核心结论和证据，再按需展开。";

		const createRuntime: CreateAgentSessionRuntimeFactory = async ({
			cwd,
			agentDir,
			sessionManager,
			sessionStartEvent,
		}) => {
			const branch = sessionManager.getBranch();
			const loadedIds = new Set<string>();
			for (const entry of branch) {
				if (entry.type === "custom" && entry.customType === CAPABILITY_LOADED_ENTRY && typeof entry.data === "string") {
					loadedIds.add(entry.data);
				}
			}
			const resourceRoots = [...new Set([
				...pinned.resourceRoots,
				...catalog.filter((item) => loadedIds.has(item.id)).map((item) => item.root),
				...extraRoots,
			])];
			const extFactory = createAgentWorkspaceExtension({
				workbenchRoot: this.config.workbenchRoot,
				caseId,
				pythonExe: this.config.pythonExe,
				workerScriptPath: this.config.workerScriptPath,
				notebookScriptPath: this.config.notebookScriptPath,
				kernelManager: this.kernelManager,
				onCaseUpdate: (cid) => this.broadcast(cid, "case_updated", { caseId: cid }),
				resourceRoots,
				capabilities,
			});
			const selection = branch.findLast((entry) => entry.type === "model_change");
			const savedModel = selection && modelRuntime.getModel(selection.provider, selection.modelId);
			const model = savedModel && this.modelUsesConfiguredAuthEndpoint(savedModel) && await modelRuntime.checkAuth(savedModel.provider)
				? savedModel
				: await this.resolveModel();
			const capabilityExtensions = await loadCapabilityExtensions(catalog, (capability) => ({
				caseRoot,
				caseId,
				capabilityRoot: capability.root,
				resourceRoots,
				kernelManager: this.kernelManager,
				defaultActive: resourceRoots.includes(capability.root),
				onExperience: (evidence) => saveExperienceDraft(caseRoot, caseId, evidence),
			}));
			const services = await createAgentSessionServices({
				cwd,
				agentDir,
				modelRuntime,
				settingsManager,
				resourceLoaderOptions: {
					noExtensions: true,
					noSkills: true,
					noPromptTemplates: true,
					noThemes: true,
					noContextFiles: true,
					additionalSkillPaths: [...catalog.flatMap((item) => item.skillPaths), ...this.config.additionalSkillPaths],
					extensionFactories: [
						{ name: "agent-workspace", factory: extFactory },
						{ name: "agent-interactions", factory: createAgentInteractionsExtension(interactions, (sessionId) => this.broadcast(caseId, "interaction_updated", interactions.view(sessionId))) },
						{
							name: "research-workbench",
							factory: createResearchWorkbenchExtension({
								caseRoot,
								caseId,
								onResearchUpdate: (cid) => this.broadcast(cid, "research_updated", { caseId: cid }),
								onCaseUpdate: (cid) => this.broadcast(cid, "case_updated", { caseId: cid }),
							}),
						},
						{ name: "pi-plugins", factory: createPiPluginsExtension(caseRoot, resourceRoots) },
						...(this.config.vknow ? [{ name: "vknow", factory: createVKnowExtension(this.config.vknow) }] : []),
						...(this.getModelAssets && hasModelAssetsConfig(this.config.repoRoot)
							? [{ name: "model-assets-tool", factory: createModelAssetsToolExtension(this.getModelAssets, caseRoot) }]
							: []),
						...capabilityExtensions,
					],
					systemPrompt: `${RISKMIND_V2_SYSTEM_PROMPT}${styleAddendum}\nCase ID: ${caseId}\n项目目标: ${meta.goal}`,
				},
			});
			const thinkingEntry = branch.findLast((entry) => entry.type === "thinking_level_change");
			const requestedThinking = (thinkingEntry?.thinkingLevel as ThinkingLevelPref | undefined) ?? prefs?.thinkingLevel ?? "off";
			const initialThinking: ThinkingLevelPref = model?.reasoning && (["off", "low", "medium", "high"] as const).includes(requestedThinking)
				? requestedThinking
				: "off";
			const created = await createAgentSessionFromServices({
				services,
				sessionManager,
				sessionStartEvent,
				model,
				thinkingLevel: initialThinking,
				noTools: "builtin",
				excludeTools: ["mcp__*", "codemode", "tool_search"],
			});
			return {
				...created,
				services,
				diagnostics: services.diagnostics,
			};
		};

		// Resume latest session in this case if one exists, otherwise create a fresh persistent session
		const existingFiles = this.listSessionFiles(caseId).filter(file => file.compatible).map(file => file.path);

		const previousSession = this.sessionRestarts.get(caseId);
		const selectedFile = previousSession && existingFiles.includes(previousSession) ? previousSession : existingFiles[0];
		const sessionManager = selectedFile
			? SessionManager.open(selectedFile, sessionDir, caseRoot)
			: SessionManager.create(caseRoot, sessionDir);

		if (!existingFiles.length) sessionManager.appendCustomEntry("generic_agent_runtime", { runtime_profile: GENERIC_RUNTIME_PROFILE, capability_ids: meta.capability_ids, resource_roots: [...pinned.resourceRoots, ...extraRoots] });
		const runtime = await createAgentSessionRuntime(createRuntime, {
			cwd: caseRoot,
			agentDir: this.config.agentDir,
			sessionManager,
		});

		const managed: ManagedCaseSession = {
			caseId,
			caseRoot,
			runtime,
			unsubscribe: () => {},
			clients: new Set(),
			interactions,
			continuations: new Map(),
			promptPreflights: new Map(),
			stopping: null,
		};

		const rebind = async (session: AgentSession) => {
			interactions.recover(session.sessionId);
			await session.bindExtensions({
				mode: "json",
				onError: (err) => {
					this.broadcast(caseId, "error", {
						message: `Extension error (${err.event}): ${err.error}`,
					});
				},
			});
			this.attachSessionSubscription(managed, session);
		};

		runtime.setRebindSession(rebind);
		await rebind(runtime.session);
		this.sessions.set(caseId, managed);
		this.sessionRestarts.delete(caseId);
		return managed;
	}

	async subscribeSse(caseId: string, res: ServerResponse): Promise<void> {
		const managed = await this.ensureSession(caseId);
		if (this.disposal || res.destroyed || res.writableEnded) {
			if (!res.destroyed && !res.writableEnded) res.end();
			return;
		}
		res.writeHead(200, {
			"Content-Type": "text/event-stream; charset=utf-8",
			"Cache-Control": "no-cache, no-transform",
			Connection: "keep-alive",
		});
		managed.clients.add(res);
		res.write(`event: connected\ndata: ${JSON.stringify({ caseId, streaming: managed.runtime.session.isStreaming })}\n\n`);

		const hb = setInterval(() => {
			try {
				res.write(": heartbeat\n\n");
			} catch {
				clearInterval(hb);
				managed.clients.delete(res);
			}
		}, 20_000);

		res.on("close", () => {
			clearInterval(hb);
			managed.clients.delete(res);
		});
	}

	async sendChat(
		caseId: string,
		message: string,
		opts?: { streamingBehavior?: "steer" | "followUp"; provider?: string; modelId?: string; thinkingLevel?: ThinkingLevelPref; attachmentIds?: unknown },
	): Promise<{ accepted: boolean; streaming: boolean }> {
		const managed = await this.ensureSession(caseId);
		const session = managed.runtime.session;
		const view = managed.interactions.view(session.sessionId);
		if (view.status === "cancelling" || managed.stopping?.session === session) throw new CaseServiceError(409, "正在停止执行，请稍后再发送新消息。");
		if (["waiting_user", "paused", "pausing"].includes(view.status)) throw new CaseServiceError(409, view.status === "waiting_user" ? "请先回答当前问题，再继续任务。" : "当前会话已暂停，请先点击继续。");
		if (view.status === "cancelled") managed.interactions.setStatus(view.sessionId, "idle");
		const revision = managed.interactions.revision(session.sessionId);
		return this.promptSession(caseId, message, opts, {
			session,
			valid: () => managed.runtime.session === session && managed.interactions.revision(session.sessionId) === revision && !managed.interactions.blocked(session.sessionId),
		});
	}

	private async promptSession(
		caseId: string,
		message: string,
		opts?: { streamingBehavior?: "steer" | "followUp"; provider?: string; modelId?: string; thinkingLevel?: ThinkingLevelPref; attachmentIds?: unknown },
		binding?: { session: AgentSession; valid: () => boolean },
	): Promise<{ accepted: boolean; streaming: boolean }> {
		const prepared = await this.attachmentService.preparePrompt(caseId, message, opts?.attachmentIds);
		const managed = await this.ensureSession(caseId);
		const session = binding?.session ?? managed.runtime.session;
		const valid = binding?.valid ?? (() => managed.runtime.session === session);
		const interrupted = () => new CaseServiceError(409, "当前任务已停止或对话已切换，消息未发送。");
		if (!valid()) throw interrupted();

		if (opts?.provider && opts?.modelId) {
			const target = await this.resolveModel(opts.provider, opts.modelId);
			if (!valid()) throw interrupted();
			if (target && (!session.model || session.model.provider !== target.provider || session.model.id !== target.id)) {
				if (session.isStreaming) throw new CaseServiceError(409, "当前响应尚未结束，请等待完成后再切换模型并重试。");
				await session.setModel(target);
			}
		}
		if (opts?.thinkingLevel && (["off", "low", "medium", "high"] as const).includes(opts.thinkingLevel)) {
			const availableLevels = session.getAvailableThinkingLevels();
			const effective = availableLevels.includes(opts.thinkingLevel) ? opts.thinkingLevel : "off";
			if (effective !== session.thinkingLevel && !session.isStreaming) {
				session.setThinkingLevel(effective);
			}
		}

		if (!valid()) throw interrupted();
		const configured = session.model && await this.isModelConfigured(session.model);
		if (!valid()) throw interrupted();
		if (!configured) throw new CaseServiceError(400, MODEL_CONFIGURATION_REQUIRED);
		if (prepared.images.length && !session.model?.input.includes("image")) throw new CaseServiceError(400, "当前模型不支持图片识别，请切换支持视觉的模型后重试");
		this.attachmentService.rememberPrompt(caseId, prepared);
		// Wait only for SDK preflight, not the whole model response. This lets
		// the client retain its draft when auth/queue validation rejects a send.
		const preflight = new Promise<string>((resolve, reject) => {
			let accepted = false;
			// Runtime replacement disposes Pi's internal event subscription. Keep
			// this guard until the prompt exits so a stale preflight cannot send.
			const unsubscribeStart = session.agent.subscribe((event) => {
				if (event.type === "agent_start" && !valid()) session.agent.abort();
			});
			const run = session.prompt(prepared.prompt, {
				images: prepared.images.length ? prepared.images : undefined,
				streamingBehavior: opts?.streamingBehavior ?? "steer",
				expandPromptTemplates: prepared.attachments.length ? false : undefined,
				preflightResult(result) {
					accepted = true;
					if (!valid()) {
						// The run is still starting; the Agent guard also observes this
						// invalidation once its abort controller has been created.
						if (result === "queued") session.clearQueue();
						void session.abort().catch(() => {});
						reject(interrupted());
					} else resolve(result);
				},
			});
			run.catch((error) => {
				const raw = error instanceof Error ? error.message : String(error);
				const text = /^No API key\b/.test(raw)
					? MODEL_CREDENTIALS_REQUIRED
					: /^No models? (?:selected|available)\b/.test(raw)
						? MODEL_CONFIGURATION_REQUIRED
						: raw;
				if (!accepted) reject(new CaseServiceError(400, text));
				else if (valid()) this.broadcast(caseId, "error", { message: text, retryMessage: { caseId, text: prepared.text, attachments: prepared.attachments } });
			}).finally(unsubscribeStart);
		});
		managed.promptPreflights.set(preflight, session);
		let disposition: string;
		try { disposition = await preflight; }
		finally { managed.promptPreflights.delete(preflight); }
		return { accepted: true, streaming: disposition !== "handled" };
	}

	async abort(caseId: string): Promise<void> {
		const managed = await this.ensureSession(caseId);
		await this.controlSession(caseId, "pause", managed.runtime.session.sessionId);
	}

	private emitInteraction(managed: ManagedCaseSession, session = managed.runtime.session): void {
		this.broadcast(managed.caseId, "interaction_updated", managed.interactions.view(session.sessionId));
	}

	async getInteractionView(caseId: string): Promise<InteractionView> {
		const managed = await this.ensureSession(caseId);
		return managed.interactions.view(managed.runtime.session.sessionId);
	}

	private assertActiveSession(managed: ManagedCaseSession, sessionId: unknown): AgentSession {
		const session = managed.runtime.session;
		if (sessionId !== session.sessionId) throw new CaseServiceError(409, "当前对话已切换，请刷新后再操作。");
		return session;
	}

	async answerUser(caseId: string, requestId: string, sessionId: unknown, answers: unknown): Promise<InteractionView> {
		const managed = await this.ensureSession(caseId);
		const session = this.assertActiveSession(managed, sessionId);
		const request = managed.interactions.answer(session.sessionId, requestId, answers);
		this.emitInteraction(managed, session);
		const status = managed.interactions.view(session.sessionId).status;
		if (request.continuation !== "started" && !["paused", "pausing"].includes(status)) this.scheduleContinuation(managed);
		return managed.interactions.view(session.sessionId);
	}

	private scheduleContinuation(managed: ManagedCaseSession, manual = false): void {
		const session = managed.runtime.session;
		if (managed.continuations.has(session)) return;
		const sessionId = session.sessionId;
		const revision = managed.interactions.revision(sessionId);
		const valid = () => managed.runtime.session === session && managed.interactions.revision(sessionId) === revision && !["paused", "pausing", "cancelling", "cancelled"].includes(managed.interactions.view(sessionId).status);
		const continuation = (async () => {
			await session.waitForIdle();
			if (!valid()) return;
			const request = managed.interactions.currentRequest(sessionId);
			if (request?.status === "pending" || (!manual && request?.continuation === "started")) return;
			if (request?.status === "answered" && request.continuation !== "started") {
				const recorded = session.sessionManager.getBranch().some((entry) => entry.type === "custom_message" && entry.customType === "riskmind_user_answer" && (entry.details as any)?.requestId === request.id);
				if (!recorded) {
					const content = request.questions.map((question) => `${question.question}\n${request.answers![question.id]}`).join("\n\n");
					await session.sendCustomMessage({ customType: "riskmind_user_answer", content, display: true, details: { requestId: request.id, sessionId, answers: request.answers } }, { triggerTurn: false });
				}
				managed.interactions.markContinuation(sessionId, request.id, "delivered");
			}
			if (!valid()) return;
			managed.interactions.setStatus(sessionId, "running");
			this.emitInteraction(managed, session);
			await this.promptSession(managed.caseId, request?.status === "answered" ? "请根据我刚才的回答，继续当前任务。" : "请继续刚才暂停的任务。", { streamingBehavior: "followUp" }, { session, valid });
			if (valid() && request?.status === "answered") managed.interactions.markContinuation(sessionId, request.id, "started");
		})().catch((error) => {
			if (managed.runtime.session === session && managed.interactions.revision(sessionId) === revision) {
				managed.interactions.setStatus(sessionId, "failed", error instanceof Error ? error.message : String(error));
				this.emitInteraction(managed, session);
			}
		}).finally(() => {
			if (managed.continuations.get(session) === continuation) managed.continuations.delete(session);
		});
		managed.continuations.set(session, continuation);
	}

	async controlSession(caseId: string, action: "pause" | "resume" | "cancel", sessionId: unknown): Promise<InteractionView> {
		const managed = await this.ensureSession(caseId);
		const session = this.assertActiveSession(managed, sessionId);
		const store = managed.interactions;
		const status = store.view(session.sessionId).status;
		if (action === "cancel" || action === "pause") {
			if (action === "cancel") store.cancel(session.sessionId);
			else {
				if (status === "cancelled" || status === "cancelling") throw new CaseServiceError(409, "当前任务已取消，可发送新消息开始新任务。");
				store.interrupt(session.sessionId);
				store.setStatus(session.sessionId, "pausing");
			}
			this.emitInteraction(managed, session);
			if (managed.stopping?.session !== session) {
				const stopping = { session, promise: Promise.resolve() };
				stopping.promise = (async () => {
					await session.abort();
					// abort() cannot see Pi's async input/auth preflight. Drain our
					// outstanding submissions, whose guards abort before agent_start.
					await managed.continuations.get(session);
					await Promise.allSettled([...managed.promptPreflights].filter(([, target]) => target === session).map(([pending]) => pending));
					await session.abort();
					if (store.view(session.sessionId).status === "cancelling") {
						session.clearQueue();
						store.setStatus(session.sessionId, "cancelled");
					} else store.setStatus(session.sessionId, "paused");
				})().finally(() => { if (managed.stopping === stopping) managed.stopping = null; });
				managed.stopping = stopping;
			}
			await managed.stopping.promise;
		} else {
			if (status === "cancelled") throw new CaseServiceError(409, "当前任务已取消，可发送新消息开始新任务。");
			if (status === "pausing" || status === "cancelling" || managed.stopping?.session === session) throw new CaseServiceError(409, "正在停止执行，请稍后继续。");
			if (status === "running" || status === "idle") return store.view(session.sessionId);
			if (store.currentRequest(session.sessionId)?.status === "pending") store.setStatus(session.sessionId, "waiting_user");
			else {
				store.setStatus(session.sessionId, "waiting_user");
				this.scheduleContinuation(managed, true);
			}
		}
		this.emitInteraction(managed, session);
		return store.view(session.sessionId);
	}

	async fork(caseId: string, entryId: string): Promise<{ cancelled: boolean; sessionFile?: string }> {
		const managed = await this.ensureSession(caseId);
		const entry = managed.runtime.session.sessionManager.getEntry(entryId);
		const atAnswer = entry?.type === "custom_message" && entry.customType === "riskmind_user_answer";
		const result = await managed.runtime.fork(entryId, atAnswer ? { position: "at" } : undefined);
		this.broadcast(caseId, "case_updated", { caseId });
		return { cancelled: result.cancelled, sessionFile: managed.runtime.session.sessionFile };
	}

	async getConversationView(caseId: string, sessionPath?: string) {
		const root = this.caseService.caseRoot(caseId);
		const files = this.listSessionFiles(caseId);
		if (sessionPath !== undefined) return this.readHistoryConversation(caseId, files, this.selectHistoryFile(files, sessionPath).path);
		if (isLegacyProject(root) || (!this.sessions.has(caseId) && !this.sessionRestarts.has(caseId) && files.length && !files.some(file => file.compatible))) {
			return this.readHistoryConversation(caseId, files, files[0]?.path);
		}
		const managed = await this.ensureSession(caseId);
		const session = managed.runtime.session;
		const sm = session.sessionManager;
		const activeModel = session.model && await this.isModelConfigured(session.model)
			? {
				provider: session.model.provider,
				id: session.model.id,
				name: session.model.name,
				input: session.model.input,
				supportsImages: session.model.input.includes("image"),
				reasoning: Boolean(session.model.reasoning),
				thinkingLevels: session.model.reasoning ? ["off", "low", "medium", "high"] : ["off"],
			}
			: null;
		const interaction = managed.interactions.view(session.sessionId);
		return {
			readOnly: false,
			sessionId: session.sessionId,
			interaction,
			isStreaming: session.isStreaming,
			isCompacting: session.isCompacting,
			activeModel,
			thinkingLevel: session.thinkingLevel,
			availableThinkingLevels: session.getAvailableThinkingLevels(),
			activeTools: session.getActiveToolNames(),
			messages: this.conversationMessages(caseId, sm.getBranch(), session.isStreaming || ["pausing", "paused", "cancelling", "cancelled"].includes(interaction.status)),
			sessionFiles: this.listSessionFiles(caseId).map(file => ({ ...file, active: Boolean(session.sessionFile && path.resolve(session.sessionFile) === file.path) })),
		};
	}

	private conversationMessages(caseId: string, branch: any[], suppressPendingFailures = false): ConversationMessage[] {
		const messages: ConversationMessage[] = [];
		const omitted = new Set<string>();
		for (const entry of branch) {
			if (entry.type === "context_edit") {
				if (entry.replacement === null) omitted.add(entry.targetId);
				else omitted.delete(entry.targetId);
			}
		}
		// Recovery omissions remain in the audit transcript. A later completed
		// response resolves those attempts; they are no longer fatal chat errors.
		const recovered = new Set<string>();
		let laterResponse = false;
		for (let i = branch.length - 1; i >= 0; i--) {
			const entry = branch[i];
			if (entry.type !== "message" || entry.message?.role !== "assistant") continue;
			if (entry.message.stopReason === "error" && omitted.has(entry.id) && laterResponse) recovered.add(entry.id);
			else if (!["error", "aborted", "length"].includes(entry.message.stopReason)) laterResponse = true;
		}
		const latestUserIndex = branch.findLastIndex(entry => entry.type === "message" && entry.message?.role === "user");

		const presentation = this.attachmentService.presentationResolver(caseId);
		for (let i = 0; i < branch.length; i++) {
			const entry = branch[i];
			if (entry.type === "custom_message" && entry.display) {
				const text = typeof entry.content === "string" ? entry.content : (Array.isArray(entry.content) ? entry.content.filter((block: any) => block.type === "text").map((block: any) => block.text).join("\n") : "");
				messages.push({ entryId: entry.id, role: entry.customType === "riskmind_user_answer" ? "user" : "assistant", text, timestamp: entry.timestamp });
			}
			if (entry.type !== "message") continue;
			const msg: any = entry.message;
			if (!msg || typeof msg !== "object") continue;
			if (msg.role === "user") {
				const text =
					typeof msg.content === "string"
						? msg.content
						: Array.isArray(msg.content)
							? msg.content
									.filter((b: any) => b.type === "text")
									.map((b: any) => b.text)
									.join("\n")
							: "";
				messages.push({ entryId: entry.id, role: "user", ...presentation(text), timestamp: entry.timestamp });
			} else if (msg.role === "assistant") {
				const blocks = Array.isArray(msg.content) ? msg.content : [];
				const text = blocks
					.filter((b: any) => b.type === "text")
					.map((b: any) => b.text)
					.join("\n");
				const thinking = blocks
					.filter((b: any) => b.type === "thinking")
					.map((b: any) => b.thinking)
					.join("\n");
				const toolCalls = blocks
					.filter((b: any) => b.type === "toolCall")
					.map((b: any) => ({ id: b.id, name: b.name, args: b.arguments }));
				messages.push({
					entryId: entry.id,
					role: "assistant",
					text,
					errorMessage: msg.stopReason === "error" && !recovered.has(entry.id) && !(suppressPendingFailures && (i > latestUserIndex || omitted.has(entry.id))) ? String(msg.errorMessage || "模型请求失败，请重试。") : undefined,
					thinking: thinking || undefined,
					toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
					timestamp: entry.timestamp,
				});
			} else if (msg.role === "toolResult") {
				const blocks = Array.isArray(msg.content) ? msg.content : [];
				const text = blocks
					.filter((b: any) => b.type === "text")
					.map((b: any) => b.text)
					.join("\n");
				messages.push({
					entryId: entry.id,
					role: "toolResult",
					text,
					toolResult: {
						toolCallId: msg.toolCallId,
						toolName: msg.toolName,
						isError: Boolean(msg.isError),
						text: text.slice(0, 4000),
						details: msg.details,
					},
					timestamp: entry.timestamp,
				});
			}
		}

		return messages;
	}

    private sessionRecords(file: string): any[] {
        if (!fs.existsSync(file)) return [];
        return fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "").split(/\r?\n/).flatMap(line => {
            try {
                const value = line.trim() ? JSON.parse(line) : null;
                return value && typeof value === "object" && !Array.isArray(value) && typeof value.type === "string" ? [value] : [];
            } catch { return []; }
        });
    }
    private compatibleSession(file: string, root: string): boolean {
        if (!isWithin(realPath(file), realPath(root))) return false;
        const meta = readProjectMetadata(root)!;
        const profile = this.sessionRecords(file).find(entry => entry.type === "custom" && entry.customType === "generic_agent_runtime")?.data;
        return profile?.runtime_profile === GENERIC_RUNTIME_PROFILE && JSON.stringify(profile.capability_ids) === JSON.stringify(meta.capability_ids);
    }
    private sessionDirectory(root: string): string {
        for (const candidate of [path.join(root, "scratch"), path.join(root, "scratch/sessions")]) {
            if (fs.lstatSync(candidate, { throwIfNoEntry: false })?.isSymbolicLink()) throw new CaseServiceError(403, "SESSION_PATH_DENIED: 会话目录不可使用链接");
        }
        return projectPath(root, "scratch/sessions");
    }
    private listSessionFiles(caseId: string) {
        const root = this.caseService.caseRoot(caseId);
        const directory = this.sessionDirectory(root), legacy = isLegacyProject(root);
        return fs.existsSync(directory) ? fs.readdirSync(directory, { withFileTypes: true }).filter(entry => entry.isFile() && !entry.isSymbolicLink() && entry.name.endsWith(".jsonl")).map(entry => {
            const file = projectPath(root, `scratch/sessions/${entry.name}`);
            const compatible = !legacy && this.compatibleSession(file, root);
            const mtime = fs.statSync(file).mtime.toISOString();
            // Git checkout/copy times do not describe when a conversation last ran.
            const recorded = this.sessionRecords(file).findLast(record => typeof record.timestamp === "string" && Number.isFinite(Date.parse(record.timestamp)));
            const updatedAt = recorded ? new Date(recorded.timestamp).toISOString() : undefined;
            return { filename: entry.name, path: file, active: false, compatible, readOnly: !compatible, mtime, updatedAt };
        }).sort((a, b) => (b.updatedAt || "").localeCompare(a.updatedAt || "")
            || b.mtime.localeCompare(a.mtime)
            || (a.filename < b.filename ? -1 : a.filename > b.filename ? 1 : 0)) : [];
    }
    private selectHistoryFile(files: ReturnType<SessionHost["listSessionFiles"]>, requested: string) {
        const selected = files.find(file => file.path === requested || file.filename === requested);
        if (!selected) throw new CaseServiceError(403, "SESSION_PATH_DENIED: 请选择当前项目列出的会话文件");
        return selected;
    }
    private readHistoryConversation(caseId: string, files: ReturnType<SessionHost["listSessionFiles"]>, selected?: string) {
        const records = selected ? this.sessionRecords(selected) : [];
        const entries = records.filter(entry => entry.id && entry.type !== "session"), byId = new Map(entries.map(entry => [entry.id, entry]));
        const branch: any[] = []; let leaf = entries.at(-1); const seen = new Set();
        while (leaf && !seen.has(leaf.id)) { seen.add(leaf.id); branch.unshift(leaf); leaf = byId.get(leaf.parentId); }
        const sessionId = records.find(entry => entry.type === "session")?.id || "";
        const store = this.sessions.get(caseId)?.interactions ?? new AgentInteractionStore(this.caseService.caseRoot(caseId));
        const suppressPendingFailures = ["pausing", "paused", "cancelling", "cancelled"].includes(store.view(sessionId).status);
        return { readOnly: true, sessionId, isStreaming: false, isCompacting: false, activeModel: null, thinkingLevel: "off", availableThinkingLevels: ["off"], activeTools: [] as string[], messages: this.conversationMessages(caseId, branch, suppressPendingFailures), sessionFiles: files.map(file => ({ ...file, active: file.path === selected })), interaction: null };
    }

	async switchSession(caseId: string, sessionPath: string) {
		this.caseService.assertMutable(caseId);
		const selected = this.selectHistoryFile(this.listSessionFiles(caseId), sessionPath);
		if (!selected.compatible) throw new CaseServiceError(409, "INCOMPATIBLE_SESSION: 此历史会话不能在当前配置下执行");
		const managed = await this.ensureSession(caseId);
		const result = await managed.runtime.switchSession(selected.path, { cwdOverride: this.caseService.caseRoot(caseId) });
		this.broadcast(caseId, "case_updated", { caseId });
		return result;
	}

	async deleteCase(caseId: string, ifMatch: string | undefined): Promise<void> {
		const root = this.caseService.assertRecyclable(caseId, ifMatch);
		const sessions = [...this.sessions.values()].filter(session => session.caseRoot === root);
		sessions.forEach(session => this.assertSessionCanBeDeleted(session));
		await this.recycle(caseId, ifMatch, sessions, { projectRoot: root });
	}

	async deleteConversation(caseId: string, sessionPath: string, ifMatch: string | undefined): Promise<{ wasActive: boolean }> {
		const root = this.caseService.assertRecyclable(caseId, ifMatch);
		const selected = this.selectHistoryFile(this.listSessionFiles(caseId), sessionPath);
		if (!selected.compatible) throw new CaseServiceError(409, "此历史对话为只读");
		const sessions = [...this.sessions.values()].filter(managed => {
			const file = managed.runtime.session.sessionFile;
			return managed.caseRoot === root && file && path.resolve(file) === selected.path;
		});
		sessions.forEach(session => this.assertSessionCanBeDeleted(session));
		await this.recycle(caseId, ifMatch, sessions, { session: selected });
		return { wasActive: sessions.length > 0 };
	}

	private assertSessionCanBeDeleted(managed: ManagedCaseSession): void {
		const session = managed.runtime.session;
		const status = managed.interactions.view(session.sessionId).status;
		if (session.isStreaming || session.isCompacting || managed.stopping || managed.promptPreflights.size || managed.continuations.size
			|| ["running", "pausing", "cancelling"].includes(status)) {
			throw new CaseServiceError(409, "请先停止正在运行的任务，再删除。");
		}
	}

	private async recycle(
		caseId: string,
		ifMatch: string | undefined,
		sessions: ManagedCaseSession[],
		target: { projectRoot: string } | { session: { filename: string; path: string } },
	): Promise<void> {
		for (const managed of sessions) this.sessionRestarts.set(managed.caseId, managed.runtime.session.sessionFile ?? null);
		try {
			const closures = await Promise.allSettled(sessions.map(managed => managed.runtime.dispose()));
			for (const closure of closures) if (closure.status === "rejected") throw closure.reason;
			if ("projectRoot" in target) {
				await this.kernelManager.disposeCase(target.projectRoot);
				this.caseService.recycle(caseId, ifMatch);
				this.sessionRestarts.delete(caseId);
				for (const managed of sessions) {
					this.sessionRestarts.delete(managed.caseId);
					this.broadcast(managed.caseId, "project_deleted", { caseId });
				}
			} else {
				this.caseService.recycle(caseId, ifMatch, target.session.filename);
				for (const managed of sessions) this.sessionRestarts.set(managed.caseId, null);
				const root = this.caseService.caseRoot(caseId);
				for (const managed of this.sessions.values()) {
					if (managed.caseRoot === root) this.broadcast(managed.caseId, "conversation_deleted", { sessionPath: target.session.path, wasActive: sessions.includes(managed) });
				}
			}
		} finally {
			for (const managed of sessions) {
				managed.unsubscribe();
				this.sessions.delete(managed.caseId);
				for (const client of managed.clients) client.end();
				managed.clients.clear();
			}
		}
	}

	async notifyDataChanged(caseId: string, invalidateKernelCache = true): Promise<void> {
		if (invalidateKernelCache) {
			try {
				await this.kernelManager.invalidateCaseCache(this.caseService.caseRoot(caseId));
			} catch {
				// Ignore invalid caseId or inactive kernel
			}
		}
		this.broadcast(caseId, "case_updated", { caseId });
	}

	async disposeAll(): Promise<void> {
		this.disposal ??= (async () => {
			await Promise.allSettled(this.sessionLoads.values());
			for (const managed of this.sessions.values()) {
				managed.unsubscribe();
				for (const client of managed.clients) client.end();
				managed.clients.clear();
			}
			try {
				await Promise.all([...this.sessions.values()].map(managed => managed.runtime.dispose()));
			} finally {
				this.sessions.clear();
				await this.kernelManager.disposeAll();
			}
		})();
		await this.disposal;
	}
}
