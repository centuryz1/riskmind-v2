import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { sanitizeToolOutput } from "../extensions/agent-workspace/guardrails.ts";
import { projectPath } from "./project-storage.ts";

export const TELEMETRY_HISTORY_PATH = "runtime/telemetry-history.json";
const MAX_HISTORY_BYTES = 64 * 1024 * 1024;

export interface TelemetryRunMetadata {
	id: string;
	started_at: number;
	ended_at: number | null;
	model_provider: string | null;
	model_id: string | null;
	success: 0 | 1 | null;
}
export interface TelemetryTurnMetadata {
	id: string;
	run_id: string;
	turn_index: number;
	started_at: number;
	ended_at: number | null;
}
export interface TelemetryToolCallMetadata {
	tool_call_id: string;
	run_id: string;
	turn_id: string | null;
	tool_name: string;
	started_at: number;
	ended_at: number | null;
	is_error: 0 | 1 | null;
}
export interface TelemetryHistorySnapshot {
	schema_version: 1;
	exported_at: string;
	runs: TelemetryRunMetadata[];
	turns: TelemetryTurnMetadata[];
	tool_calls: TelemetryToolCallMetadata[];
}
export interface TelemetryView {
	available: boolean;
	summary: {
		totalRuns: number;
		succeededRuns: number;
		failedRuns: number;
		avgRunMs: number | null;
		totalTurns: number;
		totalToolCalls: number;
		errorToolCalls: number;
	} | null;
	toolBreakdown: Array<{ toolName: string; count: number; errors: number; avgMs: number | null }>;
	recentRuns: Array<{
		id: string; startedAt: number; endedAt: number | null; provider: string | null;
		modelId: string | null; success: 0 | 1 | null; errorMessage: string | null;
	}>;
}

