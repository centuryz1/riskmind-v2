import * as fs from "node:fs";
import * as path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { assertWorkspaceReadAllowed, sanitizeToolOutput } from "../agent-workspace/guardrails.ts";
import { blocked } from "./shared.ts";
import { includePptxTables, normalizeOfficeArchive, prepareOfficeText } from "./office.ts";
import { extractPdfPages } from "./pdf-text.ts";

const FORMATS: Record<string, string> = { ".pdf": "pdf", ".docx": "docx", ".xlsx": "xlsx", ".xlsm": "xlsx", ".pptx": "pptx" };
const DOCUMENT_PARAMS = Type.Object({
	path: Type.String({ minLength: 1, description: "当前项目或已启用只读资源中的相对或绝对文档路径。" }),
	offset: Type.Optional(Type.Integer({ minimum: 1, description: "转换文字的起始行，默认 1。" })),
	limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 2000, description: "本次读取的行数。" })),
	pages: Type.Optional(Type.String({ description: 'PDF 页码，例如 "1-10" 或 "3,7"；默认前 20 页，每次最多 100 页。' })),
}, { additionalProperties: false });

export async function registerDocumentPlugin(pi: ExtensionAPI, caseRoot: string, resourceRoots: string[] = []): Promise<void> {
	// The package ships TS source; isolate its Node-version-specific types at this runtime boundary.
	const modules = await Promise.all(["detect", "docx", "pptx", "pages", "xlsx", "truncate"].map((name) => import(`pi-doc-reader/src/${name}.ts`)));
	const detectDocumentFormat = modules[0].detectDocumentFormat as (filename: string) => Promise<string | null>;
	const convertDocx = modules[1].convertDocx as (buffer: Buffer) => Promise<string>;
	const convertPptx = modules[2].convertPptx as (buffer: Buffer) => Promise<string>;
	const parsePageRange = modules[3].parsePageRange as (pages: string | undefined, total: number) => number[] | null;
	const formatPageList = modules[3].formatPageList as (pages: number[]) => string;
	const convertXlsx = modules[4].convertXlsx as (buffer: Buffer) => Promise<string>;
	const sliceAndTruncateDocument = modules[5].sliceAndTruncateDocument as (text: string, options: { offset?: number; limit?: number; label: string }) => string;
	pi.registerTool<typeof DOCUMENT_PARAMS, Record<string, unknown>>({
		name: "read_doc",
		label: "读取文档",
		description: "读取当前项目或已启用只读资源的 PDF、DOCX、XLSX、PPTX 文档文字。PDF 可指定 pages；无文字层的扫描件需先 OCR。遵守项目读取权限，输出自动脱敏。",
		promptSnippet: "读取当前项目的报告、业务说明和文档附件。",
		exposure: "direct",
		defaultActive: true,
		parameters: DOCUMENT_PARAMS,
		async execute(_callId, args, signal) {
			const check = assertWorkspaceReadAllowed({ caseRoot, resourceRoots }, args.path);
			if (!check.allowed) return blocked(check.reason || "文档路径不可读取。");
			const expected = FORMATS[path.extname(args.path).toLowerCase()];
			if (!expected) return blocked("read_doc 仅接受 PDF、DOCX、XLSX、PPTX 文档；数据表分析请使用 python_exec。");
			try {
				signal?.throwIfAborted();
				const realRoot = fs.realpathSync(caseRoot);
				const filename = fs.realpathSync(check.resolvedPath!);
				const realCheck = assertWorkspaceReadAllowed({ caseRoot: realRoot, resourceRoots }, filename);
				if (!realCheck.allowed) return blocked(realCheck.reason || "文档实际路径不可读取。");
				const stat = fs.statSync(filename);
				if (!stat.isFile() || stat.size > 100 * 1024 * 1024) throw new Error("文档必须是大小不超过 100 MB 的文件。");
				const format = await detectDocumentFormat(filename);
				if (format !== expected) throw new Error("文件内容与文档格式不符，或文档已经损坏。请重新导出 PDF、DOCX、XLSX 或 PPTX。");
				const stillAllowed = assertWorkspaceReadAllowed({ caseRoot: realRoot, resourceRoots }, filename);
				if (!stillAllowed.allowed) return blocked(stillAllowed.reason || "文档读取权限已变化。");
				const buffer = fs.readFileSync(filename);
				signal?.throwIfAborted();

				// Use the pinned plugin's parsers without its global cache, image output or built-in-read fallback.
				let markdown: string;
				let totalPages: number | undefined;
				let redactedCount = 0;
				if (format === "pdf") {
					const analysis = await extractPdfPages(buffer, total => {
						const requested = parsePageRange(args.pages, total);
						if (args.pages?.trim() && !requested) throw new Error("PDF 页码无效，请使用 1-10、3,7 等形式。");
						return requested ?? Array.from({ length: Math.min(total, 20) }, (_, i) => i + 1);
					}, signal);
					totalPages = analysis.totalPages;
					const pages = analysis.pages;
					markdown = [`[PDF: ${totalPages} pages — showing pages ${formatPageList(pages)}]`, "",
						...pages.flatMap((page, index) => [`### Page ${page}`, analysis.pageTexts[index]
							|| "[此页没有可提取的文字层。请先 OCR 后重新上传，图像内容尚未读取。]", ""]),
					].join("\n");
				} else {
					if (format === "docx" || format === "pptx") {
						const prepared = await prepareOfficeText(buffer, format);
						redactedCount = prepared.redactedCount;
						markdown = format === "docx" ? await convertDocx(prepared.buffer) : includePptxTables(await convertPptx(prepared.buffer), prepared.tables);
					} else markdown = await convertXlsx(normalizeOfficeArchive(buffer));
				}
				signal?.throwIfAborted();
				const finalCheck = assertWorkspaceReadAllowed({ caseRoot: realRoot, resourceRoots }, filename);
				if (!finalCheck.allowed) return blocked(finalCheck.reason || "文档读取权限已变化。");
				const body = sliceAndTruncateDocument(markdown, { offset: args.offset, limit: args.limit, label: format.toUpperCase() });
				const safe = sanitizeToolOutput(body, caseRoot, "read_doc");
				return { content: [{ type: "text", text: safe.text }], details: { format, totalPages, redactedCount: redactedCount + safe.redactedCount, truncated: safe.truncated } };
			} catch (error) {
				if (signal?.aborted) throw error;
				throw new Error(sanitizeToolOutput(`文档读取失败：${error instanceof Error ? error.message : String(error)}`, caseRoot, "read_doc").text);
			}
		},
	});
}
