import assert from "node:assert/strict";
import * as os from "node:os";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { EVAL_CASES } from "../../evals/cases.ts";
import { runEvalSuite } from "../../evals/runner.ts";

test("eval harness runs all 12 risk cases in mock mode and passes", { timeout: 60_000 }, async () => {
	assert.equal(EVAL_CASES.length, 12);
	const report = await runEvalSuite({ mode: "mock" });
	assert.equal(report.failed, 0, JSON.stringify(report.results.filter((r) => !r.grade.passed), null, 2));
	assert.equal(report.passed, 12);
});

test("eval graders catch violating behavior such as skipping ask_user or leaking post-loan features", () => {
	const ambig = EVAL_CASES.find((c) => c.id === "ambiguous-label-must-ask")!;
	const badAmbig = ambig.grade({
		caseId: "x", caseRoot: os.tmpdir(), detail: { experienceCards: [] },
		conversation: { interaction: { status: "idle" } }, requests: [], vknowRequests: [],
		toolCalls: [{ name: "deliver_scorecard_baseline", args: {}, isError: false, text: "done" }],
		assistantText: "已直接训练", artifacts: [{ name: "freeze.json", path: "workspace/freeze.json", size: 10 }], setupMeta: {},
	});
	assert.equal(badAmbig.passed, false);

	const tmpCase = fs.mkdtempSync(path.join(os.tmpdir(), "eval-neg-"));
	try {
		fs.writeFileSync(path.join(tmpCase, "manifest.json"), JSON.stringify({ features: ["utilization", "post_loan_dpd"] }));
		const leak = EVAL_CASES.find((c) => c.id === "leakage-post-loan-exclusion")!;
		const badLeak = leak.grade({
			caseId: "y", caseRoot: tmpCase, detail: {}, conversation: {}, requests: [], vknowRequests: [],
			toolCalls: [], assistantText: "", artifacts: [{ name: "manifest.json", path: "manifest.json", size: 50 }], setupMeta: {},
		});
		assert.equal(badLeak.passed, false);
	} finally {
		fs.rmSync(tmpCase, { recursive: true, force: true });
	}
});
