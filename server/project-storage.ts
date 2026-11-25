import * as fs from "node:fs";
import * as path from "node:path";
import { realPath, isWithin } from "../extensions/agent-workspace/guardrails.ts";

export const GENERIC_RUNTIME_PROFILE = "generic-agent/v1";
export interface ProjectMetadata { schema_version: "2.0"; case_id: string; runtime_profile: string; goal: string; created_at: string; capability_ids: string[] }
export class ProjectStorageError extends Error {
	constructor(readonly status: number, message: string) { super(message); this.name = "ProjectStorageError"; }
}
export function readJson(file: string): any | null {
	if (!fs.existsSync(file)) return null;
	try { return JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "")); } catch { return null; }
}
export function writeJson(file: string, payload: unknown): void {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, JSON.stringify(payload, null, 2), "utf8");
}
export function readProjectMetadata(root: string): ProjectMetadata | null { return readJson(projectPath(root, "case.json")); }
export function isLegacyProject(root: string): boolean {
	const meta = readProjectMetadata(root);
	return meta?.schema_version !== "2.0" || meta.runtime_profile !== GENERIC_RUNTIME_PROFILE || !Array.isArray(meta.capability_ids);
}
export function assertMutableProject(root: string): void {
	if (!fs.existsSync(projectPath(root, "case.json"))) throw new ProjectStorageError(404, "项目不存在");
	if (isLegacyProject(root)) throw new ProjectStorageError(409, "LEGACY_PROJECT_READ_ONLY: 旧项目仅供查看历史，请新建通用项目继续工作");
}
export function projectPath(root: string, relative: string): string {
	const base = realPath(root), target = realPath(path.resolve(base, relative));
	if (!isWithin(target, base)) throw new ProjectStorageError(403, "PROJECT_PATH_DENIED: 路径越出项目目录");
	return target;
}
export interface ProjectFile { name: string; path: string; relPath: string; size: number; updatedAt: string; url: string }
export function listProjectFiles(root: string, directories: string[]): ProjectFile[] {
	const base = realPath(root), result: ProjectFile[] = [];
	function scan(relative: string) {
		let full: string;
		try { full = projectPath(base, relative); } catch { return; }
		if (!fs.existsSync(full)) return;
		for (const entry of fs.readdirSync(full, { withFileTypes: true })) {
			if (entry.isSymbolicLink()) continue;
			const rel = path.join(relative, entry.name);
			if (entry.isDirectory()) { scan(rel); continue; }
			if (!entry.isFile()) continue;
			let target: string; try { target = projectPath(base, rel); } catch { continue; }
			const stat = fs.statSync(target), portable = rel.replace(/\\/g, "/");
			result.push({ name: entry.name, path: portable, relPath: portable, size: stat.size, updatedAt: stat.mtime.toISOString(), url: `/api/v2/cases/${encodeURIComponent(path.basename(base))}/files?path=${encodeURIComponent(portable)}` });
		}
	}
	for (const directory of directories) scan(directory);
	return result.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.path.localeCompare(b.path));
}
