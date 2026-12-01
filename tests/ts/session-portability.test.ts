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

test("a clone with no model configuration still exposes existing conversations and research records", async () => {
	const fixture = await createInteractionFixture();
	const credentialEnvironment = Object.fromEntries(Object.entries(process.env).filter(([key]) => /(?:_API_KEY|_AUTH_TOKEN|_OAUTH_TOKEN)$/.test(key)));
	try {
		const id = await fixture.createCase();
		await runAndSettle(fixture, id, () => fixture.json(id, "chat", { message: "History available without a key" }));
		const calls = fixture.requests.length;
		await fixture.app.close();
		fs.renameSync(path.join(fixture.config.agentDir, "models.json"), path.join(fixture.config.agentDir, "models.saved.json"));
		fs.rmSync(path.join(fixture.config.agentDir, "settings.json"));
		for (const key of Object.keys(credentialEnvironment)) delete process.env[key];
		await fixture.restart();
		const response = await fixture.json(id);
		assert.equal(response.status, 200, await response.clone().text());
		const data = await response.json();
		assert.ok(data.conversation.messages.some((message: any) => message.text === "History available without a key"));
		assert.equal((await fixture.json(id, "research")).status, 200);
		assert.equal(fixture.requests.length, calls);
	} finally {
		for (const [key, value] of Object.entries(credentialEnvironment)) process.env[key] = value;
		await fixture.close();
	}
});
