import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { type AppConfig, loadAppConfig } from "../../../server/config.ts";
import { createRiskMindServer } from "../../../server/index.ts";

export type FixtureReply = { text?: string; thinking?: string; tools?: Array<{ name: string; args: unknown }>; error?: { status: number; message: string } };
export type FixtureScript = (body: any, step: number) => FixtureReply | Promise<FixtureReply>;

// Only the remote model transport is replaced. The HTTP app, Pi tool loop,
// session history, interaction persistence and generated files stay real.
export async function createInteractionFixture(overrides: Partial<AppConfig> = {}) {
	const parent = path.resolve(fileURLToPath(new URL("../../../", import.meta.url)));
	const root = fs.mkdtempSync(path.join(parent, ".interaction-test-"));
	const requests: Array<{ caseId: string; body: any }> = [];
	const scripts = new Map<string, { script: FixtureScript; step: number }>();
	let nextCase = 0;
	const provider = http.createServer(async (req, res) => {
		const chunks: Buffer[] = [];
		for await (const chunk of req) chunks.push(Buffer.from(chunk));
		const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
		const caseId = JSON.stringify(body.messages).match(/Case ID: ([\w-]+)/)?.[1] || "unknown";
		requests.push({ caseId, body });
		const entry = scripts.get(caseId);
		const reply = entry ? await entry.script(body, entry.step++) : { text: "测试回复。" };
		if (res.destroyed) return;
		if (reply.error) {
			res.writeHead(reply.error.status, { "Content-Type": "application/json" });
			res.end(JSON.stringify({ error: { message: reply.error.message } }));
			return;
		}
		res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
		const common = { id: `fixture-${requests.length}`, object: "chat.completion.chunk", created: 1, model: "interaction-fixture" };
		if (reply.thinking) {
			res.write(`data: ${JSON.stringify({ ...common, choices: [{ index: 0, delta: { role: "assistant", reasoning_content: reply.thinking }, finish_reason: null }] })}\n\n`);
		}
		const delta = reply.tools?.length
			? { role: "assistant", tool_calls: reply.tools.map((tool, index) => ({ index, id: `call-${requests.length}-${index}`, type: "function", function: { name: tool.name, arguments: JSON.stringify(tool.args) } })) }
			: { role: "assistant", content: reply.text || "已完成。" };
		res.write(`data: ${JSON.stringify({ ...common, choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`);
		res.write(`data: ${JSON.stringify({ ...common, choices: [{ index: 0, delta: {}, finish_reason: reply.tools?.length ? "tool_calls" : "stop" }] })}\n\n`);
		res.end("data: [DONE]\n\n");
	});
	await new Promise<void>((resolve) => provider.listen(0, "127.0.0.1", resolve));
	const providerAddress = provider.address();
	assert.ok(providerAddress && typeof providerAddress === "object");
	const agentDir = path.join(root, "agent");
	fs.mkdirSync(agentDir);
	fs.writeFileSync(path.join(agentDir, "models.json"), JSON.stringify({ providers: {
		"interaction-fixture": { baseUrl: `http://127.0.0.1:${providerAddress.port}/v1`, api: "openai-completions", apiKey: "local-fixture-key", models: [
			{ id: "interaction-fixture", name: "本地交互测试", reasoning: false, input: ["text"], contextWindow: 32768, maxTokens: 2048, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } },
			{ id: "interaction-alternate", name: "本地备用模型", reasoning: false, input: ["text"], contextWindow: 32768, maxTokens: 2048, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } },
			{ id: "interaction-reasoning", name: "本地推理模型", reasoning: true, input: ["text"], contextWindow: 32768, maxTokens: 2048, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } },
			{ id: "interaction-vision", name: "本地图表测试", reasoning: false, input: ["text", "image"], contextWindow: 32768, maxTokens: 2048, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } },
		] },
	} }));
	fs.writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify({ defaultProvider: "interaction-fixture", defaultModel: "interaction-fixture" }));
	const config: AppConfig = { ...loadAppConfig(), vknow: undefined, ...overrides, host: "127.0.0.1", port: 0, workbenchRoot: path.join(root, "workbench"), uploadsRoot: path.join(root, "uploads"), agentDir };
	let app = createRiskMindServer(config);
	let url = "";
	async function listen() {
		await new Promise<void>((resolve) => app.server.listen(0, "127.0.0.1", resolve));
		const address = app.server.address();
		assert.ok(address && typeof address === "object");
		url = `http://127.0.0.1:${address.port}`;
	}
	await listen();
	return {
		root, config, requests, scripts,
		get app() { return app; },
		get url() { return url; },
		async createCase(script?: FixtureScript) {
			const id = `interaction-case-${++nextCase}`;
			const response = await fetch(`${url}/api/v2/cases`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ caseId: id, goal: "通用报告交互测试" }) });
			assert.equal(response.status, 201, await response.text());
			if (script) scripts.set(id, { script, step: 0 });
			return id;
		},
		async json(caseId: string, route = "", body?: unknown) {
			return fetch(`${url}/api/v2/cases/${caseId}${route ? `/${route}` : ""}`, body === undefined ? {} : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
		},
		async restart() { await app.close(); app = createRiskMindServer(config); await listen(); },
		async close() {
			await app.close();
			provider.closeAllConnections();
			await new Promise<void>((resolve) => provider.close(() => resolve()));
			const relative = path.relative(parent, path.resolve(root));
			assert.ok(relative.startsWith(".interaction-test-") && !relative.includes(path.sep));
			// Windows releases a terminated Python process's cwd after kill returns.
			// Retry only this fixture's checked root; persistent failures still fail teardown.
			fs.rmSync(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
		},
	};
}

export type InteractionFixture = Awaited<ReturnType<typeof createInteractionFixture>>;

export async function runAndSettle(fixture: InteractionFixture, caseId: string, action: () => Promise<Response>) {
	const managed = await fixture.app.sessionHost.ensureSession(caseId);
	let unsubscribe = () => {};
	let timer: ReturnType<typeof setTimeout>;
	const settled = new Promise<void>((resolve, reject) => {
		timer = setTimeout(() => { unsubscribe(); reject(new Error("The local Pi run did not settle")); }, 12_000);
		unsubscribe = managed.runtime.session.subscribe((event) => {
			if (event.type === "agent_settled") { clearTimeout(timer); unsubscribe(); resolve(); }
		});
	});
	try {
		const response = await action();
		assert.equal(response.status, 200, await response.clone().text());
		await settled;
		return await (await fixture.json(caseId)).json();
	} finally { clearTimeout(timer!); unsubscribe(); }
}
