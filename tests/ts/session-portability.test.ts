import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { createInteractionFixture, runAndSettle, type InteractionFixture } from "./helpers/interaction-fixture.ts";

async function relocateWorkbench(fixture: InteractionFixture) {
	await fixture.app.close();
	const oldRoot = fixture.config.workbenchRoot;
	const movedRoot = path.join(fixture.root, "cloned-workbench");
	fs.renameSync(oldRoot, movedRoot);
	fixture.config.workbenchRoot = movedRoot;
	fixture.config.uploadsRoot = path.join(movedRoot, "_uploads");
	await fixture.restart();
	return { oldRoot, movedRoot };
}

test("a copied conversation resumes in its current project without rewriting its source header", async () => {
	const fixture = await createInteractionFixture();
	try {
		const id = await fixture.createCase();
		const first = await runAndSettle(fixture, id, () => fixture.json(id, "chat", { message: "Original demonstration history" }));
		const file = first.conversation.sessionFiles.find((entry: any) => entry.active).filename;
		const source = path.join(fixture.app.caseService.caseRoot(id), "scratch/sessions", file);
		const original = fs.readFileSync(source);
		const header = original.toString("utf8").split(/\r?\n/)[0];
		const { oldRoot } = await relocateWorkbench(fixture);
		assert.equal(fs.existsSync(oldRoot), false);
		const response = await fixture.json(id);
		assert.equal(response.status, 200, await response.clone().text());
		const view = await response.json();
		assert.ok(view.conversation.messages.some((message: any) => message.text === "Original demonstration history"));
		const managed = await fixture.app.sessionHost.ensureSession(id);
		assert.equal(managed.runtime.session.sessionManager.getCwd(), fixture.app.caseService.caseRoot(id));
		const copied = path.join(fixture.app.caseService.caseRoot(id), "scratch/sessions", file);
		assert.equal(fs.readFileSync(copied, "utf8").split(/\r?\n/)[0], header);
		const continued = await runAndSettle(fixture, id, () => fixture.json(id, "chat", { message: "Continue after cloning" }));
		assert.ok(continued.conversation.messages.some((message: any) => message.text === "Original demonstration history"));
		assert.ok(continued.conversation.messages.some((message: any) => message.text === "Continue after cloning"));
	} finally { await fixture.close(); }
});

test("switching between copied branches keeps their original IDs and uses the relocated project", async () => {
	const fixture = await createInteractionFixture();
	try {
		const id = await fixture.createCase();
		const first = (await runAndSettle(fixture, id, () => fixture.json(id, "chat", { message: "First original branch" }))).conversation;
		const firstFile = first.sessionFiles.find((entry: any) => entry.active).filename;
		const firstId = first.sessionId;
		const user = first.messages.find((message: any) => message.role === "user");
		assert.equal((await fixture.json(id, "fork", { entryId: user.entryId })).status, 200);
		const second = (await runAndSettle(fixture, id, () => fixture.json(id, "chat", { message: "Second original branch" }))).conversation;
		const secondFile = second.sessionFiles.find((entry: any) => entry.active).filename;
		assert.notEqual(firstFile, secondFile);
		await relocateWorkbench(fixture);
		const switched = await fixture.json(id, "session/switch", { sessionPath: firstFile });
		assert.equal(switched.status, 200, await switched.clone().text());
		const view = await (await fixture.json(id)).json();
		assert.equal(view.conversation.sessionId, firstId);
		assert.equal(view.conversation.sessionFiles.find((entry: any) => entry.active).filename, firstFile);
		assert.equal((await fixture.json(id, "session/switch", { sessionPath: secondFile })).status, 200);
		const managed = await fixture.app.sessionHost.ensureSession(id);
		assert.equal(managed.runtime.session.sessionManager.getCwd(), fixture.app.caseService.caseRoot(id));
	} finally { await fixture.close(); }
});

