import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import * as zlib from "node:zlib";
import { after, before, describe, it } from "node:test";
import { KernelManager } from "../../extensions/agent-workspace/python-kernel-client.ts";
import { CaseService } from "../../server/case-service.ts";
import { type AppConfig, loadAppConfig } from "../../server/config.ts";
import { createRiskMindServer } from "../../server/index.ts";
import { SessionHost } from "../../server/session-host.ts";

// The provider fixture replaces only the external model transport. Uploads,
// Pi prompt construction, session persistence and Python file reads stay real.
const PNG = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAIAAAAmkwkpAAAAE0lEQVR4nGOUS3FjgAEmOAsvBwAn7ADQ7Yx3UgAAAABJRU5ErkJggg==",
	"base64",
);

describe("Chat image and data attachments", { concurrency: false }, () => {
	let root: string;
	let cfg: AppConfig;
	let app: ReturnType<typeof createRiskMindServer>;
	let provider: http.Server;
	let baseUrl: string;
	let nextCase = 0;
	const requests: any[] = [];
	let providerBlock: { entered: () => void; release: Promise<void> } | null = null;
	let providerFailure: { status: number; message: string } | null = null;

	before(async () => {
		root = fs.mkdtempSync(path.join(os.tmpdir(), "rmv2-attachments-"));
		provider = http.createServer(async (req, res) => {
			const chunks: Buffer[] = [];
			for await (const chunk of req) chunks.push(Buffer.from(chunk));
			requests.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
			const block = providerBlock;
			providerBlock = null;
			if (block) { block.entered(); await block.release; }
			const failure = providerFailure;
			providerFailure = null;
			if (failure) {
				res.writeHead(failure.status, { "Content-Type": "application/json" });
				res.end(JSON.stringify({ error: { message: failure.message } }));
				return;
			}
			res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
			const common = { id: "attachment-fixture", object: "chat.completion.chunk", created: 1, model: "fixture-vision" };
			res.write(`data: ${JSON.stringify({ ...common, choices: [{ index: 0, delta: { role: "assistant", content: "附件已收到。" }, finish_reason: null }] })}\n\n`);
			res.write(`data: ${JSON.stringify({ ...common, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`);
			res.end("data: [DONE]\n\n");
		});
		await new Promise<void>((resolve) => provider.listen(0, "127.0.0.1", resolve));
		const providerAddress = provider.address();
		assert.ok(providerAddress && typeof providerAddress === "object");
		const agentDir = path.join(root, "agent");
		fs.mkdirSync(agentDir);
		fs.writeFileSync(path.join(agentDir, "models.json"), JSON.stringify({
			providers: {
				"attachment-fixture": {
					baseUrl: `http://127.0.0.1:${providerAddress.port}/v1`,
					api: "openai-completions",
					apiKey: "local-fixture-key",
					models: [
						{ id: "fixture-vision", name: "Fixture vision", reasoning: false, input: ["text", "image"], contextWindow: 32768, maxTokens: 2048, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } },
						{ id: "fixture-text", name: "Fixture text", reasoning: false, input: ["text"], contextWindow: 32768, maxTokens: 2048, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } },
					],
				},
			},
		}));
		fs.writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify({ defaultProvider: "attachment-fixture", defaultModel: "fixture-vision" }));
		fs.writeFileSync(path.join(agentDir, "auth.json"), JSON.stringify({ anthropic: { type: "api_key", key: "local-auth-catalog-fixture" } }));
		cfg = { ...loadAppConfig(), port: 0, workbenchRoot: path.join(root, "workbench"), uploadsRoot: path.join(root, "workbench", "_uploads"), agentDir };
		fs.mkdirSync(cfg.uploadsRoot, { recursive: true });
		app = createRiskMindServer(cfg);
		await new Promise<void>((resolve) => app.server.listen(0, "127.0.0.1", resolve));
		const address = app.server.address();
		assert.ok(address && typeof address === "object");
		baseUrl = `http://127.0.0.1:${address.port}`;
	});

	after(async () => {
		await app?.sessionHost.disposeAll();
		await new Promise<void>((resolve) => app?.server.close(() => resolve()));
		await new Promise<void>((resolve) => provider?.close(() => resolve()));
		const relative = path.relative(path.resolve(os.tmpdir()), path.resolve(root));
		assert.ok(relative && !relative.startsWith("..") && !path.isAbsolute(relative));
		fs.rmSync(root, { recursive: true, force: true });
	});

	async function createCase(): Promise<string> {
		const id = `attachment-case-${++nextCase}`;
		const response = await fetch(`${baseUrl}/api/v2/cases`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ caseId: id, goal: "附件测试" }) });
		assert.equal(response.status, 201, await response.text());
		return id;
	}

	async function upload(caseId: string, files: Array<{ name: string; bytes: Buffer | string; type?: string }>) {
		const body = new FormData();
		for (const file of files) body.append("files", new Blob([typeof file.bytes === "string" ? file.bytes : new Uint8Array(file.bytes)], { type: file.type || "application/octet-stream" }), file.name);
		return fetch(`${baseUrl}/api/v2/cases/${caseId}/attachments`, { method: "POST", body });
	}

	async function sendAndSettle(caseId: string, message: string, attachmentIds: string[], modelId = "fixture-vision") {
		const managed = await app.sessionHost.ensureSession(caseId);
		let unsubscribe = () => {};
		let timer: ReturnType<typeof setTimeout>;
		const settled = new Promise<void>((resolve, reject) => {
			timer = setTimeout(() => reject(new Error("Local provider did not settle")), 15_000);
			unsubscribe = managed.runtime.session.subscribe((event) => {
				if (event.type === "agent_settled") { clearTimeout(timer); unsubscribe(); resolve(); }
			});
		});
		try {
			const response = await fetch(`${baseUrl}/api/v2/cases/${caseId}/chat`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ message, attachmentIds, provider: "attachment-fixture", modelId }) });
			assert.equal(response.status, 200, await response.text());
			await settled;
		} finally { clearTimeout(timer!); unsubscribe(); }
		const response = await fetch(`${baseUrl}/api/v2/cases/${caseId}`);
		assert.equal(response.status, 200);
		return (await response.json()).conversation;
	}

	it("offers authenticated vision models alongside a preferred custom provider", async () => {
		const response = await fetch(`${baseUrl}/api/v2/models`);
		assert.equal(response.status, 200);
		const { models } = await response.json();
		assert.ok(models.some((model: any) => model.provider === "attachment-fixture" && model.id === "fixture-text"));
		assert.ok(models.some((model: any) => model.provider === "anthropic" && model.supportsImages), "Authenticated vision models should remain selectable for image attachments");
	});

	it("does not treat credentials for a different Anthropic-compatible endpoint as configured Claude access", async (t) => {
		const agentDir = path.join(root, "compatibility-agent");
		fs.mkdirSync(agentDir);
		fs.copyFileSync(path.join(cfg.agentDir, "models.json"), path.join(agentDir, "models.json"));
		fs.copyFileSync(path.join(cfg.agentDir, "settings.json"), path.join(agentDir, "settings.json"));
		const savedBase = process.env.ANTHROPIC_BASE_URL;
		const savedToken = process.env.ANTHROPIC_AUTH_TOKEN;
		const savedKey = process.env.ANTHROPIC_API_KEY;
		process.env.ANTHROPIC_BASE_URL = "https://api.deepseek.com/anthropic";
		process.env.ANTHROPIC_AUTH_TOKEN = "local-compatibility-endpoint-fixture";
		delete process.env.ANTHROPIC_API_KEY;
		const host = new SessionHost({ ...cfg, agentDir }, new CaseService(cfg));
		try {
			const models = await host.listAvailableModels();
			assert.ok(models.some((model) => model.provider === "attachment-fixture" && model.supportsImages));
			assert.ok(!models.some((model) => model.provider === "anthropic"), "A different endpoint's token must not expose unconfigured Claude models");
			const caseId = await createCase();
			await assert.rejects(host.sendChat(caseId, "检查接口", { provider: "anthropic", modelId: "claude-haiku-4-5" }), (error: any) => error.status === 400);
			await t.test("ignores an incompatible preferred model when opening a default session", async () => {
				fs.writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify({ defaultProvider: "anthropic", defaultModel: "claude-haiku-4-5" }));
				const conversation = await host.getConversationView(await createCase());
				assert.equal(conversation.activeModel?.provider, "attachment-fixture");
			});
			await t.test("filters incompatible models from the default fallback", async () => {
				fs.writeFileSync(path.join(agentDir, "settings.json"), "{}");
				const conversation = await host.getConversationView(await createCase());
				assert.equal(conversation.activeModel?.provider, "attachment-fixture");
			});
			await t.test("keeps a project readable and rejects sending when the catalog has no compatible model", async (subtest) => {
				// Restrict the authenticated catalog only; session construction and endpoint checks stay real.
				const runtime = await (host as any).getModelRuntime();
				const incompatible = runtime.getModel("anthropic", "claude-haiku-4-5");
				assert.ok(incompatible);
				subtest.mock.method(runtime, "getAvailable", async () => [incompatible]);
				const caseId = await createCase();
				const conversation = await host.getConversationView(caseId);
				assert.equal(conversation.activeModel, null);
				const managed = await host.ensureSession(caseId);
				const prompt = subtest.mock.method(managed.runtime.session, "prompt", async () => { throw new Error("An incompatible model must not receive a prompt"); });
				await assert.rejects(host.sendChat(caseId, "检查接口"), (error: any) => error.status === 400);
				assert.equal(prompt.mock.callCount(), 0);
			});
		} finally {
			await host.disposeAll();
			for (const [key, value] of [["ANTHROPIC_BASE_URL", savedBase], ["ANTHROPIC_AUTH_TOKEN", savedToken], ["ANTHROPIC_API_KEY", savedKey]]) {
				if (value === undefined) delete process.env[key!]; else process.env[key!] = value;
			}
		}
	});

	it("saves a mixed upload into its project and serves the original bytes", async () => {
		const caseId = await createCase();
		const response = await upload(caseId, [{ name: "截图.png", bytes: PNG, type: "image/png" }, { name: "收入.csv", bytes: "income,flag\n100,0\n200,1\n", type: "text/csv" }]);
		assert.equal(response.status, 201, await response.clone().text());
		const { attachments } = await response.json();
		assert.equal(attachments.length, 2);
		assert.equal(attachments[0].name, "截图.png");
		assert.equal(attachments[0].kind, "image");
		assert.equal(attachments[1].kind, "data");
		assert.match(attachments[1].relPath, /^inputs\/raw\//);
		assert.equal(fs.readFileSync(path.join(cfg.workbenchRoot, caseId, attachments[1].relPath), "utf8"), "income,flag\n100,0\n200,1\n");
		const image = await fetch(`${baseUrl}${attachments[0].url}`);
		assert.equal(image.status, 200);
		assert.equal(image.headers.get("content-type"), "image/png");
		assert.deepEqual(Buffer.from(await image.arrayBuffer()), PNG);
		assert.equal(image.headers.get("content-disposition"), null);
		const kernel = new KernelManager(cfg.pythonExe, cfg.workerScriptPath);
		try {
			const result = await kernel.get(path.join(cfg.workbenchRoot, caseId)).exec(`table = load_raw_df(${JSON.stringify(path.basename(attachments[1].relPath))})\nprint(int(table['income'].sum()))`, "读取聊天附件", 30_000);
			assert.equal(result.ok, true, result.error || result.stderr);
			assert.match(result.stdout, /300/);
		} finally { await kernel.disposeAll(); }
	});

	it("sends an attachment-only image to the real Pi provider boundary and restores its transcript", async () => {
		const caseId = await createCase();
		const response = await upload(caseId, [{ name: "screenshot.png", bytes: PNG, type: "image/png" }]);
		assert.equal(response.status, 201, await response.clone().text());
		const { attachments } = await response.json();
		const beforeRequests = requests.length;
		const conversation = await sendAndSettle(caseId, "", [attachments[0].id]);
		assert.equal(requests.length, beforeRequests + 1);
		const userInput = requests.at(-1).messages.find((message: any) => message.role === "user");
		const imagePart = userInput.content.find((part: any) => part.type === "image_url");
		assert.match(imagePart.image_url.url, /^data:image\/png;base64,/);
		assert.ok(imagePart.image_url.url.length > 30);
		const user = conversation.messages.find((message: any) => message.role === "user");
		assert.equal(user.attachments[0].id, attachments[0].id);
		assert.equal(user.attachments[0].name, "screenshot.png");
		assert.ok(user.text.length > 0);
		const restored = new SessionHost(cfg, new CaseService(cfg));
		try {
			const history = await restored.getConversationView(caseId);
			assert.equal(history.messages.find((message) => message.role === "user")?.attachments?.[0]?.id, attachments[0].id);
		} finally { await restored.disposeAll(); }
	});

	it("preserves the user caption while giving the Agent the data path", async () => {
		const caseId = await createCase();
		const response = await upload(caseId, [{ name: "customers.csv", bytes: "income,flag\n300,0\n" }]);
		assert.equal(response.status, 201, await response.clone().text());
		const { attachments } = await response.json();
		const conversation = await sendAndSettle(caseId, "请检查收入列", [attachments[0].id], "fixture-text");
		const userInput = requests.at(-1).messages.find((message: any) => message.role === "user");
		const prompt = typeof userInput.content === "string" ? userInput.content : userInput.content.map((part: any) => part.text || "").join("\n");
		assert.ok(prompt.includes(attachments[0].relPath));
		assert.match(prompt, /load_raw_df/);
		assert.ok(!prompt.includes("income,flag\n300,0"));
		const user = conversation.messages.find((message: any) => message.role === "user");
		assert.equal(user.text, "请检查收入列");
		assert.equal(user.attachments[0].name, "customers.csv");
	});

	it("keeps existing data when another attachment has the same filename", async () => {
		const caseId = await createCase();
		const first = await upload(caseId, [{ name: "same.csv", bytes: "value\n1\n" }]);
		assert.equal(first.status, 201);
		const firstAttachment = (await first.json()).attachments[0];
		const second = await upload(caseId, [{ name: "same.csv", bytes: "value\n2\n" }]);
		assert.equal(second.status, 201);
		const secondAttachment = (await second.json()).attachments[0];
		assert.notEqual(firstAttachment.relPath, secondAttachment.relPath);
		assert.equal(fs.readFileSync(path.join(cfg.workbenchRoot, caseId, firstAttachment.relPath), "utf8"), "value\n1\n");
		assert.equal(fs.readFileSync(path.join(cfg.workbenchRoot, caseId, secondAttachment.relPath), "utf8"), "value\n2\n");
	});

	it("rejects historical data whose backing file was replaced through data management", async () => {
		const caseId = await createCase();
		const uploaded = await upload(caseId, [{ name: "customers.csv", bytes: "value\n1\n" }]);
		assert.equal(uploaded.status, 201);
		const attachment = (await uploaded.json()).attachments[0];
		await sendAndSettle(caseId, "分析这份客户表", [attachment.id], "fixture-text");
		const replacement = new FormData();
		replacement.append("files", new Blob(["value\n9\n"]), path.basename(attachment.relPath));
		const changed = await fetch(`${baseUrl}/api/v2/cases/${caseId}/raw-files`, { method: "POST", body: replacement });
		assert.equal(changed.status, 200, await changed.clone().text());
		const download = await fetch(`${baseUrl}${attachment.url}`);
		assert.equal(download.status, 409, "Historical attachment IDs must not silently serve replacement bytes");
		const count = requests.length;
		const reused = await fetch(`${baseUrl}/api/v2/cases/${caseId}/chat`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ message: "再次分析旧附件", attachmentIds: [attachment.id] }) });
		assert.equal(reused.status, 409);
		assert.equal(requests.length, count);
		const history = await app.sessionHost.getConversationView(caseId);
		assert.equal(history.messages.find((message) => message.role === "user")?.attachments?.[0]?.id, attachment.id);
	});

	it("rejects a mixed batch with an unsupported file without saving its valid siblings", async () => {
		const caseId = await createCase();
		const priorUploads = fs.readdirSync(cfg.uploadsRoot);
		const response = await upload(caseId, [{ name: "valid.csv", bytes: "value\n1\n" }, { name: "program.exe", bytes: "not executable" }]);
		assert.equal(response.status, 400, await response.clone().text());
		assert.deepEqual(fs.readdirSync(path.join(cfg.workbenchRoot, caseId, "inputs", "raw")), []);
		assert.deepEqual(fs.readdirSync(cfg.uploadsRoot), priorUploads);
	});

	it("rejects fake image bytes, empty files, too many files and oversized images", async () => {
		const caseId = await createCase();
		const priorUploads = fs.readdirSync(cfg.uploadsRoot);
		const corruptPng = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a2S0AAAAASUVORK5CYII=", "base64");
		for (const file of [{ name: "fake.png", bytes: "plain text" }, { name: "corrupt.png", bytes: corruptPng }, { name: "empty.csv", bytes: "" }]) {
			const response = await upload(caseId, [file]);
			assert.equal(response.status, 400, await response.clone().text());
		}
		const many = await upload(caseId, Array.from({ length: 11 }, (_, index) => ({ name: `file-${index}.csv`, bytes: "value\n1\n" })));
		assert.equal(many.status, 400);
		const large = await upload(caseId, [{ name: "large.png", bytes: Buffer.concat([PNG, Buffer.alloc(10 * 1024 * 1024)]), type: "image/png" }]);
		assert.equal(large.status, 413, await large.clone().text());
		assert.deepEqual(fs.readdirSync(path.join(cfg.workbenchRoot, caseId, "inputs", "raw")), []);
		assert.deepEqual(fs.readdirSync(cfg.uploadsRoot), priorUploads);
	});

	it("rejects references belonging to another project before contacting the model", async () => {
		const owner = await createCase();
		const other = await createCase();
		const uploaded = await upload(owner, [{ name: "owner.csv", bytes: "value\n1\n" }]);
		assert.equal(uploaded.status, 201);
		const attachment = (await uploaded.json()).attachments[0];
		const count = requests.length;
		const response = await fetch(`${baseUrl}/api/v2/cases/${other}/chat`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ message: "分析附件", attachmentIds: [attachment.id] }) });
		assert.equal(response.status, 400, await response.clone().text());
		assert.equal(requests.length, count);
	});

	it("ignores old split filenames in generic projects while keeping the Python host boundary", async () => {
		const caseId = await createCase();
		const initial = await upload(caseId, [{ name: "before.csv", bytes: "value\n1\n" }]);
		assert.equal(initial.status, 201);
		const attachment = (await initial.json()).attachments[0];
		fs.mkdirSync(path.join(cfg.workbenchRoot, caseId, "work", "data"), { recursive: true });
		fs.writeFileSync(path.join(cfg.workbenchRoot, caseId, "work", "data", "evaluation.parquet"), "locked");
		const fresh = await upload(caseId, [{ name: "after.csv", bytes: "value\n2\n" }]);
		assert.equal(fresh.status, 201);
		await sendAndSettle(caseId, "分析附件", [attachment.id]);
		const downloaded = await fetch(`${baseUrl}${attachment.url}`);
		assert.equal(downloaded.status, 200);
		const kernel = new KernelManager(cfg.pythonExe, cfg.workerScriptPath);
		try {
			const result = await kernel.get(path.join(cfg.workbenchRoot, caseId)).exec(`import urllib.request, urllib.error\ntry:\n    urllib.request.urlopen(${JSON.stringify(`${baseUrl}${attachment.url}`)})\nexcept urllib.error.HTTPError as error:\n    print(error.code)`, "验证附件下载隔离", 30_000);
			assert.equal(result.ok, false);
			assert.match(result.error!, /WORKSPACE_NETWORK_DENIED/);
		} finally { await kernel.disposeAll(); }
		const image = await upload(caseId, [{ name: "after.png", bytes: PNG, type: "image/png" }]);
		assert.equal(image.status, 201, await image.clone().text());
		const imageAttachment = (await image.json()).attachments[0];
		assert.equal((await fetch(`${baseUrl}${imageAttachment.url}`)).status, 200);
	});

	it("keeps saved images retryable when a text-only model cannot accept them", async () => {
		const caseId = await createCase();
		const response = await upload(caseId, [{ name: "retry.png", bytes: PNG, type: "image/png" }]);
		assert.equal(response.status, 201);
		const attachment = (await response.json()).attachments[0];
		const count = requests.length;
		const rejected = await fetch(`${baseUrl}/api/v2/cases/${caseId}/chat`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ message: "查看截图", attachmentIds: [attachment.id], provider: "attachment-fixture", modelId: "fixture-text" }) });
		assert.equal(rejected.status, 400, await rejected.clone().text());
		assert.equal(requests.length, count);
		const conversation = await sendAndSettle(caseId, "查看截图", [attachment.id]);
		assert.equal(conversation.messages.filter((message: any) => message.role === "user").length, 1);
		assert.equal(conversation.messages.find((message: any) => message.role === "user").attachments[0].id, attachment.id);
	});

	it("exposes a model request failure in restored history while keeping its attachments reusable", async () => {
		const caseId = await createCase();
		const uploaded = await upload(caseId, [{ name: "denied.png", bytes: PNG, type: "image/png" }]);
		assert.equal(uploaded.status, 201);
		const attachment = (await uploaded.json()).attachments[0];
		providerFailure = { status: 403, message: "Vision request denied by provider" };
		const failed = await sendAndSettle(caseId, "检查附件", [attachment.id]);
		const assistant = failed.messages.find((message: any) => message.role === "assistant");
		assert.match(assistant.errorMessage || "", /403.*Vision request denied by provider/, "A denied vision request must remain visible instead of a blank assistant response");
		assert.equal(failed.messages.find((message: any) => message.role === "user").attachments[0].id, attachment.id);
		const restored = new SessionHost(cfg, new CaseService(cfg));
		try {
			const history = await restored.getConversationView(caseId);
			assert.match(history.messages.find((message) => message.role === "assistant")?.errorMessage || "", /403/);
		} finally { await restored.disposeAll(); }
		await sendAndSettle(caseId, "检查附件", [attachment.id]);
		const retry = requests.at(-1).messages.filter((message: any) => message.role === "user").at(-1);
		assert.equal(retry.content.filter((part: any) => part.type === "image_url").length, 1);
	});

	it("associates a live model failure with its executed image message instead of a queued follow-up", async () => {
		const caseId = await createCase();
		const uploaded = await upload(caseId, [{ name: "failed-request.png", bytes: PNG, type: "image/png" }]);
		assert.equal(uploaded.status, 201);
		const attachment = (await uploaded.json()).attachments[0];
		const managed = await app.sessionHost.ensureSession(caseId);
		let unblock = () => {};
		let entered = () => {};
		const providerEntered = new Promise<void>((resolve) => { entered = resolve; });
		providerBlock = { entered, release: new Promise<void>((resolve) => { unblock = resolve; }) };
		providerFailure = { status: 403, message: "Executed image request denied" };
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), 15_000);
		let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
		try {
			const stream = await fetch(`${baseUrl}/api/v2/cases/${caseId}/events`, { signal: controller.signal });
			assert.equal(stream.status, 200);
			reader = stream.body!.getReader();
			const errorEvent = (async () => {
				const decoder = new TextDecoder();
				let buffer = "";
				while (true) {
					const chunk = await reader!.read();
					if (chunk.done) throw new Error("SSE ended before the model failure");
					buffer += decoder.decode(chunk.value, { stream: true });
					let end: number;
					while ((end = buffer.indexOf("\n\n")) >= 0) {
						const frame = buffer.slice(0, end);
						buffer = buffer.slice(end + 2);
						if (frame.startsWith("event: error\n")) return JSON.parse(frame.slice(frame.indexOf("data: ") + 6));
					}
				}
			})();
			void errorEvent.catch(() => {});
			const first = await fetch(`${baseUrl}/api/v2/cases/${caseId}/chat`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ message: "分析图片 A", attachmentIds: [attachment.id], provider: "attachment-fixture", modelId: "fixture-vision" }) });
			assert.equal(first.status, 200, await first.clone().text());
			await providerEntered;
			const queued = await fetch(`${baseUrl}/api/v2/cases/${caseId}/chat`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ message: "补充消息 B", streamingBehavior: "followUp", provider: "attachment-fixture", modelId: "fixture-vision" }) });
			assert.equal(queued.status, 200, await queued.clone().text());
			assert.equal(managed.runtime.session.messages.some((message: any) => message.role === "user" && JSON.stringify(message.content).includes("补充消息 B")), false, "The accepted follow-up must still be queued while A is executing");
			unblock();
			const failure = await errorEvent;
			assert.match(failure.message, /403.*Executed image request denied/);
			assert.equal(failure.retryMessage?.caseId, caseId);
			assert.equal(failure.retryMessage?.text, "分析图片 A");
			assert.deepEqual(failure.retryMessage?.attachments.map((item: any) => item.id), [attachment.id]);
		} finally {
			unblock();
			controller.abort();
			clearTimeout(timer);
			await reader?.cancel().catch(() => {});
			await app.sessionHost.abort(caseId);
			providerBlock = null;
			providerFailure = null;
		}
	});

	it("preserves queued images by rejecting model changes during an active response", async () => {
		const caseId = await createCase();
		const uploaded = await upload(caseId, [{ name: "queued.png", bytes: PNG, type: "image/png" }]);
		assert.equal(uploaded.status, 201);
		const attachment = (await uploaded.json()).attachments[0];
		const managed = await app.sessionHost.ensureSession(caseId);
		let unblock = () => {};
		let entered = () => {};
		const providerEntered = new Promise<void>((resolve) => { entered = resolve; });
		providerBlock = { entered, release: new Promise<void>((resolve) => { unblock = resolve; }) };
		let unsubscribe = () => {};
		let timer: ReturnType<typeof setTimeout>;
		const settled = new Promise<void>((resolve, reject) => {
			timer = setTimeout(() => reject(new Error("Queued image provider did not settle")), 15_000);
			unsubscribe = managed.runtime.session.subscribe((event) => {
				if (event.type === "agent_settled") { clearTimeout(timer); unsubscribe(); resolve(); }
			});
		});
		const count = requests.length;
		try {
			const first = await fetch(`${baseUrl}/api/v2/cases/${caseId}/chat`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ message: "先处理当前请求", provider: "attachment-fixture", modelId: "fixture-vision" }) });
			assert.equal(first.status, 200);
			await providerEntered;
			const queued = await fetch(`${baseUrl}/api/v2/cases/${caseId}/chat`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ message: "随后检查这张图", attachmentIds: [attachment.id], streamingBehavior: "followUp", provider: "attachment-fixture", modelId: "fixture-vision" }) });
			assert.equal(queued.status, 200, await queued.clone().text());
			const switched = await fetch(`${baseUrl}/api/v2/cases/${caseId}/chat`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ message: "使用另一个模型", streamingBehavior: "followUp", provider: "attachment-fixture", modelId: "fixture-text" }) });
			assert.equal(switched.status, 409, "Switching models must not silently strip an accepted queued image");
		} finally {
			unblock();
			try { await settled; } finally { clearTimeout(timer!); unsubscribe(); providerBlock = null; }
		}
		assert.equal(requests.length, count + 2);
		assert.equal(requests.at(-1).model, "fixture-vision");
		const imageMessage = requests.at(-1).messages.filter((message: any) => message.role === "user").at(-1);
		assert.equal(imageMessage.content.filter((part: any) => part.type === "image_url").length, 1);
		await sendAndSettle(caseId, "现在切换模型", [], "fixture-text");
		assert.equal(requests.at(-1).model, "fixture-text");
	});

	it("preserves original uploaded image bytes while resizing oversized image attachments for the model", async () => {
		const width = 500;
		const height = 500;
		const raw = Buffer.alloc(height * (1 + width * 3));
		let seed = 0x12345678;
		for (let y = 0; y < height; y++) {
			const rowStart = y * (1 + width * 3);
			raw[rowStart] = 0; // filter type None
			for (let x = 0; x < width * 3; x++) {
				seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
				raw[rowStart + 1 + x] = seed >>> 24;
			}
		}
		const crc32 = (buf: Buffer): number => {
			let c = 0xffffffff;
			for (const b of buf) {
				c ^= b;
				for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
			}
			return (c ^ 0xffffffff) >>> 0;
		};
		const chunk = (type: string, data: Buffer): Buffer => {
			const typeBuf = Buffer.from(type, "ascii");
			const lenBuf = Buffer.alloc(4);
			lenBuf.writeUInt32BE(data.length, 0);
			const crcBuf = Buffer.alloc(4);
			crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
			return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
		};
		const ihdr = Buffer.alloc(13);
		ihdr.writeUInt32BE(width, 0);
		ihdr.writeUInt32BE(height, 4);
		ihdr[8] = 8; // bit depth
		ihdr[9] = 2; // RGB
		const largePng = Buffer.concat([
			Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
			chunk("IHDR", ihdr),
			chunk("IDAT", zlib.deflateSync(raw)),
			chunk("IEND", Buffer.alloc(0)),
		]);
		assert.ok(largePng.length > 400 * 1024, `expected large PNG > 400 KB, got ${largePng.length}`);

		const caseId = await createCase();
		const uploaded = await upload(caseId, [{ name: "large-chart.png", bytes: largePng, type: "image/png" }]);
		assert.equal(uploaded.status, 201, await uploaded.clone().text());
		const attachment = (await uploaded.json()).attachments[0];

		const downloaded = await fetch(`${baseUrl}${attachment.url}`);
		assert.equal(downloaded.status, 200);
		assert.deepEqual(Buffer.from(await downloaded.arrayBuffer()), largePng, "download endpoint must serve exact original bytes");

		const beforeRequests = requests.length;
		await sendAndSettle(caseId, "请分析这张大图", [attachment.id], "fixture-vision");
		assert.equal(requests.length, beforeRequests + 1);
		const userMessage = requests.at(-1).messages.filter((m: any) => m.role === "user").at(-1);
		const imageParts = userMessage.content.filter((p: any) => p.type === "image_url");
		assert.equal(imageParts.length, 1);
		const match = String(imageParts[0].image_url?.url || "").match(/^data:image\/\w+;base64,([A-Za-z0-9+/=]+)$/);
		assert.ok(match, "expected valid image data URL");
		assert.ok(match[1].length <= 320 * 1024, `expected compressed base64 <= 320 KB, got ${match[1].length}`);
	});
});
