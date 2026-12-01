import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, it } from "node:test";
import { exportTelemetryHistory, readProjectTelemetry } from "../../server/telemetry.ts";

const START = 1_710_000_000_000;
const PRIVATE = "synthetic-private-prompt-api-key";
const SCHEMA = `
CREATE TABLE runs (
  id TEXT PRIMARY KEY, session_file TEXT, cwd TEXT NOT NULL,
  started_at INTEGER NOT NULL, ended_at INTEGER, model_provider TEXT, model_id TEXT,
  success INTEGER, error_message TEXT
);
CREATE TABLE turns (
  id TEXT PRIMARY KEY, run_id TEXT NOT NULL, turn_index INTEGER NOT NULL,
  started_at INTEGER NOT NULL, ended_at INTEGER, tool_result_count INTEGER, stop_reason TEXT
);
CREATE TABLE tool_calls (
  tool_call_id TEXT PRIMARY KEY, run_id TEXT NOT NULL, turn_id TEXT,
  tool_name TEXT NOT NULL, started_at INTEGER NOT NULL, ended_at INTEGER, is_error INTEGER,
  args_summary_json TEXT, result_summary_json TEXT, error_message TEXT
);
CREATE TABLE provider_requests (id TEXT PRIMARY KEY, payload_summary_json TEXT, headers_json TEXT);
`;

