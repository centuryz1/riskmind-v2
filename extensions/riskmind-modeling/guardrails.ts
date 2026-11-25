import * as fs from "node:fs";
import * as path from "node:path";

const FORBIDDEN_READ_TOP_DIRS = new Set(["validation", "models", "delivery", "scoring"]);

export interface GuardCheckResult {
	allowed: boolean;
	reason?: string;
	resolvedPath?: string;
}

export function isSplitLocked(caseRoot: string): boolean {
	return (
		fs.existsSync(path.join(caseRoot, "work", "data", "evaluation.parquet")) ||
		fs.existsSync(path.join(caseRoot, "manifests", "split-manifest.json"))
	);
}

function normalizeForCompare(p: string): string {
	return path.resolve(p).replace(/\\/g, "/").toLowerCase();
}

function isWithin(target: string, root: string): boolean {
	const rel = path.relative(path.resolve(root), path.resolve(target));
	return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

export function assertDevReadAllowed(caseRoot: string, rawPath: string): GuardCheckResult {
	const root = path.resolve(caseRoot);
	const resolved = path.isAbsolute(rawPath) ? path.resolve(rawPath) : path.resolve(root, rawPath);
	const low = normalizeForCompare(resolved);

	if (low.endsWith("/evaluation.parquet") || low.includes("/work/data/evaluation")) {
		return {
			allowed: false,
			reason: "RISK_GUARDRAIL_BLOCKED: 严禁读取留出验证集 evaluation.parquet（OOT 硬隔离）。",
		};
	}

	if (!isWithin(resolved, root)) {
		return {
			allowed: false,
			reason: `RISK_GUARDRAIL_BLOCKED: 禁止读取当前案件目录以外的路径: ${rawPath}`,
		};
	}

	const relPosix = path.relative(root, resolved).replace(/\\/g, "/");
	const parts = relPosix.toLowerCase().split("/").filter(Boolean);
	const top = parts[0] || "";
	const isTopLevelDictionary = parts.length === 2 && top === "inputs" && parts[1].startsWith("dictionary");

	if (FORBIDDEN_READ_TOP_DIRS.has(top)) {
		return {
			allowed: false,
			reason: `RISK_GUARDRAIL_BLOCKED: 禁止直接读取受控保险箱目录 ${top}/。请使用 riskmind_cli 查看合规摘要。`,
		};
	}

	if (top === "inputs" && isSplitLocked(root) && !isTopLevelDictionary) {
		return {
			allowed: false,
			reason:
				"RISK_GUARDRAIL_BLOCKED: 数据切分已完成，为防止通过原始全量表或原始多表旁路读取留出样本，已锁定 inputs/ 原始数据（仅保留顶层数据字典可读）；请读取 work/data/development.parquet 或调用 load_dev_df()。",
		};
	}

	return { allowed: true, resolvedPath: resolved };
}

export function assertScratchWriteAllowed(caseRoot: string, rawPath: string): GuardCheckResult {
	const root = path.resolve(caseRoot);
	const scratchRoot = path.join(root, "scratch");
	const resolved = path.isAbsolute(rawPath) ? path.resolve(rawPath) : path.resolve(root, rawPath);

	if (!isWithin(resolved, scratchRoot)) {
		return {
			allowed: false,
			reason: `RISK_GUARDRAIL_BLOCKED: 仅允许写入当前案件的 scratch/ 目录，禁止修改受控路径: ${rawPath}`,
		};
	}

	return { allowed: true, resolvedPath: resolved };
}

export function checkPythonCodeGuard(caseRoot: string, code: string): GuardCheckResult {
	const low = code.toLowerCase();
	if (low.includes("evaluation.parquet")) {
		return {
			allowed: false,
			reason: "RISK_GUARDRAIL_BLOCKED: Python 探索代码禁止引用留出验证集 evaluation.parquet。",
		};
	}
	if (/\bsubprocess\b|\bos\.system\b|\bos\.popen\b|\bos\.spawn|\bshutil\.rmtree\b/.test(low)) {
		return {
			allowed: false,
			reason: "RISK_GUARDRAIL_BLOCKED: Python 探索内核禁止启动外部子进程或执行破坏性目录删除。",
		};
	}
	if (
		isSplitLocked(caseRoot) &&
		(/inputs[\\/]+(dataset|raw)/i.test(code) || /\b(list_raw_files|load_raw_df)\s*\(/i.test(code))
	) {
		return {
			allowed: false,
			reason:
				"RISK_GUARDRAIL_BLOCKED: 切分已锁定，禁止再读取 inputs/dataset.* 或 inputs/raw/*，请使用 load_dev_df() 读取开发集。",
		};
	}
	if (/(decisions|manifests|models|validation|delivery)[\\/]/i.test(code) && /\bopen\s*\(|write_text|write_bytes|to_csv|to_parquet|to_json/i.test(code)) {
		return {
			allowed: false,
			reason: "RISK_GUARDRAIL_BLOCKED: 禁止在 Python 探索代码中写入 decisions/、manifests/、models/、validation/ 或 delivery/。",
		};
	}
	return { allowed: true };
}

const CN_ID_CARD_RE = /\b[1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx]\b/g;
const CN_PHONE_RE = /(?<!\d)1[3-9]\d{9}(?!\d)/g;

export interface SanitizeResult {
	text: string;
	redactedCount: number;
	truncated: boolean;
	savedFullPath?: string;
}

export function sanitizeToolOutput(
	rawText: string,
	caseRoot: string,
	tag: string,
	maxChars = 14000,
	maxLines = 140,
): SanitizeResult {
	let redactedCount = 0;
	let text = rawText.replace(CN_ID_CARD_RE, () => {
		redactedCount += 1;
		return "[ID_REDACTED]";
	});
	text = text.replace(CN_PHONE_RE, () => {
		redactedCount += 1;
		return "[PHONE_REDACTED]";
	});

	const lines = text.split(/\r?\n/);
	let truncated = false;
	let savedFullPath: string | undefined;

	if (text.length > maxChars || lines.length > maxLines) {
		truncated = true;
		try {
			const logsDir = path.join(caseRoot, "scratch", "logs");
			fs.mkdirSync(logsDir, { recursive: true });
			const safeTag = tag.replace(/[^\w-]+/g, "_").slice(0, 48) || "output";
			const fullFile = path.join(logsDir, `${Date.now()}_${safeTag}.txt`);
			fs.writeFileSync(fullFile, text, "utf-8");
			savedFullPath = path.relative(caseRoot, fullFile).replace(/\\/g, "/");
		} catch {
			// Best-effort full output archival
		}

		const headLines = lines.slice(0, Math.min(80, maxLines - 30));
		const tailLines = lines.slice(-25);
		let compact = `${headLines.join("\n")}\n\n... [已脱敏截断，共 ${lines.length} 行 / ${text.length} 字符；完整输出已存盘: ${savedFullPath ?? "scratch/logs/"}，禁止将大段客户明细送入模型上下文] ...\n\n${tailLines.join("\n")}`;
		if (compact.length > maxChars) {
			compact = `${compact.slice(0, maxChars - 160)}\n... [输出超长已截断，完整内容见 ${savedFullPath ?? "scratch/logs/"}]`;
		}
		text = compact;
	}

	if (redactedCount > 0) {
		text += `\n\n[安全守卫: 已自动脱敏 ${redactedCount} 处疑似身份证/手机号敏感信息]`;
	}

	return { text, redactedCount, truncated, savedFullPath };
}
