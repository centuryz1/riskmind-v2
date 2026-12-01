import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { ImageContent } from "@earendil-works/pi-ai";
import { resizeImage } from "@earendil-works/pi-coding-agent";
import { MODEL_TOTAL_IMAGE_BUDGET } from "../extensions/agent-workspace/context-budget.ts";
import { assertWorkspaceReadAllowed } from "../extensions/agent-workspace/guardrails.ts";
import { assertMutableProject, projectPath } from "./project-storage.ts";
import { CaseService, CaseServiceError, type FileInputSpec } from "./case-service.ts";

const IMAGE_MIMES: Record<string, string> = {
	".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".gif": "image/gif",
};
const DATA_EXTENSIONS = new Set([".csv", ".tsv", ".txt", ".xlsx", ".xlsm", ".xls", ".parquet", ".json", ".csv.gz", ".tsv.gz"]);
const DOCUMENT_EXTENSIONS = new Set([".pdf", ".docx", ".pptx"]);
const DATA_MIMES: Record<string, string> = {
	".csv": "text/csv", ".tsv": "text/tab-separated-values", ".txt": "text/plain", ".json": "application/json",
	".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", ".xlsm": "application/vnd.ms-excel.sheet.macroEnabled.12", ".xls": "application/vnd.ms-excel", ".csv.gz": "application/gzip", ".tsv.gz": "application/gzip",
	".pdf": "application/pdf", ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document", ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
};

export const CHAT_ATTACHMENT_LIMITS = {
	maxFiles: 10,
	maxImageBytes: 10 * 1024 * 1024,
	maxDataBytes: 100 * 1024 * 1024,
	maxTotalBytes: 200 * 1024 * 1024,
	accept: ".png,.jpg,.jpeg,.webp,.gif,.csv,.tsv,.txt,.xlsx,.xlsm,.xls,.parquet,.json,.csv.gz,.tsv.gz,.pdf,.docx,.pptx",
} as const;

export interface ChatAttachment {
	id: string;
	name: string;
	kind: "image" | "data";
	mimeType: string;
	size: number;
	relPath: string;
	url: string;
	createdAt: string;
}

interface PromptRecord {
	prompt: string;
	text: string;
	attachmentIds: string[];
}

interface AttachmentIndex {
	schemaVersion: 1;
	attachments: Record<string, ChatAttachment>;
	checksums?: Record<string, string>;
	prompts: Record<string, PromptRecord>;
}

function extension(name: string): string {
	const lower = name.toLowerCase();
	return lower.endsWith(".csv.gz") ? ".csv.gz" : lower.endsWith(".tsv.gz") ? ".tsv.gz" : path.extname(lower);
}

function promptKey(prompt: string): string {
	return crypto.createHash("sha256").update(prompt).digest("hex");
}

function fileChecksum(filename: string): string {
	const hash = crypto.createHash("sha256");
	const descriptor = fs.openSync(filename, "r");
	try {
		const buffer = Buffer.alloc(64 * 1024);
		let count: number;
		while ((count = fs.readSync(descriptor, buffer, 0, buffer.length, null)) > 0) hash.update(buffer.subarray(0, count));
		return hash.digest("hex");
	} finally { fs.closeSync(descriptor); }
}

function inside(root: string, target: string): boolean {
	const relative = path.relative(path.resolve(root), path.resolve(target));
	return !!relative && !relative.startsWith("..") && !path.isAbsolute(relative);
}

function imageMatches(header: Buffer, mime: string): boolean {
	if (mime === "image/png") return header.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
	if (mime === "image/jpeg") return header[0] === 255 && header[1] === 216 && header[2] === 255;
	if (mime === "image/gif") return ["GIF87a", "GIF89a"].includes(header.subarray(0, 6).toString("ascii"));
	if (mime === "image/webp") return header.subarray(0, 4).toString("ascii") === "RIFF" && header.subarray(8, 12).toString("ascii") === "WEBP";
	return false;
}