function createDatabase(root: string, seed = false): DatabaseSync {
	fs.mkdirSync(path.join(root, "runtime"), { recursive: true });
	const db = new DatabaseSync(path.join(root, "runtime", "telemetry.db"));
	db.exec(SCHEMA);
	if (seed) {
		const run = db.prepare("INSERT INTO runs VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)");
		run.run("run-a", PRIVATE, root, START, START + 1000, "local-fixture", "fixture-model", 1, null);
		run.run("run-b", PRIVATE, root, START + 2000, START + 4000, "local-fixture", "fixture-model", 0, `${PRIVATE} 13812345678`);
		const turn = db.prepare("INSERT INTO turns VALUES (?, ?, ?, ?, ?, ?, ?)");
		turn.run("turn-a", "run-a", 0, START, START + 500, 1, PRIVATE);
		turn.run("turn-b", "run-a", 1, START + 500, START + 1000, 1, PRIVATE);
		turn.run("turn-c", "run-b", 0, START + 2000, START + 4000, 1, PRIVATE);
		const tool = db.prepare("INSERT INTO tool_calls VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
		tool.run("tool-a", "run-a", "turn-a", "python_exec", START, START + 100, 0, PRIVATE, PRIVATE, PRIVATE);
		tool.run("tool-b", "run-a", "turn-b", "dev_read", START + 500, START + 550, 0, PRIVATE, PRIVATE, PRIVATE);
		tool.run("tool-c", "run-b", "turn-c", "python_exec", START + 2000, START + 2200, 1, PRIVATE, PRIVATE, PRIVATE);
		db.prepare("INSERT INTO provider_requests VALUES (?, ?, ?)").run("request-a", PRIVATE, PRIVATE);
	}
	return db;
}

function addNewRun(root: string): void {
	const db = new DatabaseSync(path.join(root, "runtime", "telemetry.db"));
	try {
		db.prepare("INSERT INTO runs (id, cwd, started_at, ended_at, model_provider, model_id, success) VALUES (?, ?, ?, ?, ?, ?, ?)")
			.run("run-new", root, START + 5000, START + 8000, "local-fixture", "new-model", 1);
		db.prepare("INSERT INTO turns (id, run_id, turn_index, started_at, ended_at) VALUES (?, ?, ?, ?, ?)")
			.run("turn-new", "run-new", 0, START + 5000, START + 8000);
		db.prepare("INSERT INTO tool_calls (tool_call_id, run_id, turn_id, tool_name, started_at, ended_at, is_error) VALUES (?, ?, ?, ?, ?, ?, ?)")
			.run("tool-new", "run-new", "turn-new", "python_exec", START + 5000, START + 5300, 0);
	} finally { db.close(); }
}

const expectedSummary = {
	totalRuns: 2, succeededRuns: 1, failedRuns: 1, avgRunMs: 1500,
	totalTurns: 3, totalToolCalls: 3, errorToolCalls: 1,
};

describe("portable project telemetry history", () => {
	let temporary: string;
	let source: string;
	let clone: string;
	beforeEach(() => {
		temporary = fs.mkdtempSync(path.join(os.tmpdir(), "riskmind-telemetry-test-"));
		source = path.join(temporary, "source");
		clone = path.join(temporary, "clone");
		fs.mkdirSync(source);
		fs.mkdirSync(clone);
	});
	afterEach(() => {
		assert.equal(path.dirname(temporary), os.tmpdir());
		assert.ok(path.basename(temporary).startsWith("riskmind-telemetry-test-"));
		fs.rmSync(temporary, { recursive: true, force: true });
	});
	async function cloneHistory() {
		createDatabase(source, true).close();
		await exportTelemetryHistory(source);
		fs.mkdirSync(path.join(clone, "runtime"));
		fs.copyFileSync(path.join(source, "runtime", "telemetry-history.json"), path.join(clone, "runtime", "telemetry-history.json"));
	}

	it("keeps the existing unavailable response when neither source exists and never creates a database", async () => {
		assert.deepEqual(await readProjectTelemetry(source), { available: false, summary: null, toolBreakdown: [], recentRuns: [] });
		assert.equal(fs.existsSync(path.join(source, "runtime")), false);
		await assert.rejects(exportTelemetryHistory(source), /telemetry/i);
		assert.equal(fs.existsSync(path.join(source, "runtime")), false);
	});

	it("exports only portable display metadata, with no prompts, paths, tool arguments, provider payloads or error text", async () => {
		createDatabase(source, true).close();
		const snapshot = await exportTelemetryHistory(source);
		assert.equal(snapshot.schema_version, 1);
		assert.ok(Number.isFinite(Date.parse(snapshot.exported_at)));
		assert.deepEqual(Object.keys(snapshot).sort(), ["exported_at", "runs", "schema_version", "tool_calls", "turns"]);
		assert.deepEqual(Object.keys(snapshot.runs[0]).sort(), ["ended_at", "id", "model_id", "model_provider", "started_at", "success"]);
		assert.deepEqual(Object.keys(snapshot.turns[0]).sort(), ["ended_at", "id", "run_id", "started_at", "turn_index"]);
		assert.deepEqual(Object.keys(snapshot.tool_calls[0]).sort(), ["ended_at", "is_error", "run_id", "started_at", "tool_call_id", "tool_name", "turn_id"]);
		const bytes = fs.readFileSync(path.join(source, "runtime", "telemetry-history.json"), "utf8");
		assert.deepEqual(JSON.parse(bytes), snapshot);
		assert.doesNotMatch(bytes, new RegExp(`${PRIVATE}|13812345678|error_message|session_file|args_summary_json|provider_requests|cwd`));
		assert.equal(fs.readdirSync(path.join(source, "runtime")).some(name => name.endsWith(".tmp")), false);
	});

	it("shows the complete original history in a clone containing only the JSON snapshot", async () => {
		await cloneHistory();
		const view = await readProjectTelemetry(clone);
		assert.equal(view.available, true);
		assert.deepEqual(view.summary, expectedSummary);
		assert.deepEqual(view.toolBreakdown, [
			{ toolName: "python_exec", count: 2, errors: 1, avgMs: 150 },
			{ toolName: "dev_read", count: 1, errors: 0, avgMs: 50 },
		]);
		assert.deepEqual(view.recentRuns.map(run => run.id), ["run-b", "run-a"]);
		assert.equal(view.recentRuns[0].errorMessage, null);
		assert.equal(fs.existsSync(path.join(clone, "runtime", "telemetry.db")), false);
	});

	it("retains the snapshot after session initialization has created an empty local database", async () => {
		await cloneHistory();
		createDatabase(clone).close();
		assert.deepEqual((await readProjectTelemetry(clone)).summary, expectedSummary);
		const snapshot = await exportTelemetryHistory(clone);
		assert.equal(snapshot.runs.length, 2, "An empty new database must not erase the handoff snapshot");
	});

	it("deduplicates an original database and its matching snapshot by all three tables' stable IDs", async () => {
		await cloneHistory();
		const view = await readProjectTelemetry(source);
		assert.deepEqual(view.summary, expectedSummary);
		assert.equal(view.recentRuns.length, 2);
		const snapshot = await exportTelemetryHistory(source);
		assert.equal(snapshot.turns.length, 3);
		assert.equal(snapshot.tool_calls.length, 3);
	});

	it("counts new local runs, turns and tool calls alongside cloned history and reexports their union", async () => {
		await cloneHistory();
		createDatabase(clone).close();
		addNewRun(clone);
		const view = await readProjectTelemetry(clone);
		assert.deepEqual(view.summary, { ...expectedSummary, totalRuns: 3, succeededRuns: 2, avgRunMs: 2000, totalTurns: 4, totalToolCalls: 4 });
		assert.equal(view.recentRuns[0].id, "run-new");
		assert.equal(view.recentRuns[0].modelId, "new-model");
		assert.deepEqual(view.toolBreakdown[0], { toolName: "python_exec", count: 3, errors: 1, avgMs: 200 });
		const snapshot = await exportTelemetryHistory(clone);
		assert.equal(snapshot.runs.length, 3);
		assert.equal(snapshot.turns.length, 4);
		assert.equal(snapshot.tool_calls.length, 4);
		assert.deepEqual((await readProjectTelemetry(clone)).summary, view.summary);
	});

	it("prefers updated local completion status for duplicate IDs instead of counting both versions", async () => {
		await cloneHistory();
		const db = new DatabaseSync(path.join(source, "runtime", "telemetry.db"));
		try {
			db.prepare("UPDATE runs SET success = 1, ended_at = ? WHERE id = ?").run(START + 5000, "run-b");
			db.prepare("UPDATE tool_calls SET is_error = 0 WHERE tool_call_id = ?").run("tool-c");
		} finally { db.close(); }
		assert.deepEqual((await readProjectTelemetry(source)).summary, { ...expectedSummary, succeededRuns: 2, failedRuns: 0, avgRunMs: 2000, errorToolCalls: 0 });
	});

	it("keeps valid history when the local database is corrupt or does not yet contain telemetry tables", async () => {
		await cloneHistory();
		const dbPath = path.join(clone, "runtime", "telemetry.db");
		fs.writeFileSync(dbPath, "not a SQLite database");
		assert.deepEqual((await readProjectTelemetry(clone)).summary, expectedSummary);
		assert.equal((await exportTelemetryHistory(clone)).runs.length, 2);
		fs.unlinkSync(dbPath);
		new DatabaseSync(dbPath).close();
		assert.deepEqual((await readProjectTelemetry(clone)).summary, expectedSummary);
	});

	it("falls back to local data for malformed JSON, unsupported schema and malformed table containers", async () => {
		createDatabase(source, true).close();
		const snapshotPath = path.join(source, "runtime", "telemetry-history.json");
		for (const bad of ["{", JSON.stringify({ schema_version: 999, exported_at: new Date().toISOString(), runs: [], turns: [], tool_calls: [] }), JSON.stringify({ schema_version: 1, exported_at: new Date().toISOString(), runs: {}, turns: [], tool_calls: [] })]) {
			fs.writeFileSync(snapshotPath, bad);
			assert.deepEqual((await readProjectTelemetry(source)).summary, expectedSummary);
		}
		fs.writeFileSync(path.join(source, "runtime", "telemetry.db"), "broken");
		assert.equal((await readProjectTelemetry(source)).available, false);
	});

	it("validates row types, timestamps, status and parent IDs while ignoring unapproved snapshot fields", async () => {
		await cloneHistory();
		const snapshotPath = path.join(clone, "runtime", "telemetry-history.json");
		const snapshot = JSON.parse(fs.readFileSync(snapshotPath, "utf8"));
		snapshot.runs[0].error_message = PRIVATE;
		snapshot.runs.push(null, { id: "bad-time", started_at: "yesterday" }, { id: "bad-status", started_at: START, success: 7 });
		snapshot.turns.push({ id: "orphan-turn", run_id: "missing", turn_index: 0, started_at: START, ended_at: null });
		snapshot.tool_calls.push({ tool_call_id: "orphan-tool", run_id: "missing", turn_id: null, tool_name: "hidden", started_at: START, ended_at: null, is_error: 0 });
		fs.writeFileSync(snapshotPath, JSON.stringify(snapshot));
		const view = await readProjectTelemetry(clone);
		assert.deepEqual(view.summary, expectedSummary);
		assert.doesNotMatch(JSON.stringify(view), new RegExp(PRIVATE));
		assert.doesNotMatch(JSON.stringify(await exportTelemetryHistory(clone)), new RegExp(PRIVATE));
	});

	it("rejects telemetry paths escaping the project through a runtime junction", async () => {
		createDatabase(source, true).close();
		fs.symlinkSync(path.join(source, "runtime"), path.join(clone, "runtime"), process.platform === "win32" ? "junction" : "dir");
		await assert.rejects(readProjectTelemetry(clone), /PROJECT_PATH_DENIED/);
		await assert.rejects(exportTelemetryHistory(clone), /PROJECT_PATH_DENIED/);
		assert.equal(fs.existsSync(path.join(source, "runtime", "telemetry-history.json")), false);
	});
});

it("serves snapshot history from the case telemetry GET endpoint before and after a session is initialized", async () => {
	const { createInteractionFixture } = await import("./helpers/interaction-fixture.ts");
	const fixture = await createInteractionFixture();
	try {
		const caseId = await fixture.createCase();
		const root = fixture.app.caseService.caseRoot(caseId);
		createDatabase(root, true).close();
		await exportTelemetryHistory(root);
		fs.unlinkSync(path.join(root, "runtime", "telemetry.db"));
		const before = await fixture.json(caseId, "telemetry");
		assert.equal(before.status, 200);
		assert.deepEqual((await before.json()).summary, expectedSummary);
		assert.equal(fs.existsSync(path.join(root, "runtime", "telemetry.db")), false);
		await fixture.app.sessionHost.ensureSession(caseId);
		const after = await fixture.json(caseId, "telemetry");
		assert.equal(after.status, 200);
		assert.deepEqual((await after.json()).summary, expectedSummary);
	} finally { await fixture.close(); }
});
