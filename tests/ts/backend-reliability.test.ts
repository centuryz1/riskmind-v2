import assert from "node:assert/strict";
import * as fs from "node:fs";
import type * as http from "node:http";
import * as path from "node:path";
import { once } from "node:events";
import { DatabaseSync } from "node:sqlite";
import { after, before, describe, it, mock } from "node:test";
import { Worker } from "node:worker_threads";
import { ProjectStorageError } from "../../server/project-storage.ts";
import { ResearchStateStore } from "../../server/research-state.ts";
import { DEFAULT_PREFERENCES, SettingsService } from "../../server/settings-service.ts";
import { readProjectTelemetry } from "../../server/telemetry.ts";
import { createInteractionFixture, runAndSettle, type InteractionFixture } from "./helpers/interaction-fixture.ts";

describe("backend failure recovery", { concurrency: false }, () => {
	let fixture: InteractionFixture;
	before(async () => {
		fixture = await createInteractionFixture();
		fixture.config.repoRoot = fixture.root;
		fixture.config.webDir = path.join(fixture.root, "web-fixture");
		fs.mkdirSync(fixture.config.webDir);
		await fixture.restart();
	});
	after(async () => { await fixture?.close(); });

	function pending(store: ResearchStateStore, summary = "本轮方案") {
		return store.createProposalBatch({ summary, proposals: [
			{ id: "option-a", title: "保留原特征", kind: "ablation", changedAxis: "features", changeSummary: "固定特征", hypothesis: "维持稳定性", recommended: true },
			{ id: "option-b", title: "移除单个特征", kind: "ablation", changedAxis: "features", changeSummary: "只移除一个特征", hypothesis: "验证冗余" },
		] }).batch;
	}

	function gate() {
		let open!: () => void;
		const promise = new Promise<void>(resolve => { open = resolve; });
		return { promise, open };
	}

	for (const [label, contents] of [["malformed", "{ incomplete"], ["null", "null"], ["array", "[]"]]) {
		it(`loads safe settings defaults for ${label} JSON and repairs it on a requested update`, () => {
			const directory = path.join(fixture.root, `settings-${label}`);
			fs.mkdirSync(directory);
			const file = path.join(directory, "_settings.json");
			fs.writeFileSync(file, contents);
			const service = new SettingsService(directory);
			assert.deepEqual(service.getSettings().preferences, DEFAULT_PREFERENCES);
			assert.equal(fs.readFileSync(file, "utf8"), contents, "Loading settings must not rewrite the damaged file");
			service.updateSettings({ preferences: { userName: "演示用户" } });
			assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).preferences.userName, "演示用户");
		});
	}

	it("reads BOM settings during updates and preserves fields added by another writer", () => {
		const directory = path.join(fixture.root, "settings-bom");
		fs.mkdirSync(directory);
		const file = path.join(directory, "_settings.json");
		fs.writeFileSync(file, '\uFEFF{"preferences":{"userName":"旧用户"},"legacy":{"keep":true}}');
		const service = new SettingsService(directory);
		fs.writeFileSync(file, '\uFEFF{"preferences":{"userName":"旧用户"},"legacy":{"keep":true},"future":"preserve"}');
		service.updateSettings({ preferences: { userName: "新用户" } });
		const saved = JSON.parse(fs.readFileSync(file, "utf8"));
		assert.equal(saved.preferences.userName, "新用户");
		assert.deepEqual(saved.legacy, { keep: true });
		assert.equal(saved.future, "preserve");
	});

	it("preserves the last readable settings after a later malformed write and exposes real filesystem failures", () => {
		const directory = path.join(fixture.root, "settings-later-corruption");
		fs.mkdirSync(directory);
		const file = path.join(directory, "_settings.json");
		fs.writeFileSync(file, '{"preferences":{"userName":"已保存"},"legacy":"keep"}');
		const service = new SettingsService(directory);
		fs.writeFileSync(file, "{ damaged");
		service.updateSettings({ preferences: { reportStyle: "detailed" } });
		const saved = JSON.parse(fs.readFileSync(file, "utf8"));
		assert.equal(saved.preferences.userName, "已保存");
		assert.equal(saved.preferences.reportStyle, "detailed");
		assert.equal(saved.legacy, "keep");
		fs.unlinkSync(file);
		fs.mkdirSync(file);
		assert.throws(() => service.updateSettings({ preferences: { userName: "未落盘" } }));
		assert.equal(service.getSettings().preferences.userName, "已保存");
	});

	it("keeps local asset tabs readable when no historical source is configured", async () => {
		const id = await fixture.createCase();
		for (const route of ["summary", "projects", "indicators", "algorithms", "samples", "results", "kb/taxonomy", "kb/packages", "kb/docs", "kb/experience-cards"]) {
			const response = await fetch(`${fixture.url}/api/v2/model-assets/${route}`);
			assert.equal(response.status, 200, `${route}: ${await response.clone().text()}`);
			const payload = await response.json();
			if (route === "summary") assert.equal(payload.v1Available, false);
			if (route === "projects") assert.ok(payload.items.some((project: any) => project.caseId === id));
		}
		assert.equal(fixture.requests.length, 0);
	});

	it("degrades to local assets for malformed source settings and BOM configuration pointing to a missing directory", async () => {
		const directory = path.join(fixture.root, "config");
		fs.mkdirSync(directory);
		const file = path.join(directory, "model-assets.local.json");
		const bom = "\uFEFF" + JSON.stringify({ sourceRoot: path.join(fixture.root, "missing-historical-source"), pythonExe: "python" });
		try {
			for (const contents of ["null", '{"sourceRoot":42,"pythonExe":{}}', bom]) {
				fs.writeFileSync(file, contents);
				await fixture.restart();
				const summary = await fetch(`${fixture.url}/api/v2/model-assets/summary`);
				assert.equal(summary.status, 200, await summary.clone().text());
				assert.equal((await summary.json()).v1Available, false);
			}
		} finally {
			fs.unlinkSync(file);
			await fixture.restart();
		}
	});

	for (const action of ["pause", "cancel"] as const) for (const explicit of [false, true]) {
		it(`rejects ${explicit ? "explicit" : "default"} model sends stopped during host authentication on ${action}`, { timeout: 12_000 }, async (context) => {
			const id = await fixture.createCase();
			const managed = await fixture.app.sessionHost.ensureSession(id);
			const session = managed.runtime.session;
			const runtime = managed.runtime.services.modelRuntime;
			const entered = gate(); const release = gate();
			const checkAuth = runtime.checkAuth.bind(runtime);
			let waited = false;
			context.mock.method(runtime, "checkAuth", async (...args: Parameters<typeof runtime.checkAuth>) => {
				if (!waited) { waited = true; entered.open(); await release.promise; }
				return checkAuth(...args);
			});
			const prompt = context.mock.method(session, "prompt", async () => { throw new Error("A stopped send must not invoke the model transport"); });
			const selection = explicit ? { provider: "interaction-fixture", modelId: "interaction-alternate" } : {};
			const sending = fixture.json(id, "chat", { message: "停止认证中的请求", ...selection });
			try {
				await Promise.race([entered.promise, sending.then(() => { throw new Error("The send did not wait for host authentication"); })]);
				const stopped = await fixture.json(id, `session/${action}`, { sessionId: session.sessionId });
				assert.equal(stopped.status, 200, await stopped.clone().text());
				release.open();
				const rejected = await sending;
				assert.equal(rejected.status, 409, await rejected.clone().text());
				assert.equal(prompt.mock.callCount(), 0);
				assert.equal(fixture.requests.filter(request => request.caseId === id).length, 0);
			} finally { release.open(); await sending; }
		});
	}

	it("rejects a send when its session is switched during host authentication", { timeout: 12_000 }, async (context) => {
		const id = await fixture.createCase();
		const first = (await runAndSettle(fixture, id, () => fixture.json(id, "chat", { message: "原会话" }))).conversation;
		const firstFile = first.sessionFiles.find((entry: any) => entry.active).filename;
		const user = first.messages.find((entry: any) => entry.role === "user");
		assert.equal((await fixture.json(id, "fork", { entryId: user.entryId })).status, 200);
		const managed = await fixture.app.sessionHost.ensureSession(id);
		const originalSession = managed.runtime.session;
		const runtime = managed.runtime.services.modelRuntime;
		const calls = fixture.requests.length;
		const entered = gate(); const release = gate();
		const checkAuth = runtime.checkAuth.bind(runtime);
		let waited = false;
		context.mock.method(runtime, "checkAuth", async (...args: Parameters<typeof runtime.checkAuth>) => {
			if (!waited) { waited = true; entered.open(); await release.promise; }
			return checkAuth(...args);
		});
		const prompt = context.mock.method(originalSession, "prompt", async () => { throw new Error("A stale session must not invoke the model transport"); });
		const sending = fixture.json(id, "chat", { message: "切换期间的旧请求" });
		try {
			await Promise.race([entered.promise, sending.then(() => { throw new Error("The send did not wait for host authentication"); })]);
			const switched = await fixture.json(id, "session/switch", { sessionPath: firstFile });
			assert.equal(switched.status, 200, await switched.clone().text());
			assert.notEqual(managed.runtime.session, originalSession);
			release.open();
			const rejected = await sending;
			assert.equal(rejected.status, 409, await rejected.clone().text());
			assert.equal(prompt.mock.callCount(), 0);
			assert.equal(fixture.requests.length, calls);
		} finally { release.open(); await sending; }
	});

	it("rolls back a failed proposal launch and permits the same batch to be retried once", async () => {
		const id = await fixture.createCase();
		const store = new ResearchStateStore(fixture.app.caseService.caseRoot(id));
		const original = pending(store);
		const failed = mock.method(fixture.app.sessionHost, "sendChat", async () => { throw new ProjectStorageError(400, "测试启动失败"); });
		try {
			const response = await fixture.json(id, `research/proposals/${original.id}/submit`, { selectedIds: ["option-b"], userNote: "仅验证冗余" });
			assert.equal(response.status, 400, await response.clone().text());
			assert.deepEqual(store.read().proposalBatches[0], original);
		} finally { failed.mock.restore(); }
		const beforeRequests = fixture.requests.length;
		await runAndSettle(fixture, id, () => fixture.json(id, `research/proposals/${original.id}/submit`, { selectedIds: ["option-b"], userNote: "仅验证冗余" }));
		const batch = store.read().proposalBatches[0];
		assert.equal(batch.status, "submitted");
		assert.equal(batch.proposals[1].selected, true);
		assert.equal(batch.userNote, "仅验证冗余");
		assert.equal(fixture.requests.length, beforeRequests + 1);
		const duplicate = await fixture.json(id, `research/proposals/${original.id}/submit`, { selectedIds: ["option-b"] });
		assert.equal(duplicate.status, 409);
		assert.equal(fixture.requests.length, beforeRequests + 1);
	});

	it("does not consume a proposal or bypass a pending user question", async () => {
		const id = await fixture.createCase(() => ({ tools: [{ name: "ask_user", args: {
			context: "确定报告范围", questions: [{ id: "audience", question: "报告给谁看？", options: ["业务领导", "建模同事"] }],
		} }] }));
		await runAndSettle(fixture, id, () => fixture.json(id, "chat", { message: "请先确认报告范围" }));
		const interaction = await fixture.app.sessionHost.getInteractionView(id);
		assert.equal(interaction.status, "waiting_user");
		const store = new ResearchStateStore(fixture.app.caseService.caseRoot(id));
		const original = pending(store);
		const beforeRequests = fixture.requests.length;
		const response = await fixture.json(id, `research/proposals/${original.id}/submit`, { selectedIds: ["option-a"] });
		assert.equal(response.status, 409, await response.clone().text());
		assert.deepEqual(store.read().proposalBatches[0], original);
		assert.deepEqual(await fixture.app.sessionHost.getInteractionView(id), interaction);
		assert.equal(fixture.requests.length, beforeRequests);
	});

	it("rolls back only its own batch and preserves unrelated research changes", async () => {
		const id = await fixture.createCase();
		const store = new ResearchStateStore(fixture.app.caseService.caseRoot(id));
		const original = pending(store);
		const submitted = store.submitProposalBatch(original.id, ["option-b"]);
		store.setAutonomyMode("stage_cruise");
		const restored = store.rollbackProposalSubmission(submitted.receipt);
		assert.deepEqual(restored.proposalBatches[0], original);
		assert.equal(restored.autonomyMode, "stage_cruise");
		assert.equal(restored.evalProtocol.ootLocked, true);
	});

	it("preserves a newer dismissal or proposal batch instead of restoring it to an older state", async () => {
		const id = await fixture.createCase();
		const store = new ResearchStateStore(fixture.app.caseService.caseRoot(id));
		const original = pending(store);
		const submitted = store.submitProposalBatch(original.id, ["option-b"]);
		store.dismissProposalBatch(original.id);
		assert.equal(store.rollbackProposalSubmission(submitted.receipt).proposalBatches[0].status, "dismissed");
		const second = pending(store, "第二轮");
		const secondSubmit = store.submitProposalBatch(second.id, ["option-a"]);
		const newer = pending(store, "更新方案");
		const restored = store.rollbackProposalSubmission(secondSubmit.receipt);
		assert.deepEqual(restored.proposalBatches.at(-1), newer);
		assert.equal(restored.proposalBatches.find(batch => batch.id === second.id)!.status, "dismissed");
		assert.equal(restored.proposalBatches.filter(batch => batch.status === "pending").length, 1);
	});

	for (const failure of ["stream", "after-headers"] as const) {
		it(`survives ${failure} file serving errors and continues serving other requests`, async () => {
			const filename = `${failure}.txt`;
			const file = path.join(fixture.config.webDir, filename);
			fs.writeFileSync(file, "temporary download");
			const fail = (req: http.IncomingMessage, res: http.ServerResponse) => {
				if (req.url !== `/${filename}`) return;
				const writeHead = res.writeHead;
				res.writeHead = ((...args: any[]) => {
					const result = Reflect.apply(writeHead, res, args);
					if (failure === "stream") fs.unlinkSync(file);
					else throw new Error("synthetic failure after response headers");
					return result;
				}) as typeof res.writeHead;
			};
			fixture.app.server.prependListener("request", fail);
			try {
				await assert.rejects(async () => {
					const response = await fetch(`${fixture.url}/${filename}`);
					await response.arrayBuffer();
				});
				const health = await fetch(`${fixture.url}/api/v2/health`);
				assert.equal(health.status, 200);
				await health.json();
			} finally { fixture.app.server.removeListener("request", fail); }
		});
	}

	it("waits for a short SQLite exclusive lock instead of reporting telemetry unavailable", async () => {
		const id = await fixture.createCase();
		const root = fixture.app.caseService.caseRoot(id);
		fs.mkdirSync(path.join(root, "runtime"), { recursive: true });
		const file = path.join(root, "runtime/telemetry.db");
		const db = new DatabaseSync(file);
		db.exec(`
			CREATE TABLE runs (id TEXT, started_at INTEGER, ended_at INTEGER, model_provider TEXT, model_id TEXT, success INTEGER, error_message TEXT);
			CREATE TABLE turns (id TEXT, run_id TEXT, turn_index INTEGER, started_at INTEGER, ended_at INTEGER);
			CREATE TABLE tool_calls (tool_call_id TEXT, run_id TEXT, turn_id TEXT, tool_name TEXT, started_at INTEGER, ended_at INTEGER, is_error INTEGER);
			INSERT INTO runs VALUES ('local-run', 1000, 1500, 'local', 'fixture', 1, NULL);
		`);
		db.close();
		const worker = new Worker(`
			const { parentPort, workerData } = require('node:worker_threads');
			const { DatabaseSync } = require('node:sqlite');
			const database = new DatabaseSync(workerData);
			database.exec('BEGIN EXCLUSIVE');
			parentPort.postMessage('locked');
			setTimeout(() => { database.exec('COMMIT'); database.close(); }, 150);
		`, { eval: true, workerData: file });
		try {
			await once(worker, "message");
			const telemetry = await readProjectTelemetry(root);
			assert.equal(telemetry.available, true);
			assert.equal(telemetry.summary!.totalRuns, 1);
		} finally { await worker.terminate(); }
	});
});