/** Project-owned files and presentation metadata; model prompts contain file references, not table contents. */
export class ChatAttachmentService {
	constructor(private readonly cases: CaseService) {}

	private root(caseId: string): string {
		const root = this.cases.caseRoot(caseId);
		if (!fs.existsSync(path.join(root, "case.json"))) throw new CaseServiceError(404, "项目不存在");
		return root;
	}

	private directory(caseId: string): string {
		// Keep attachment identity and
		// captions in the existing requests area rather than in its editable files.
		return projectPath(this.root(caseId), "requests/chat-attachments");
	}

	private readIndex(caseId: string): AttachmentIndex {
		const filename = path.join(this.directory(caseId), "index.json");
		if (!fs.existsSync(filename)) return { schemaVersion: 1, attachments: {}, prompts: {} };
		const index: AttachmentIndex = JSON.parse(fs.readFileSync(filename, "utf8"));
		if (index.schemaVersion !== 1 || !index.attachments || !index.prompts) throw new Error("附件记录格式无效");
		return index;
	}

	private writeIndex(caseId: string, index: AttachmentIndex): void {
		const directory = this.directory(caseId);
		fs.mkdirSync(directory, { recursive: true });
		const temporary = path.join(directory, `${crypto.randomUUID()}.tmp`);
		try {
			fs.writeFileSync(temporary, JSON.stringify(index, null, 2));
			fs.renameSync(temporary, path.join(directory, "index.json"));
		} finally { fs.rmSync(temporary, { force: true }); }
	}

	async save(caseId: string, files: FileInputSpec[]): Promise<ChatAttachment[]> {
		const root = this.root(caseId);
		assertMutableProject(root);
		if (!files.length || files.length > CHAT_ATTACHMENT_LIMITS.maxFiles) throw new CaseServiceError(400, "每次请选择 1 至 10 个附件");
		let total = 0;
		const prepared = files.map((file) => {
			const name = path.basename(file.originalName || path.basename(file.path));
			const ext = extension(name);
			const kind = IMAGE_MIMES[ext] ? "image" : DATA_EXTENSIONS.has(ext) || DOCUMENT_EXTENSIONS.has(ext) ? "data" : null;
			if (!kind) throw new CaseServiceError(400, `暂不支持此文件格式：${name}`);
			const stat = fs.lstatSync(file.path);
			if (!stat.isFile() || !stat.size) throw new CaseServiceError(400, `文件为空或无效：${name}`);
			const limit = kind === "image" ? CHAT_ATTACHMENT_LIMITS.maxImageBytes : CHAT_ATTACHMENT_LIMITS.maxDataBytes;
			if (stat.size > limit) throw new CaseServiceError(413, `${name} 超过${kind === "image" ? "图片 10 MB" : "数据文件 100 MB"}限制`);
			total += stat.size;
			if (total > CHAT_ATTACHMENT_LIMITS.maxTotalBytes) throw new CaseServiceError(413, "本次附件总大小超过 200 MB");
			const mimeType = IMAGE_MIMES[ext] || DATA_MIMES[ext] || "application/octet-stream";
			if (kind === "image") {
				const descriptor = fs.openSync(file.path, "r");
				try {
					const header = Buffer.alloc(12);
					fs.readSync(descriptor, header, 0, header.length, 0);
					if (!imageMatches(header, mimeType)) throw new CaseServiceError(400, `图片内容与格式不符：${name}`);
				} finally { fs.closeSync(descriptor); }
			}
			return { ...file, name, ext, kind: kind as ChatAttachment["kind"], mimeType, size: stat.size };
		});
		for (const file of prepared) {
			// Use the same decoder as Pi; a valid magic header alone does not
			// prove an image can reach the model instead of being silently omitted.
			if (file.kind === "image" && !await resizeImage(fs.readFileSync(file.path), file.mimeType)) throw new CaseServiceError(400, `图片已损坏或无法识别：${file.name}`);
		}

		const directory = this.directory(caseId);
		fs.mkdirSync(directory, { recursive: true });
		const reserved = new Set<string>();
		const attachments: ChatAttachment[] = [];
		const createdPaths: string[] = [];
		try {
			for (const file of prepared) {
				const id = crypto.randomUUID();
				let destination: string;
				if (file.kind === "image") {
					destination = path.join(directory, `${id}${file.ext}`);
					fs.copyFileSync(file.path, destination, fs.constants.COPYFILE_EXCL);
				} else {
					const safeName = file.name.replace(/[^\w\u4e00-\u9fff.-]+/g, "_").replace(/^\.+/, "") || `data${file.ext}`;
					const stem = safeName.slice(0, -file.ext.length);
					let storedName = safeName;
					let suffix = 1;
					while (reserved.has(storedName.toLowerCase()) || fs.existsSync(path.join(root, "inputs", "raw", storedName))) storedName = `${stem}_${++suffix}${file.ext}`;
					reserved.add(storedName.toLowerCase());
					// Save source files through the project-owned input service.
					const saved = await this.cases.uploadRawFiles(caseId, [{ path: file.path, originalName: storedName }]);
					destination = path.join(root, saved[0].relPath);
				}
				createdPaths.push(destination);
				attachments.push({ id, name: file.name, kind: file.kind, mimeType: file.mimeType, size: file.size, relPath: path.relative(root, destination).replace(/\\/g, "/"), url: `/api/v2/cases/${encodeURIComponent(caseId)}/attachments/${id}`, createdAt: new Date().toISOString() });
			}
			const index = this.readIndex(caseId);
			index.checksums ||= {};
			for (const attachment of attachments) {
				index.attachments[attachment.id] = attachment;
				index.checksums[attachment.id] = fileChecksum(path.join(root, attachment.relPath));
			}
			this.writeIndex(caseId, index);
			return attachments;
		} catch (error) {
			for (const filename of createdPaths) if (inside(root, filename)) fs.rmSync(filename, { force: true });
			throw error;
		}
	}