for (const scenario of [
	{ name: "no model configuration", savedPreference: false, agentPreference: false, mismatchedEndpoint: false },
	{ name: "saved DeepSeek defaults but no credentials", savedPreference: true, agentPreference: true, mismatchedEndpoint: false },
	{ name: "saved DeepSeek defaults and an unmatched ambient Anthropic token", savedPreference: true, agentPreference: false, mismatchedEndpoint: true },
]) test(`a clone with ${scenario.name} exposes blank projects and history without invoking the model`, async (context) => {
	const fixture = await createInteractionFixture();
	const environmentKeys = new Set([
		...Object.keys(process.env).filter(key => /(?:_API_KEY|_AUTH_TOKEN|_OAUTH_TOKEN)$/.test(key)),
		"ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL",
	]);
	const savedEnvironment = new Map([...environmentKeys].map(key => [key, process.env[key]]));
	try {
		const id = await fixture.createCase();
		await runAndSettle(fixture, id, () => fixture.json(id, "chat", { message: "History available without a key" }));
		const calls = fixture.requests.length;
		await fixture.app.close();
		fs.renameSync(path.join(fixture.config.agentDir, "models.json"), path.join(fixture.config.agentDir, "models.saved.json"));
		fs.rmSync(path.join(fixture.config.agentDir, "settings.json"));
		fs.rmSync(path.join(fixture.config.agentDir, "auth.json"), { force: true });
		if (scenario.savedPreference) fs.writeFileSync(path.join(fixture.config.workbenchRoot, "_settings.json"), JSON.stringify({ preferences: { defaultModel: "deepseek/deepseek-flash" } }));
		if (scenario.agentPreference) fs.writeFileSync(path.join(fixture.config.agentDir, "settings.json"), JSON.stringify({ defaultProvider: "deepseek", defaultModel: "deepseek-flash" }));
		for (const key of environmentKeys) delete process.env[key];
		if (scenario.mismatchedEndpoint) {
			process.env.ANTHROPIC_AUTH_TOKEN = "unused-local-test-token";
			process.env.ANTHROPIC_BASE_URL = "http://127.0.0.1:1/incompatible-anthropic";
		}
		await fixture.restart();
		const health = await fetch(`${fixture.url}/api/v2/health`);
		assert.equal(health.status, 200, await health.clone().text());
		assert.deepEqual((await health.json()).models, []);
		const blankId = await fixture.createCase();
		const blankResponse = await fixture.json(blankId);
		assert.equal(blankResponse.status, 200, await blankResponse.clone().text());
		const blank = await blankResponse.json();
		assert.equal(blank.conversation.activeModel, null);
		assert.deepEqual(blank.conversation.messages, []);
		assert.equal((await fixture.json(blankId, "research")).status, 200);
		const response = await fixture.json(id);
		assert.equal(response.status, 200, await response.clone().text());
		const data = await response.json();
		assert.ok(data.conversation.messages.some((message: any) => message.text === "History available without a key"));
		assert.equal(data.conversation.activeModel, null);
		assert.equal((await fixture.json(id, "research")).status, 200);
		assert.deepEqual(await fixture.app.sessionHost.listAvailableModels(), []);
		for (const caseId of [blankId, id]) {
			const managed = await fixture.app.sessionHost.ensureSession(caseId);
			const prompt = context.mock.method(managed.runtime.session, "prompt", async () => { throw new Error("The model transport must not be invoked"); });
			const otherModel = managed.runtime.services.modelRuntime.getModels("anthropic").find(model => model.id !== managed.runtime.session.model?.id);
			assert.ok(otherModel);
			for (const selection of [{}, { provider: "deepseek", modelId: "deepseek-flash" }, { provider: otherModel.provider, modelId: otherModel.id }]) {
				const rejected = await fixture.json(caseId, "chat", { message: "Try sending without a configured model", ...selection });
				assert.equal(rejected.status, 400, await rejected.clone().text());
				const error = (await rejected.json()).error;
				assert.match(error, /配置.*模型|模型.*配置/);
				assert.match(error, /选择模型/);
				assert.doesNotMatch(error, /providers\.md|\/login|No model|No API key|[A-Z]:[\\/]/);
				assert.equal(prompt.mock.callCount(), 0);
			}
		}
		assert.equal(fixture.requests.length, calls);
	} finally {
		for (const [key, value] of savedEnvironment) {
			if (value === undefined) delete process.env[key]; else process.env[key] = value;
		}
		await fixture.close();
	}
});

test("a clone with equal file times resumes the seven-round conversation using its recorded activity", async () => {
	const fixture = await createInteractionFixture();
	try {
		const id = await fixture.createCase();
		const first = (await runAndSettle(fixture, id, () => fixture.json(id, "chat", { message: "Original round 1" }))).conversation;
		const originalFile = first.sessionFiles.find((entry: any) => entry.active).filename;
		const directory = path.join(fixture.app.caseService.caseRoot(id), "scratch/sessions");
		const original = fs.readFileSync(path.join(directory, originalFile), "utf8").trim().split(/\r?\n/).map(line => JSON.parse(line));
		const user = original.find((record: any) => record.type === "message" && record.message.role === "user");
		const assistant = original.find((record: any) => record.type === "message" && record.message.role === "assistant");
		const base = original.slice(0, original.indexOf(user));
		await fixture.app.close();
		fs.unlinkSync(path.join(directory, originalFile));
		for (const [filename, rounds, hour] of [["a-short.jsonl", 3, 8], ["z-complete.jsonl", 7, 10]] as const) {
			const records = structuredClone(base);
			records[0].id = filename;
			let leaf = records.at(-1).id;
			for (let round = 1; round <= rounds; round++) {
				for (const [role, template] of [["user", user], ["assistant", assistant]] as const) {
					const timestamp = Date.UTC(2026, 10, 30, hour, round, role === "assistant" ? 1 : 0);
					const entryId = `${filename}-${role}-${round}`;
					records.push({ ...structuredClone(template), id: entryId, parentId: leaf, timestamp: new Date(timestamp).toISOString(), message: {
						...structuredClone(template.message), content: [{ type: "text", text: `${filename} round ${round}` }], timestamp,
					} });
					leaf = entryId;
				}
			}
			const file = path.join(directory, filename);
			fs.writeFileSync(file, records.map(record => JSON.stringify(record)).join("\n") + "\n");
			fs.utimesSync(file, new Date("2026-12-01T01:00:00Z"), new Date("2026-12-01T01:00:00Z"));
		}
		await fixture.restart();
		const response = await fixture.json(id);
		assert.equal(response.status, 200, await response.clone().text());
		const view = (await response.json()).conversation;
		assert.equal(view.sessionFiles.find((file: any) => file.active).filename, "z-complete.jsonl");
		assert.equal(view.messages.filter((message: any) => message.role === "user").length, 7);
		assert.equal(view.sessionFiles[0].mtime, view.sessionFiles[1].mtime);
	} finally { await fixture.close(); }
});

