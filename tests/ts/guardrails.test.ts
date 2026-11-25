import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import * as zlib from "node:zlib";
import {
	assertDevReadAllowed,
	assertScratchWriteAllowed,
	checkPythonCodeGuard,
	sanitizeToolOutput,
} from "../../extensions/riskmind-modeling/guardrails.ts";
import { loadAppConfig } from "../../server/config.ts";
import { createRiskMindServer } from "../../server/index.ts";

describe("RiskMind v2 TypeScript guardrails", () => {
	const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "rmv2-guard-"));
	fs.mkdirSync(path.join(tmpRoot, "inputs", "raw"), { recursive: true });
	fs.mkdirSync(path.join(tmpRoot, "work", "data"), { recursive: true });
	fs.mkdirSync(path.join(tmpRoot, "decisions"), { recursive: true });
	fs.mkdirSync(path.join(tmpRoot, "scratch"), { recursive: true });
	fs.writeFileSync(path.join(tmpRoot, "inputs", "dataset.csv"), "a,b\n1,0\n");
	fs.writeFileSync(path.join(tmpRoot, "inputs", "dictionary.csv"), "字段,含义\na,收入\n");
	fs.writeFileSync(path.join(tmpRoot, "inputs", "raw", "app.csv"), "id,x\n1,10\n");
	fs.writeFileSync(path.join(tmpRoot, "inputs", "raw", "dictionary_leaked.csv"), "id,y\n1,0\n");

	it("blocks evaluation.parquet and vault writes always, and blocks raw dataset + inputs/raw after split", () => {
		// Pre-split: inputs/dataset.csv and inputs/raw/* allowed, evaluation.parquet blocked
		assert.equal(assertDevReadAllowed(tmpRoot, "inputs/dataset.csv").allowed, true);
		assert.equal(assertDevReadAllowed(tmpRoot, "inputs/raw/app.csv").allowed, true);
		assert.equal(assertDevReadAllowed(tmpRoot, "work/data/evaluation.parquet").allowed, false);
		assert.equal(assertScratchWriteAllowed(tmpRoot, "decisions/data-confirmation.json").allowed, false);
		assert.equal(assertScratchWriteAllowed(tmpRoot, "scratch/notes.md").allowed, true);

		// Post-split: inputs/dataset.csv AND inputs/raw/* (even trick dictionary_* names) become blocked
		// while top-level inputs/dictionary.csv remains readable
		fs.writeFileSync(path.join(tmpRoot, "work", "data", "evaluation.parquet"), "fake");
		assert.equal(assertDevReadAllowed(tmpRoot, "inputs/dataset.csv").allowed, false);
		assert.equal(assertDevReadAllowed(tmpRoot, "inputs/raw/app.csv").allowed, false);
		assert.equal(assertDevReadAllowed(tmpRoot, "inputs/raw/dictionary_leaked.csv").allowed, false);
		assert.equal(assertDevReadAllowed(tmpRoot, "inputs/dictionary.csv").allowed, true);
		assert.equal(checkPythonCodeGuard(tmpRoot, "pd.read_csv('inputs/dataset.csv')").allowed, false);
		assert.equal(checkPythonCodeGuard(tmpRoot, "pd.read_csv('inputs/raw/app.csv')").allowed, false);
		assert.equal(checkPythonCodeGuard(tmpRoot, "load_raw_df('app.csv')").allowed, false);
		assert.equal(checkPythonCodeGuard(tmpRoot, "list_raw_files()").allowed, false);
		assert.equal(checkPythonCodeGuard(tmpRoot, "import subprocess; subprocess.Popen(['cmd'])").allowed, false);
	});

	it("redacts Chinese ID cards & mobile numbers and truncates oversized outputs", () => {
		const sensitive = "客户 11010119900101123X 手机 13812345678\n" + "row_data\n".repeat(200);
		const res = sanitizeToolOutput(sensitive, tmpRoot, "test_dump");
		assert.equal(res.redactedCount, 2);
		assert.equal(res.truncated, true);
		assert.ok(res.text.includes("[ID_REDACTED]"));
		assert.ok(res.text.includes("[PHONE_REDACTED]"));
		assert.ok(!res.text.includes("11010119900101123X"));
		assert.ok(!res.text.includes("13812345678"));
		assert.ok(res.savedFullPath);
	});
});

describe("Generic Web Host + Pi 1.6.0 integration", () => {
    it("boots without a sibling engine, handles project inputs and exposes generic resources", async () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), "generic-host-"));
        const source = path.join(root, "source.csv"), body = "id,value,label\n1,10,0\n2,20,1\n";
        fs.writeFileSync(source, body);
        const config = { ...loadAppConfig(), port: 0, workbenchRoot: path.join(root, "projects"), uploadsRoot: path.join(root, "uploads") };
        const app = createRiskMindServer(config);
        await new Promise<void>(resolve => app.server.listen(0, "127.0.0.1", resolve));
        const address = app.server.address(); assert.ok(address && typeof address === "object");
        const url = `http://127.0.0.1:${address.port}`;
        const post = (route: string, body: unknown) => fetch(url + route, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
        try {
            const health = await (await fetch(url + "/api/v2/health")).json();
            assert.equal(health.ok, true); assert.equal(health.piVersion, "1.6.0");
            assert.deepEqual(health.presets, []);
            assert.equal((await fetch(url + "/")).status, 200);
            const created = await post("/api/v2/cases", { caseId: "general", goal: "编写分析代码", datasetPath: source });
            assert.equal(created.status, 201, await created.clone().text());
            const detail = await (await fetch(url + "/api/v2/cases/general")).json();
            for (const name of ["python_exec", "dev_read", "dev_write", "dev_edit", "ask_user"]) assert.ok(detail.conversation.activeTools.includes(name), name);
            for (const name of ["riskmind_cli", "request_confirmation", "set_project_modeling_params", "bash", "codemode"]) assert.ok(!detail.conversation.activeTools.includes(name), name);
            const form = new FormData(); form.append("files", new Blob(["x\n1\n"]), "events.csv");
            assert.equal((await fetch(url + "/api/v2/cases/general/raw-files", { method: "POST", body: form })).status, 200);
            assert.equal((await fetch(url + "/api/v2/cases/general/raw-files/events.csv", { method: "DELETE" })).status, 200);
            const dictionary = new FormData(); dictionary.append("dictionary", new Blob(["field,name\nvalue,Value\n"]), "fields.csv");
            assert.equal((await fetch(url + "/api/v2/cases/general/dictionary", { method: "POST", body: dictionary })).status, 200);
            const compressed = new FormData(); compressed.append("dataset", new Blob([new Uint8Array(zlib.gzipSync(Buffer.from(body)))]), "input.csv.gz");
            assert.equal((await fetch(url + "/api/v2/cases/general/dataset", { method: "POST", body: compressed })).status, 200);
            const notebook = await (await fetch(url + "/api/v2/cases/general/export/notebook")).json();
            assert.equal(notebook.nbformat, 4);
            assert.equal(fs.existsSync(path.join(config.workbenchRoot, "_effective_modeling.yaml")), false);
            assert.equal((await post("/api/v2/cases/general/confirm", { kind: "oot" })).status, 410);
            const summary = await (await fetch(url + "/api/v2/assets/summary")).json();
            assert.equal(summary.counts.projects, 1);
            assert.equal((await fetch(url + "/api/v2/assets/kb/taxonomy")).status, 410);
        } finally {
            await app.close(); assert.equal(path.dirname(root), os.tmpdir()); fs.rmSync(root, { recursive: true, force: true });
        }
    });
});