	get(caseId: string, id: string): ChatAttachment {
		const attachment = this.readIndex(caseId).attachments[id];
		if (!attachment || attachment.id !== id) throw new CaseServiceError(400, "附件不存在或不属于当前项目，请重新选择文件");
		return attachment;
	}

	filePath(caseId: string, attachment: ChatAttachment): string {
		const root = this.root(caseId);
		const allowed = attachment.kind === "image" ? this.directory(caseId) : path.join(root, "inputs", "raw");
		const filename = projectPath(root, attachment.relPath);
		if (!inside(allowed, filename) || !fs.existsSync(filename) || !fs.lstatSync(filename).isFile()) throw new CaseServiceError(404, "附件文件已移除或不可读取");
		if (!inside(fs.realpathSync(allowed), fs.realpathSync(filename))) throw new CaseServiceError(400, "无效的附件路径");
		if (attachment.kind === "data" && !assertWorkspaceReadAllowed({ caseRoot: root, resourceRoots: [] }, filename).allowed) throw new CaseServiceError(409, "附件路径不属于当前项目。");
		const checksum = this.readIndex(caseId).checksums?.[attachment.id];
		if (fs.statSync(filename).size !== attachment.size || (checksum && checksum !== fileChecksum(filename))) throw new CaseServiceError(409, `附件文件已被替换或修改，请重新选择文件：${attachment.name}`);
		return filename;
	}