test("forking after relocation writes a branch for the current project and retains source headers", async () => {
	const fixture = await createInteractionFixture();
	try {
		const id = await fixture.createCase();
		await runAndSettle(fixture, id, () => fixture.json(id, "chat", { message: "Keep this original round" }));
		const first = (await runAndSettle(fixture, id, () => fixture.json(id, "chat", { message: "Fork before this round" }))).conversation;
		const originalName = first.sessionFiles.find((entry: any) => entry.active).filename;
		const originalFile = path.join(fixture.app.caseService.caseRoot(id), "scratch/sessions", originalName);
		const header = fs.readFileSync(originalFile, "utf8").split(/\r?\n/)[0];
		await relocateWorkbench(fixture);
		const user = first.messages.find((message: any) => message.role === "user" && message.text === "Fork before this round");
		const response = await fixture.json(id, "fork", { entryId: user.entryId });
		assert.equal(response.status, 200, await response.clone().text());
		const managed = await fixture.app.sessionHost.ensureSession(id);
		const currentRoot = fixture.app.caseService.caseRoot(id);
		assert.equal(managed.runtime.session.sessionManager.getCwd(), currentRoot);
		const newHeader = JSON.parse(fs.readFileSync(managed.runtime.session.sessionFile!, "utf8").split(/\r?\n/)[0]);
		assert.equal(newHeader.cwd, currentRoot);
		assert.equal(fs.readFileSync(path.join(currentRoot, "scratch/sessions", originalName), "utf8").split(/\r?\n/)[0], header);
		const continued = (await runAndSettle(fixture, id, () => fixture.json(id, "chat", { message: "Continue in the relocated branch" }))).conversation;
		assert.ok(continued.messages.some((message: any) => message.text === "Keep this original round"));
		assert.ok(continued.messages.some((message: any) => message.text === "Continue in the relocated branch"));
	} finally { await fixture.close(); }
});

test("history ignores malformed records and prioritizes recorded activity over a newly copied empty file", async () => {
	const fixture = await createInteractionFixture();
	try {
		const id = await fixture.createCase();
		const directory = path.join(fixture.app.caseService.caseRoot(id), "scratch/sessions");
		fs.mkdirSync(directory, { recursive: true });
		function history(filename: string, timestamp: string) {
			const records = [
				{ type: "session", id: filename, timestamp: "2026-11-28T08:00:00Z" },
				{ type: "message", id: `${filename}-user`, parentId: null, timestamp, message: { role: "user", content: [{ type: "text", text: filename }] } },
			];
			fs.writeFileSync(path.join(directory, filename), "\uFEFF" + records.map(record => JSON.stringify(record)).join("\n") + '\nnull\n[]\n{"type":"custom","timestamp":"invalid"}\n{ broken');
		}
		history("a-older.jsonl", "2026-11-29T08:00:00Z");
		history("z-latest.jsonl", "2026-11-30T08:00:00Z");
		fs.writeFileSync(path.join(directory, "empty.jsonl"), "{ truncated");
		fs.utimesSync(path.join(directory, "empty.jsonl"), new Date("2030-01-01"), new Date("2030-01-01"));
		const response = await fixture.json(id);
		assert.equal(response.status, 200, await response.clone().text());
		const view = (await response.json()).conversation;
		assert.equal(view.readOnly, true);
		assert.equal(view.messages[0].text, "z-latest.jsonl");
		assert.equal(view.sessionFiles[0].filename, "z-latest.jsonl");
		assert.equal(view.sessionFiles[0].updatedAt, "2026-11-30T08:00:00.000Z");
		history("a-older.jsonl", "2026-11-30T08:00:00Z");
		const copiedAt = new Date("2026-12-01T00:00:00Z");
		for (const file of ["a-older.jsonl", "z-latest.jsonl"]) fs.utimesSync(path.join(directory, file), copiedAt, copiedAt);
		const tied = (await (await fixture.json(id)).json()).conversation;
		assert.equal(tied.sessionFiles[0].filename, "a-older.jsonl", "Equal recorded and file times use a stable filename order");
		const touchedAt = new Date("2026-12-02T00:00:00Z");
		fs.utimesSync(path.join(directory, "z-latest.jsonl"), touchedAt, touchedAt);
		const touched = (await (await fixture.json(id)).json()).conversation;
		assert.equal(touched.sessionFiles[0].filename, "z-latest.jsonl", "Equal recorded times use newer file times before filenames");
	} finally { await fixture.close(); }
});
