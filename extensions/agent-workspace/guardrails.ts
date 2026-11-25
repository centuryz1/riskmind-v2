import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

export interface WorkspaceOptions { caseRoot: string; resourceRoots: string[] }
export interface GuardCheckResult { allowed: boolean; reason?: string; resolvedPath?: string }

/** Resolve existing ancestors too: realpath alone cannot check a new output file. */
export function realPath(raw: string): string {
	let current = path.resolve(raw);
	const tail: string[] = [];
	while (!fs.lstatSync(current, { throwIfNoEntry: false })) {
		const parent = path.dirname(current);
		if (parent === current) throw new Error(`无法解析路径: ${raw}`);
		tail.unshift(path.basename(current));
		current = parent;
	}
	return path.join(fs.realpathSync.native(current), ...tail);
}

export function isWithin(target: string, root: string): boolean {
	const rel = path.relative(root, target);
	return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

const HOST_SCRATCH = new Set(["sessions", "charts", "logs", "notebook_cells.jsonl"]);
function writableRelative(root: string, target: string): boolean {
	const parts = path.relative(root, target).toLowerCase().split(path.sep);
	return parts[0] === "workspace" || (parts[0] === "scratch" && !HOST_SCRATCH.has(parts[1]));
}

function lexicalProjectRoot(root: string, target: string): string | null {
	if (isWithin(target, root)) return root;
	let alias: string | null = null;
	for (let ancestor = target;; ancestor = path.dirname(ancestor)) {
		if (path.relative(root, realPath(ancestor)) === "") alias = ancestor;
		if (path.dirname(ancestor) === ancestor) return alias;
	}
}

export function assertWorkspaceReadAllowed(options: WorkspaceOptions, rawPath: string): GuardCheckResult {
	try {
		const root = realPath(options.caseRoot);
		const resolved = realPath(path.resolve(root, rawPath));
		if ([root, ...options.resourceRoots.map(realPath)].some(r => isWithin(resolved, r))) {
			return { allowed: true, resolvedPath: resolved };
		}
	} catch { /* Invalid paths are denied. */ }
	return { allowed: false, reason: `WORKSPACE_ACCESS_DENIED: 路径不属于当前项目或已启用资源: ${rawPath}` };
}

export function assertWorkspaceWriteAllowed(options: WorkspaceOptions, rawPath: string): GuardCheckResult {
	try {
		const root = realPath(options.caseRoot);
		const lexical = path.resolve(root, rawPath);
		const resolved = realPath(lexical);
		const lexicalRoot = lexicalProjectRoot(root, lexical);
		if (lexicalRoot && isWithin(resolved, root) && writableRelative(lexicalRoot, lexical) && writableRelative(root, resolved)) {
			return { allowed: true, resolvedPath: resolved };
		}
	} catch { /* Invalid paths are denied. */ }
	return { allowed: false, reason: `WORKSPACE_WRITE_DENIED: 只允许写入 workspace/ 和 scratch/ 的普通文件，输入与宿主记录只读: ${rawPath}` };
}

export interface SanitizeResult { text: string; redactedCount: number; truncated: boolean; savedFullPath?: string }
export function sanitizeToolOutput(raw: string, caseRoot: string, tag: string, maxChars = 14000, maxLines = 140): SanitizeResult {
	let redactedCount = 0;
	let text = raw.replace(/\b[1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx]\b/g, () => { redactedCount++; return "[ID_REDACTED]"; })
		.replace(/(?<!\d)1[3-9]\d{9}(?!\d)/g, () => { redactedCount++; return "[PHONE_REDACTED]"; });
	const lines = text.split(/\r?\n/);
	const truncated = text.length > maxChars || lines.length > maxLines;
	let savedFullPath: string | undefined;
	if (truncated) {
		const root = realPath(caseRoot);
		const logs = realPath(path.join(root, "runtime", "tool-output"));
		if (!isWithin(logs, root)) throw new Error("宿主输出目录越界");
		fs.mkdirSync(logs, { recursive: true });
		savedFullPath = path.join(logs, `${crypto.randomUUID()}_${tag.replace(/[^\w-]/g, "_").slice(0, 48)}.txt`);
		// Archive the complete redacted output, never a second unredacted copy.
		fs.writeFileSync(savedFullPath, text, "utf8");
		text = `${lines.slice(0, 80).join("\n")}\n\n... [已截断 ${lines.length} 行；完整脱敏输出: ${path.relative(root, savedFullPath)}] ...\n\n${lines.slice(-25).join("\n")}`;
		if (text.length > maxChars) text = text.slice(0, maxChars) + "\n[输出已截断]";
	}
	if (redactedCount) text += `\n[已脱敏 ${redactedCount} 处疑似身份证或手机号]`;
	return { text, redactedCount, truncated, savedFullPath };
}