	async preparePrompt(caseId: string, message: string, attachmentIds: unknown): Promise<{ prompt: string; text: string; attachments: ChatAttachment[]; images: ImageContent[] }> {
		if (attachmentIds !== undefined && (!Array.isArray(attachmentIds) || attachmentIds.some((id) => typeof id !== "string"))) throw new CaseServiceError(400, "附件参数无效");
		const ids = [...new Set((attachmentIds || []) as string[])];
		if (ids.length > CHAT_ATTACHMENT_LIMITS.maxFiles) throw new CaseServiceError(400, "每条消息最多携带 10 个附件");
		const attachments = ids.map((id) => this.get(caseId, id));
		const root = this.root(caseId);
		assertMutableProject(root);
		const text = message.trim() || (attachments.every((attachment) => attachment.kind === "image") ? "请分析这些图片。" : attachments.every((attachment) => attachment.kind === "data") ? "请读取并分析这些数据文件。" : "请结合图片和数据文件进行分析。");
		if (!message.trim() && !attachments.length) throw new CaseServiceError(400, "消息不能为空");
		const imageCount = attachments.filter((attachment) => attachment.kind === "image").length;
		const perImageMaxBytes = Math.max(64 * 1024, Math.floor(MODEL_TOTAL_IMAGE_BUDGET / Math.max(1, imageCount)));
		const images: ImageContent[] = [];
		for (const attachment of attachments) {
			const filename = this.filePath(caseId, attachment);
			if (attachment.kind === "image") {
				const bytes = fs.readFileSync(filename);
				if (bytes.length > CHAT_ATTACHMENT_LIMITS.maxImageBytes || !imageMatches(bytes.subarray(0, 12), attachment.mimeType)) throw new CaseServiceError(400, `图片已变化或不可读取：${attachment.name}`);
				const resized = await resizeImage(bytes, attachment.mimeType, {
					maxWidth: 1600,
					maxHeight: 1600,
					maxBytes: perImageMaxBytes,
				});
				if (!resized) throw new CaseServiceError(400, `图片已损坏或无法压缩：${attachment.name}`);
				images.push({ type: "image", mimeType: resized.mimeType, data: resized.data });
			} else if (!assertWorkspaceReadAllowed({ caseRoot: root, resourceRoots: [] }, filename).allowed) throw new CaseServiceError(409, "当前项目的附件路径不可读取");
		}
		let prompt = text;
		if (attachments.length) {
			prompt += "\n\n本轮用户附件：\n" + attachments.map((attachment) => `- ${JSON.stringify({ id: attachment.id, name: attachment.name, kind: attachment.kind, path: attachment.relPath })}`).join("\n");
			if (images.length) prompt += "\n图片按以上附件顺序随本条消息提供，请结合图像内容回答。";
			if (attachments.some((attachment) => DOCUMENT_EXTENSIONS.has(extension(attachment.name)))) prompt += "\nPDF、DOCX、PPTX 文档附件请使用 read_doc(path) 读取；不要用 load_raw_df 读取文档。";
			if (attachments.some((attachment) => attachment.kind === "data" && !DOCUMENT_EXTENSIONS.has(extension(attachment.name)))) prompt += "\n数据文件可在 Python 中通过 load_raw_df(文件名) 读取（使用 path 的文件名部分）。也可使用 load_table(path) 按附件路径读取。";
		}
		return { prompt, text, attachments, images };
	}

	rememberPrompt(caseId: string, prepared: Awaited<ReturnType<ChatAttachmentService["preparePrompt"]>>): void {
		if (!prepared.attachments.length) return;
		const index = this.readIndex(caseId);
		index.prompts[promptKey(prepared.prompt)] = { prompt: prepared.prompt, text: prepared.text, attachmentIds: prepared.attachments.map((attachment) => attachment.id) };
		this.writeIndex(caseId, index);
	}

	presentationResolver(caseId: string): (prompt: string) => { text: string; attachments?: ChatAttachment[] } {
		const index = this.readIndex(caseId);
		return (prompt) => {
			// Pi may append normalization hints after the original image prompt.
			const record = index.prompts[promptKey(prompt)] || Object.values(index.prompts).find((record) => prompt.startsWith(`${record.prompt}\n`));
			if (!record) return { text: prompt };
			return { text: record.text, attachments: record.attachmentIds.map((id) => index.attachments[id]).filter((attachment) => !!attachment) };
		};
	}
}
