import * as fs from "node:fs";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { CaseServiceError } from "./case-service.ts";

export type InteractionStatus = "idle" | "running" | "waiting_user" | "pausing" | "paused" | "cancelling" | "cancelled" | "failed";
export interface UserQuestion { id: string; question: string; options?: string[] }
export interface UserRequest {
	id: string;
	sessionId: string;
	toolCallId: string;
	context?: string;
	questions: UserQuestion[];
	status: "pending" | "answered" | "cancelled";
	answers?: Record<string, string>;
	continuation: "pending" | "delivered" | "started";
	createdAt: string;
}
interface InteractionSession {
	status: InteractionStatus;
	requestId: string | null;
	requests: Record<string, UserRequest>;
	revision: number;
	version: number;
	error?: string;
}
export interface InteractionView {
	sessionId: string;
	status: InteractionStatus;
	version: number;
	request: UserRequest | null;
	error?: string;
}

function textValue(value: unknown, name: string, limit: number): string {
	if (typeof value !== "string" || !value.trim() || value.trim().length > limit) throw new CaseServiceError(400, `${name}不能为空，且不能超过 ${limit} 字。`);
	return value.trim();
}

function validateQuestions(input: unknown): { context?: string; questions: UserQuestion[] } {
	if (!input || typeof input !== "object") throw new CaseServiceError(400, "请提供需要询问的问题。");
	const raw = input as Record<string, unknown>;
	if (!Array.isArray(raw.questions) || raw.questions.length < 1 || raw.questions.length > 3) throw new CaseServiceError(400, "每次请询问 1–3 个问题。");
	const ids = new Set<string>();
	const questions = raw.questions.map((item: any): UserQuestion => {
		const id = textValue(item?.id, "问题编号", 64);
		if (!/^[a-zA-Z0-9_-]+$/.test(id) || ["__proto__", "constructor", "prototype"].includes(id) || ids.has(id)) throw new CaseServiceError(400, "问题编号必须唯一，仅包含字母、数字、下划线或短横线。");
		ids.add(id);
		const question = textValue(item.question, "问题", 1000);
		if (item.options === undefined) return { id, question };
		if (!Array.isArray(item.options) || item.options.length < 1 || item.options.length > 6) throw new CaseServiceError(400, "选项数量须为 1–6 个。");
		const options = item.options.map((option: unknown) => textValue(option, "选项", 300));
		if (new Set(options).size !== options.length) throw new CaseServiceError(400, "选项不能重复。");
		return { id, question, options };
	});
	return { context: raw.context === undefined ? undefined : textValue(raw.context, "询问背景", 2000), questions };
}

/** Small, synchronous store: validation and receipt writes are atomic within this host. */
export class AgentInteractionStore {
	private readonly filename: string;
	private readonly sessions: Record<string, InteractionSession>;
	constructor(caseRoot: string) {
		this.filename = path.join(caseRoot, "runtime", "agent-interactions.json");
		if (fs.existsSync(this.filename)) {
			const saved = JSON.parse(fs.readFileSync(this.filename, "utf8"));
			if (saved.version !== 1 || !saved.sessions || typeof saved.sessions !== "object") throw new Error("无法读取会话交互状态，请检查 runtime/agent-interactions.json。");
			this.sessions = saved.sessions;
		} else this.sessions = {};
	}

	private session(sessionId: string): InteractionSession {
		return this.sessions[sessionId] ??= { status: "idle", requestId: null, requests: {}, revision: 0, version: 0 };
	}
	private save(sessionId: string): void {
		const state = this.session(sessionId);
		state.version = (state.version ?? 0) + 1;
		fs.mkdirSync(path.dirname(this.filename), { recursive: true });
		const temporary = `${this.filename}.${randomUUID()}.tmp`;
		try {
			fs.writeFileSync(temporary, JSON.stringify({ version: 1, sessions: this.sessions }, null, 2), "utf8");
			fs.renameSync(temporary, this.filename);
		} finally { if (fs.existsSync(temporary)) fs.unlinkSync(temporary); }
	}