interface RunRecord extends TelemetryRunMetadata { errorMessage: string | null }
interface TelemetryRows {
	runs: RunRecord[];
	turns: TelemetryTurnMetadata[];
	tool_calls: TelemetryToolCallMetadata[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}
function isText(value: unknown, maxLength = 512): value is string {
	return typeof value === "string" && value.trim().length > 0 && value.length <= maxLength && !/[\u0000-\u001f]/.test(value);
}
function nullableText(value: unknown): string | null | undefined {
	return value == null ? null : isText(value) ? value : undefined;
}
function isTimestamp(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= 8_640_000_000_000_000;
}
function nullableTimestamp(value: unknown): number | null | undefined {
	return value == null ? null : isTimestamp(value) ? value : undefined;
}
function nullableStatus(value: unknown): 0 | 1 | null | undefined {
	return value == null ? null : value === 0 || value === 1 ? value : undefined;
}
function present<T>(value: T | null): value is T { return value !== null; }

function runRecord(value: unknown, caseRoot: string, includeErrors: boolean): RunRecord | null {
	if (!isRecord(value) || !isText(value.id) || !isTimestamp(value.started_at)) return null;
	const endedAt = nullableTimestamp(value.ended_at);
	const provider = nullableText(value.model_provider), modelId = nullableText(value.model_id);
	const success = nullableStatus(value.success);
	if (endedAt === undefined || (endedAt !== null && endedAt < value.started_at) || provider === undefined || modelId === undefined || success === undefined) return null;
	return {
		id: value.id, started_at: value.started_at, ended_at: endedAt,
		model_provider: provider, model_id: modelId, success,
		errorMessage: includeErrors && typeof value.error_message === "string"
			? sanitizeToolOutput(value.error_message, caseRoot, "telemetry_error", Infinity, Infinity).text.slice(0, 4000)
			: null,
	};
}
function turnRecord(value: unknown): TelemetryTurnMetadata | null {
	if (!isRecord(value) || !isText(value.id) || !isText(value.run_id) || !isTimestamp(value.started_at)
		|| typeof value.turn_index !== "number" || !Number.isSafeInteger(value.turn_index) || value.turn_index < 0) return null;
	const endedAt = nullableTimestamp(value.ended_at);
	if (endedAt === undefined || (endedAt !== null && endedAt < value.started_at)) return null;
	return { id: value.id, run_id: value.run_id, turn_index: value.turn_index, started_at: value.started_at, ended_at: endedAt };
}
function toolRecord(value: unknown): TelemetryToolCallMetadata | null {
	if (!isRecord(value) || !isText(value.tool_call_id) || !isText(value.run_id) || !isText(value.tool_name) || !isTimestamp(value.started_at)) return null;
	const endedAt = nullableTimestamp(value.ended_at), turnId = nullableText(value.turn_id), isError = nullableStatus(value.is_error);
	if (endedAt === undefined || (endedAt !== null && endedAt < value.started_at) || turnId === undefined || isError === undefined) return null;
	return {
		tool_call_id: value.tool_call_id, run_id: value.run_id, turn_id: turnId,
		tool_name: value.tool_name, started_at: value.started_at, ended_at: endedAt, is_error: isError,
	};
}
function normalizeRows(value: { runs: unknown[]; turns: unknown[]; tool_calls: unknown[] }, caseRoot: string, includeErrors: boolean): TelemetryRows {
	return {
		runs: value.runs.map(row => runRecord(row, caseRoot, includeErrors)).filter(present),
		turns: value.turns.map(turnRecord).filter(present),
		tool_calls: value.tool_calls.map(toolRecord).filter(present),
	};
}

function readHistory(caseRoot: string): TelemetryRows | null {
	// Resolve outside the recovery block so an escaping symlink remains a denied path.
	const file = projectPath(caseRoot, TELEMETRY_HISTORY_PATH);
	try {
		const stat = fs.statSync(file);
		if (!stat.isFile() || stat.size > MAX_HISTORY_BYTES) return null;
		const value: unknown = JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
		if (!isRecord(value) || value.schema_version !== 1 || typeof value.exported_at !== "string" || !Number.isFinite(Date.parse(value.exported_at))
			|| !Array.isArray(value.runs) || !Array.isArray(value.turns) || !Array.isArray(value.tool_calls)) return null;
		return normalizeRows({ runs: value.runs, turns: value.turns, tool_calls: value.tool_calls }, caseRoot, false);
	} catch { return null; }
}

async function readDatabase(caseRoot: string, includeErrors: boolean): Promise<TelemetryRows | null> {
	const file = projectPath(caseRoot, "runtime/telemetry.db");
	let db: DatabaseSync | null = null;
	try {
		if (!fs.statSync(file).isFile()) return null;
		const sqlite = await import("node:sqlite");
		db = new sqlite.DatabaseSync(file, { readOnly: true });
		db.exec("PRAGMA busy_timeout = 1500");
		// One read transaction also gives the exporter a consistent view during live runs.
		db.exec("BEGIN");
		const runs = db.prepare(`SELECT id, started_at, ended_at, model_provider, model_id, success${includeErrors ? ", error_message" : ""} FROM runs`).all();
		const turns = db.prepare("SELECT id, run_id, turn_index, started_at, ended_at FROM turns").all();
		const tools = db.prepare("SELECT tool_call_id, run_id, turn_id, tool_name, started_at, ended_at, is_error FROM tool_calls").all();
		db.exec("COMMIT");
		return normalizeRows({ runs, turns, tool_calls: tools }, caseRoot, includeErrors);
	} catch {
		// A new blank database, incompatible schema or damaged local file must not hide portable history.
		return null;
	} finally { try { db?.close(); } catch { /* The reader never owns the live telemetry writer. */ } }
}

function mergeById<T>(history: T[], local: T[], id: (row: T) => string): T[] {
	const merged = new Map<string, T>();
	for (const row of [...history, ...local]) merged.set(id(row), row);
	return [...merged.values()];
}
function compareId(left: string, right: string): number { return left < right ? -1 : left > right ? 1 : 0; }
function mergeRows(history: TelemetryRows | null, local: TelemetryRows | null): TelemetryRows | null {
	if (!history && !local) return null;
	const runs = mergeById(history?.runs ?? [], local?.runs ?? [], row => row.id)
		.sort((a, b) => a.started_at - b.started_at || compareId(a.id, b.id));
	const runIds = new Set(runs.map(run => run.id));
	const turns = mergeById(history?.turns ?? [], local?.turns ?? [], row => row.id).filter(turn => runIds.has(turn.run_id))
		.sort((a, b) => a.started_at - b.started_at || compareId(a.id, b.id));
	const turnRuns = new Map(turns.map(turn => [turn.id, turn.run_id]));
	const tools = mergeById(history?.tool_calls ?? [], local?.tool_calls ?? [], row => row.tool_call_id).filter(tool => runIds.has(tool.run_id))
		.map(tool => tool.turn_id !== null && turnRuns.get(tool.turn_id) !== tool.run_id ? { ...tool, turn_id: null } : tool)
		.sort((a, b) => a.started_at - b.started_at || compareId(a.tool_call_id, b.tool_call_id));
	return { runs, turns, tool_calls: tools };
}
async function loadRows(caseRoot: string, includeErrors: boolean): Promise<TelemetryRows | null> {
	return mergeRows(readHistory(caseRoot), await readDatabase(caseRoot, includeErrors));
}

/** Read the union of portable history and this machine's live telemetry without creating either file. */
export async function readProjectTelemetry(caseRoot: string): Promise<TelemetryView> {
	const rows = await loadRows(caseRoot, true);
	if (!rows) return { available: false, summary: null, toolBreakdown: [], recentRuns: [] };
	let duration = 0, completed = 0, succeeded = 0, failed = 0, toolErrors = 0;
	for (const run of rows.runs) {
		if (run.success === 1) succeeded++;
		if (run.success === 0) failed++;
		if (run.ended_at !== null) { duration += run.ended_at - run.started_at; completed++; }
	}
	const tools = new Map<string, { count: number; errors: number; duration: number; completed: number }>();
	for (const tool of rows.tool_calls) {
		const item = tools.get(tool.tool_name) ?? { count: 0, errors: 0, duration: 0, completed: 0 };
		item.count++;
		if (tool.is_error === 1) { item.errors++; toolErrors++; }
		if (tool.ended_at !== null) { item.duration += tool.ended_at - tool.started_at; item.completed++; }
		tools.set(tool.tool_name, item);
	}
	return {
		available: true,
		summary: {
			totalRuns: rows.runs.length, succeededRuns: succeeded, failedRuns: failed,
			avgRunMs: completed ? Math.round(duration / completed) : null,
			totalTurns: rows.turns.length, totalToolCalls: rows.tool_calls.length, errorToolCalls: toolErrors,
		},
		toolBreakdown: [...tools].map(([toolName, item]) => ({ toolName, count: item.count, errors: item.errors, avgMs: item.completed ? item.duration / item.completed : null }))
			.sort((a, b) => b.count - a.count || compareId(a.toolName, b.toolName)).slice(0, 20),
		recentRuns: [...rows.runs].sort((a, b) => b.started_at - a.started_at || compareId(a.id, b.id)).slice(0, 10).map(run => ({
			id: run.id, startedAt: run.started_at, endedAt: run.ended_at, provider: run.model_provider,
			modelId: run.model_id, success: run.success, errorMessage: run.errorMessage,
		})),
	};
}

/** Atomically refresh runtime/telemetry-history.json using only approved display metadata. */
export async function exportTelemetryHistory(caseRoot: string): Promise<TelemetryHistorySnapshot> {
	const rows = await loadRows(caseRoot, false);
	if (!rows) throw new Error("No readable telemetry history to export");
	const snapshot: TelemetryHistorySnapshot = {
		schema_version: 1,
		exported_at: new Date().toISOString(),
		runs: rows.runs.map(run => ({
			id: run.id, started_at: run.started_at, ended_at: run.ended_at,
			model_provider: run.model_provider, model_id: run.model_id, success: run.success,
		})),
		turns: rows.turns,
		tool_calls: rows.tool_calls,
	};
	const file = projectPath(caseRoot, TELEMETRY_HISTORY_PATH);
	fs.mkdirSync(path.dirname(file), { recursive: true });
	const temporary = projectPath(caseRoot, `runtime/.telemetry-history-${crypto.randomUUID()}.tmp`);
	try {
		fs.writeFileSync(temporary, `${JSON.stringify(snapshot, null, 2)}\n`, { encoding: "utf8", flag: "wx" });
		fs.renameSync(temporary, file);
	} finally { try { fs.unlinkSync(temporary); } catch { /* Renaming consumed the temporary file. */ } }
	return snapshot;
}
