import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { after, before, test } from "node:test";
import { createInteractionFixture, runAndSettle, type InteractionFixture } from "./helpers/interaction-fixture.ts";

let fixture: InteractionFixture;
before(async () => { fixture = await createInteractionFixture(); });
after(async () => { await fixture?.close(); });

test("dev_glob and dev_grep search project files safely, redact PII, and block symlink escapes", async () => {
	const otherId = await fixture.createCase();
	const otherRoot = fixture.app.caseService.caseRoot(otherId);
	fs.writeFileSync(path.join(otherRoot, "workspace/secret.py"), "SECRET_KEY = 'outside'\n");

	const caseId = await fixture.createCase((_body, step) => {
		if (step === 0) {
			return {
				tools: [
					{ name: "dev_glob", args: { pattern: "workspace/**/*.py" } },
					{ name: "dev_grep", args: { pattern: "CONTACT|SECRET_KEY", glob: "*.py" } },
					{ name: "dev_grep", args: { pattern: "SECRET_KEY", path: "workspace/escaped" } },
				],
			};
		}
		return { text: "检索完成。" };
	});
	const root = fixture.app.caseService.caseRoot(caseId);
	fs.mkdirSync(path.join(root, "workspace/src"), { recursive: true });
	fs.writeFileSync(path.join(root, "workspace/src/score.py"), "CONTACT = '13800138000'\ndef run():\n    return 1\n");
	fs.writeFileSync(path.join(root, "workspace/src/binary.bin"), Buffer.from([0x00, 0x01, 0x02, 0x41]));
	fs.symlinkSync(otherRoot, path.join(root, "workspace/escaped"), "junction");

	const result = await runAndSettle(fixture, caseId, () => fixture.json(caseId, "chat", { message: "检索代码" }));
	const results = result.conversation.messages.filter((m: any) => m.role === "toolResult");
	assert.equal(results.length, 3);
	assert.match(results[0].text, /workspace\/src\/score\.py/);
	assert.doesNotMatch(results[0].text, /secret\.py/);
	assert.match(results[1].text, /workspace\/src\/score\.py:1: CONTACT = '\[PHONE_REDACTED\]'/);
	assert.doesNotMatch(results[1].text, /13800138000|outside/);
	assert.equal(results[2].toolResult.isError, true);
	assert.match(results[2].text, /WORKSPACE_ACCESS_DENIED/);
});

test("workspace/project-memory.md is sanitized and injected into system prompt", async () => {
	const caseId = await fixture.createCase();
	const root = fixture.app.caseService.caseRoot(caseId);
	fs.writeFileSync(path.join(root, "workspace/project-memory.md"), "# 项目记忆\n- 标签 bad=1 表示放款后180天逾期30天。\n- 联系人 13800138000。\n");
	await runAndSettle(fixture, caseId, () => fixture.json(caseId, "chat", { message: "继续" }));
	const req = fixture.requests.find((r) => r.caseId === caseId)!;
	const systemText = JSON.stringify(req.body.messages.filter((m: any) => m.role === "system"));
	assert.match(systemText, /放款后180天逾期30天/);
	assert.match(systemText, /PHONE_REDACTED/);
	assert.doesNotMatch(systemText, /13800138000/);
});

test("thinkingLevel switches for reasoning models and preserves thinking text in transcript", async () => {
	const caseId = await fixture.createCase((_body, step) => ({
		thinking: `步骤 ${step}：先核对口径。`,
		text: "已完成推理回答。",
	}));
	const done = await runAndSettle(fixture, caseId, () => fixture.json(caseId, "chat", {
		message: "使用推理模型分析",
		provider: "interaction-fixture",
		modelId: "interaction-reasoning",
		thinkingLevel: "medium",
	}));
	assert.equal(done.conversation.thinkingLevel, "medium");
	assert.equal(done.conversation.activeModel.reasoning, true);
	const assistant = done.conversation.messages.findLast((m: any) => m.role === "assistant");
	assert.match(assistant.thinking || "", /先核对口径/);
	assert.equal(assistant.text, "已完成推理回答。");
});


test("python_exec explains helper imports and recovers through same-kernel script execution", async () => {
	const caseId = await fixture.createCase((_body, step) => {
		const codes = [
			"from load_table import load_table",
			"import load_resource_script as _lrs",
			"import subprocess, sys\nsubprocess.run([sys.executable, 'workspace/prep.py'])",
			"import runpy\nrunpy.run_path(str(CASE_ROOT / 'workspace/prep.py'), run_name='__main__')\nprint((CASE_ROOT / 'workspace/prepared.txt').read_text())",
		];
		return step < codes.length
			? { tools: [{ name: "python_exec", args: { code: codes[step] } }] }
			: { text: "完成。" };
	});
	const root = fixture.app.caseService.caseRoot(caseId);
	fs.writeFileSync(path.join(root, "workspace/prep.py"), "from pathlib import Path\nif __name__ == '__main__':\n    Path('workspace/prepared.txt').write_text('prepared')\n");

	const result = await runAndSettle(fixture, caseId, () => fixture.json(caseId, "chat", { message: "准备样本" }));
	const hits = result.conversation.messages.filter((m: any) => m.role === "toolResult");
	assert.equal(hits.length, 4);
	assert.match(hits[0].text, /直接调用 load_table\(/);
	assert.match(hits[1].text, /直接调用 load_resource_script\(/);
	assert.match(hits[2].text, /WORKSPACE_PROCESS_DENIED/);
	assert.match(hits[2].text, /runpy\.run_path/);
	assert.deepEqual(hits.map((hit: any) => hit.toolResult.isError), [true, true, true, false]);
	assert.equal(fs.readFileSync(path.join(root, "workspace/prepared.txt"), "utf8"), "prepared");
});

test("python_exec retains all original charts and bounds their previews in the model request", async () => {
	const caseId = await fixture.createCase((_body, step) => step < 2 ? {
		tools: [{ name: "python_exec", args: { code: [
			"rng = np.random.default_rng(23)",
			"for i in range(3):",
			"    fig, ax = plt.subplots(figsize=(6, 6))",
			"    ax.imshow(rng.random((220, 220, 3)))",
			"    save_chart(f'preview_{i}', f'图表 {i}', fig=fig, dpi=120)",
		].join("\n") } }],
	} : { text: "图表已保存。" });
	await runAndSettle(fixture, caseId, () => fixture.json(caseId, "chat", {
		message: "生成图表", provider: "interaction-fixture", modelId: "interaction-vision",
	}));
	const charts = path.join(fixture.app.caseService.caseRoot(caseId), "scratch/charts");
	assert.equal(fs.readdirSync(charts).filter((name) => name.endsWith(".png")).length, 6);
	const payload = JSON.stringify(fixture.requests.filter((r) => r.caseId === caseId).at(-1)?.body.messages);
	const previews = Array.from(payload.matchAll(/data:image\/\w+;base64,([A-Za-z0-9+/=]+)/g), (m) => m[1].length);
	assert.ok(previews.length > 0);
	assert.ok(previews.reduce((a, b) => a + b, 0) <= 192 * 1024, String(previews));
});