	view(sessionId: string): InteractionView {
		const state = this.session(sessionId);
		const request = this.currentRequest(sessionId);
		return structuredClone({ sessionId, status: state.status, version: state.version ?? 0, request: request && request.continuation !== "started" ? request : null, ...(state.error ? { error: state.error } : {}) });
	}
	currentRequest(sessionId: string): UserRequest | null {
		const state = this.session(sessionId);
		return state.requestId ? state.requests[state.requestId] || null : null;
	}
	revision(sessionId: string): number { return this.session(sessionId).revision; }
	interrupt(sessionId: string): void { this.session(sessionId).revision++; this.save(sessionId); }
	setStatus(sessionId: string, status: InteractionStatus, error?: string): void {
		const state = this.session(sessionId);
		if (state.status === status && state.error === error) return;
		state.status = status;
		state.error = error;
		this.save(sessionId);
	}
	recover(sessionId: string): void {
		const state = this.session(sessionId);
		const request = this.currentRequest(sessionId);
		if (state.status === "cancelling") this.setStatus(sessionId, "cancelled");
		if (state.status === "running" || state.status === "pausing" || (state.status === "waiting_user" && request?.status === "answered")) {
			this.setStatus(sessionId, "paused", "上次执行已中断，点击继续即可接着处理。");
		}
	}
	blocked(sessionId: string): boolean {
		const state = this.session(sessionId);
		return ["waiting_user", "pausing", "paused", "cancelling", "cancelled"].includes(state.status);
	}

	ask(sessionId: string, toolCallId: string, input: unknown): UserRequest {
		const questions = validateQuestions(input);
		const state = this.session(sessionId);
		const pending = this.currentRequest(sessionId);
		if (pending?.status === "pending") return structuredClone(pending);
		if (["paused", "pausing", "cancelling", "cancelled"].includes(state.status)) throw new CaseServiceError(409, "当前会话已停止，请先继续会话。");
		const request: UserRequest = { id: randomUUID(), sessionId, toolCallId, ...questions, status: "pending", continuation: "pending", createdAt: new Date().toISOString() };
		state.requests[request.id] = request;
		state.requestId = request.id;
		state.status = "waiting_user";
		state.error = undefined;
		this.save(sessionId);
		return structuredClone(request);
	}

	answer(sessionId: string, requestId: string, input: unknown): UserRequest {
		const state = this.session(sessionId);
		const request = state.requests[requestId];
		if (!request) throw new CaseServiceError(404, "这个问题不属于当前会话。");
		if (request.status === "cancelled" || state.status === "cancelling" || state.status === "cancelled") throw new CaseServiceError(409, "这个问题已取消，不能再提交回答。");
		if (!input || typeof input !== "object" || Array.isArray(input)) throw new CaseServiceError(400, "请填写问题的回答。");
		const raw = input as Record<string, unknown>;
		if (Object.keys(raw).length !== request.questions.length || Object.keys(raw).some((id) => !request.questions.some((question) => question.id === id))) throw new CaseServiceError(400, "请回答所有问题，不要提交未知问题。");
		const answers = Object.fromEntries(request.questions.map((question) => [question.id, textValue(raw[question.id], "回答", 4000)]));
		if (request.status === "answered") {
			if (JSON.stringify(request.answers) !== JSON.stringify(answers)) throw new CaseServiceError(409, "已收到另一份回答，请在对话中补充新的要求。");
			return structuredClone(request);
		}
		request.answers = answers;
		request.status = "answered";
		this.save(sessionId);
		return structuredClone(request);
	}
	markContinuation(sessionId: string, requestId: string, continuation: UserRequest["continuation"]): void {
		const request = this.session(sessionId).requests[requestId];
		if (!request || request.status !== "answered") return;
		request.continuation = continuation;
		this.save(sessionId);
	}
	cancel(sessionId: string): void {
		const state = this.session(sessionId);
		state.revision++;
		const request = this.currentRequest(sessionId);
		if (request) request.status = "cancelled";
		state.status = "cancelling";
		state.error = undefined;
		this.save(sessionId);
	}
}
