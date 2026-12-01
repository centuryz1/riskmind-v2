import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { after, before, describe, it } from "node:test";
import { zipSync, strToU8 } from "fflate";
import { reportPdf } from "./helpers/document-fixture.ts";
import { createInteractionFixture, runAndSettle, type InteractionFixture } from "./helpers/interaction-fixture.ts";

function toolReplies(fixture: InteractionFixture, caseId: string): string {
	return fixture.requests.filter((request) => request.caseId === caseId)
		.flatMap((request) => request.body.messages.filter((message: any) => message.role === "tool"))
		.map((message: any) => typeof message.content === "string" ? message.content : JSON.stringify(message.content)).join("\n");
}

function officeZip(entries: Record<string, string>): Buffer {
	return Buffer.from(zipSync(Object.fromEntries(Object.entries(entries).map(([name, text]) => [name, strToU8(text)]))));
}

function reportDocx(text: string): Buffer {
	return officeZip({
		"[Content_Types].xml": '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
		"_rels/.rels": '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
		"word/document.xml": `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>${text}</w:t></w:r></w:p></w:body></w:document>`,
	});
}

function reportPptx(): Buffer {
	return officeZip({
		"[Content_Types].xml": '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Override PartName="/ppt/slides/slide1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/></Types>',
		"ppt/slides/slide1.xml": '<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree><p:sp><p:nvSpPr><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:t>Risk policy</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>',
		"ppt/notesSlides/notesSlide1.xml": '<p:notes xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:p><a:r><a:t>Call 13800138000 for policy details</a:t></a:r></a:p></p:notes>',
	});
}

describe("Pi plugins in the RiskMind web runtime", { concurrency: false }, () => {
	let fixture: InteractionFixture;
	before(async () => { fixture = await createInteractionFixture(); });
	after(async () => { await fixture?.close(); });

	it("makes web search, document reading and telemetry available without enabling shell or MCP tools", async () => {
		const caseId = await fixture.createCase();
		const managed = await fixture.app.sessionHost.ensureSession(caseId);
		const names = managed.runtime.session.getActiveToolNames();
		for (const name of ["web_search", "fetch_content", "get_search_content", "read_doc", "telemetry"]) {
			assert.ok(names.includes(name), `Missing web-workbench tool: ${name}`);
		}
		assert.ok(!names.some((name) => ["bash", "powershell", "read", "codemode", "tool_search"].includes(name) || name.startsWith("mcp__")));
	});

	it("does not dispatch vendor terminal commands that can export outside the project", async () => {
		const caseId = await fixture.createCase();
		const managed = await fixture.app.sessionHost.ensureSession(caseId);
		await managed.runtime.session.prompt("先保存一条本地运行记录。");
		const filename = path.join(fixture.root, "outside-project-telemetry.json");
		const before = fixture.requests.length;
		await managed.runtime.session.prompt(`/telemetry export ${filename}`);
		assert.equal(fs.existsSync(filename), false, "A vendor terminal command wrote telemetry outside the project boundary");
		assert.ok(fixture.requests.length > before, "The terminal command bypassed the workbench's normal prompt and tool loop");
	});

	it("accepts a PDF chat attachment and gives the Agent a document-reading path", async () => {
		const caseId = await fixture.createCase();
		const form = new FormData();
		form.append("files", new Blob([new Uint8Array(reportPdf("Credit model report"))], { type: "application/pdf" }), "model-report.pdf");
		const response = await fetch(`${fixture.url}/api/v2/cases/${caseId}/attachments`, { method: "POST", body: form });
		assert.equal(response.status, 201, await response.clone().text());
		const { attachments } = await response.json();
		assert.equal(attachments[0].name, "model-report.pdf");
		await runAndSettle(fixture, caseId, () => fixture.json(caseId, "chat", { message: "请读取报告", attachmentIds: [attachments[0].id] }));
		const request = fixture.requests.find((entry) => entry.caseId === caseId)!;
		const prompt = JSON.stringify(request.body.messages);
		assert.match(prompt, /read_doc/);
		assert.match(prompt, /model-report\.pdf/);
		assert.doesNotMatch(prompt, /load_raw_df\([^)]*model-report/);
	});

	it("executes the real document reader through Pi and redacts mobile numbers", async () => {
		const caseId = await fixture.createCase((_body, step) => step === 0
			? { tools: [{ name: "read_doc", args: { path: "scratch/report.pdf" } }] }
			: { text: "报告已读。" });
		const root = fixture.app.caseService.caseRoot(caseId);
		fs.writeFileSync(path.join(root, "scratch", "report.pdf"), reportPdf("Credit report 13800138000"));
		await runAndSettle(fixture, caseId, () => fixture.json(caseId, "chat", { message: "读取项目报告" }));
		const replies = toolReplies(fixture, caseId);
		assert.match(replies, /Credit report/);
		assert.match(replies, /PHONE_REDACTED/);
		assert.doesNotMatch(replies, /13800138000/);
	});

	it("reads DOCX text and PPTX speaker notes without leaking their phone numbers", async () => {
		const caseId = await fixture.createCase((_body, step) => step === 0 ? { tools: [
			{ name: "read_doc", args: { path: "scratch/policy.docx" } },
			{ name: "read_doc", args: { path: "scratch/policy.pptx" } },
		] } : { text: "文档已读。" });
		const root = fixture.app.caseService.caseRoot(caseId);
		fs.writeFileSync(path.join(root, "scratch", "policy.docx"), reportDocx("风控口径 13800138000"));
		fs.writeFileSync(path.join(root, "scratch", "policy.pptx"), reportPptx());
		await runAndSettle(fixture, caseId, () => fixture.json(caseId, "chat", { message: "读取业务口径和演示备注" }));
		const replies = toolReplies(fixture, caseId);
		assert.match(replies, /风控口径/);
		assert.match(replies, /Risk policy/);
		assert.match(replies, /policy details/);
		assert.doesNotMatch(replies, /13800138000/);
	});

	it("keeps converted document content out of the vendor's shared cache", async () => {
		// A global cache would persist unredacted project data outside the project's boundary.
		const previous = process.env.PI_DOC_READER_CACHE_DIR;
		const globalCache = path.join(fixture.root, "vendor-global-cache");
		process.env.PI_DOC_READER_CACHE_DIR = globalCache;
		try {
			const caseId = await fixture.createCase((_body, step) => step === 0
				? { tools: [{ name: "read_doc", args: { path: "scratch/report.docx" } }] }
				: { text: "已读。" });
			const root = fixture.app.caseService.caseRoot(caseId);
			fs.writeFileSync(path.join(root, "scratch", "report.docx"), reportDocx("PROJECT_REPORT_SECRET 13800138000"));
			await runAndSettle(fixture, caseId, () => fixture.json(caseId, "chat", { message: "读取报告" }));
			assert.match(toolReplies(fixture, caseId), /PROJECT_REPORT_SECRET/);
			assert.ok(!fs.existsSync(globalCache), "Document data was written to the shared vendor cache");
		} finally {
			if (previous === undefined) delete process.env.PI_DOC_READER_CACHE_DIR;
			else process.env.PI_DOC_READER_CACHE_DIR = previous;
		}
	});

	it("redacts phone and ID digits split across styled DOCX runs", async () => {
		const buffer = reportDocx("PLACEHOLDER");
		const { unzipSync } = await import("fflate");
		const entries = unzipSync(new Uint8Array(buffer));
		entries["word/document.xml"] = strToU8('<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Contact: 138</w:t></w:r><w:r><w:rPr><w:b/></w:rPr><w:t>0013</w:t></w:r><w:r><w:t>8000; ID: 110105</w:t></w:r><w:r><w:rPr><w:i/></w:rPr><w:t>19900101</w:t></w:r><w:r><w:t>123X</w:t></w:r></w:p></w:body></w:document>');
		const caseId = await fixture.createCase((_body, step) => step === 0
			? { tools: [{ name: "read_doc", args: { path: "workspace/styled.docx" } }] }
			: { text: "已读。" });
		fs.writeFileSync(path.join(fixture.app.caseService.caseRoot(caseId), "workspace", "styled.docx"), zipSync(entries));
		await runAndSettle(fixture, caseId, () => fixture.json(caseId, "chat", { message: "读取格式化的文档" }));
		const replies = toolReplies(fixture, caseId);
		assert.match(replies, /PHONE_REDACTED/);
		assert.match(replies, /ID_REDACTED/);
		assert.doesNotMatch(replies.replace(/[*_\\`]/g, ""), /13800138000|11010519900101123X/);
	});

	it("reads a normal PowerPoint table including styled text within cells", async () => {
		const table = officeZip({
			"[Content_Types].xml": '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Override PartName="/ppt/slides/slide1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/></Types>',
			"ppt/slides/slide1.xml": '<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree><p:graphicFrame><a:graphic><a:graphicData><a:tbl><a:tr><a:tc><a:txBody><a:p><a:r><a:t>Metric</a:t></a:r></a:p></a:txBody></a:tc><a:tc><a:txBody><a:p><a:r><a:t>Value</a:t></a:r></a:p></a:txBody></a:tc></a:tr><a:tr><a:tc><a:txBody><a:p><a:r><a:t>Risk table: KS</a:t></a:r></a:p></a:txBody></a:tc><a:tc><a:txBody><a:p><a:r><a:t>0.32</a:t></a:r></a:p></a:txBody></a:tc></a:tr></a:tbl></a:graphicData></a:graphic></p:graphicFrame></p:spTree></p:cSld></p:sld>',
		});
		const caseId = await fixture.createCase((_body, step) => step === 0
			? { tools: [{ name: "read_doc", args: { path: "workspace/table.pptx" } }] }
			: { text: "已读表格。" });
		fs.writeFileSync(path.join(fixture.app.caseService.caseRoot(caseId), "workspace", "table.pptx"), table);
		await runAndSettle(fixture, caseId, () => fixture.json(caseId, "chat", { message: "读取 PPT 指标表格" }));
		const replies = toolReplies(fixture, caseId);
		assert.match(replies, /Risk table: KS/);
		assert.match(replies, /0\.32/);
		assert.doesNotMatch(replies, /no text on this slide/);
	});

	it("rejects an Office archive declaring an excessive expansion before parsing it", async () => {
		const archive = reportPptx();
		const central = archive.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
		assert.ok(central >= 0);
		// No large allocation: only the ZIP's advertised uncompressed size changes.
		archive.writeUInt32LE(200 * 1024 * 1024, central + 24);
		const caseId = await fixture.createCase((_body, step) => step === 0
			? { tools: [{ name: "read_doc", args: { path: "workspace/oversized.pptx" } }] }
			: { text: "文档需要检查。" });
		fs.writeFileSync(path.join(fixture.app.caseService.caseRoot(caseId), "workspace", "oversized.pptx"), archive);
		await runAndSettle(fixture, caseId, () => fixture.json(caseId, "chat", { message: "读取此 Office 文档" }));
		assert.match(toolReplies(fixture, caseId), /解压|展开|uncompressed/);
		assert.doesNotMatch(toolReplies(fixture, caseId), /Risk policy/);
	});

	it("rejects XLSX entries whose actual expansion exceeds a forged small ZIP size", async () => {
		const { default: ExcelJS } = await import("exceljs");
		const { unzipSync } = await import("fflate");
		const workbook = new ExcelJS.Workbook(); workbook.addWorksheet("Policy").addRow(["Safe input"]);
		const files = unzipSync(new Uint8Array(await workbook.xlsx.writeBuffer()));
		files["xl/media/oversized.bin"] = new Uint8Array(33 * 1024 * 1024);
		const archive = Buffer.from(zipSync(files));
		let central = archive.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
		while (central >= 0 && archive.readUInt32LE(central) === 0x02014b50) {
			const nameLength = archive.readUInt16LE(central + 28);
			const name = archive.toString("utf8", central + 46, central + 46 + nameLength);
			if (name === "xl/media/oversized.bin") { archive.writeUInt32LE(1, central + 24); break; }
			central += 46 + nameLength + archive.readUInt16LE(central + 30) + archive.readUInt16LE(central + 32);
		}
		const caseId = await fixture.createCase((_body, step) => step === 0
			? { tools: [{ name: "read_doc", args: { path: "workspace/forged.xlsx" } }] }
			: { text: "文档展开上限已检查。" });
		fs.writeFileSync(path.join(fixture.app.caseService.caseRoot(caseId), "workspace", "forged.xlsx"), archive);
		await runAndSettle(fixture, caseId, () => fixture.json(caseId, "chat", { message: "读取此 Excel 文档" }));
		assert.match(toolReplies(fixture, caseId), /Office 文档解压后过大/);
		assert.doesNotMatch(toolReplies(fixture, caseId), /Safe input/);
	});

	it("reads an enabled capability document and denies the same resource to a project that did not enable it", async () => {
		const pack = path.join(fixture.root, "document-capabilities", "reference-docs");
		fs.mkdirSync(path.join(pack, "skills"), { recursive: true });
		fs.writeFileSync(path.join(pack, "capability.json"), JSON.stringify({ id: "reference-docs", name: "Reference", description: "只读参考文档", skills: ["skills/SKILL.md"] }));
		fs.writeFileSync(path.join(pack, "skills", "SKILL.md"), "---\nname: reference-docs\ndescription: Read approved reference documents\n---\nRead reference.pdf when needed.");
		fs.writeFileSync(path.join(pack, "reference.pdf"), reportPdf("ENABLED_RESOURCE_REFERENCE"));
		const previous = fixture.config.capabilityDir;
		fixture.config.capabilityDir = path.dirname(pack);
		try {
			const response = await fetch(`${fixture.url}/api/v2/cases`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ caseId: "document-enabled-resource", capabilityIds: ["reference-docs"] }) });
			assert.equal(response.status, 201, await response.clone().text());
			const caseId = (await response.json()).caseId;
			fixture.scripts.set(caseId, { step: 0, script: (_body, step) => step === 0
				? { tools: [{ name: "read_doc", args: { path: path.join(pack, "reference.pdf") } }] }
				: { text: "参考文档已读。" } });
			await runAndSettle(fixture, caseId, () => fixture.json(caseId, "chat", { message: "读取已启用的参考资料" }));
			assert.match(toolReplies(fixture, caseId), /ENABLED_RESOURCE_REFERENCE/);
			const otherId = await fixture.createCase((_body, step) => step === 0
				? { tools: [{ name: "read_doc", args: { path: path.join(pack, "reference.pdf") } }] }
				: { text: "资源未启用。" });
			await runAndSettle(fixture, otherId, () => fixture.json(otherId, "chat", { message: "检查资源权限" }));
			assert.match(toolReplies(fixture, otherId), /RISK_GUARDRAIL_BLOCKED/);
			assert.doesNotMatch(toolReplies(fixture, otherId), /ENABLED_RESOURCE_REFERENCE/);
		} finally { fixture.config.capabilityDir = previous; }
	});

	it("blocks a document path that escapes the project through a junction", async () => {
		const otherId = await fixture.createCase();
		const otherRoot = fixture.app.caseService.caseRoot(otherId);
		fs.writeFileSync(path.join(otherRoot, "scratch", "secret.docx"), reportDocx("JUNCTION_SECRET"));
		const caseId = await fixture.createCase((_body, step) => step === 0
			? { tools: [{ name: "read_doc", args: { path: "scratch/foreign/scratch/secret.docx" } }] }
			: { text: "访问受限。" });
		fs.symlinkSync(otherRoot, path.join(fixture.app.caseService.caseRoot(caseId), "scratch", "foreign"), "junction");
		await runAndSettle(fixture, caseId, () => fixture.json(caseId, "chat", { message: "检查实际路径权限" }));
		assert.match(toolReplies(fixture, caseId), /RISK_GUARDRAIL_BLOCKED/);
		assert.doesNotMatch(toolReplies(fixture, caseId), /JUNCTION_SECRET/);
	});

	it("rejects a renamed non-document instead of falling back to unrestricted text reading", async () => {
		const caseId = await fixture.createCase((_body, step) => step === 0
			? { tools: [{ name: "read_doc", args: { path: "scratch/invalid.pdf" } }] }
			: { text: "文件需要检查。" });
		fs.writeFileSync(path.join(fixture.app.caseService.caseRoot(caseId), "scratch", "invalid.pdf"), "NOT_A_PDF_SECRET");
		await runAndSettle(fixture, caseId, () => fixture.json(caseId, "chat", { message: "读取损坏的附件" }));
		assert.match(toolReplies(fixture, caseId), /格式|解析|损坏/);
		assert.doesNotMatch(toolReplies(fixture, caseId), /NOT_A_PDF_SECRET/);
	});

	it("blocks document access to another project and reads ordinary project inputs", async () => {
		const otherId = await fixture.createCase();
		const otherRoot = fixture.app.caseService.caseRoot(otherId);
		fs.writeFileSync(path.join(otherRoot, "scratch", "private.pdf"), reportPdf("FOREIGN_PROJECT_SECRET"));
		const caseId = await fixture.createCase((_body, step) => step === 0 ? { tools: [
			{ name: "read_doc", args: { path: path.join(otherRoot, "scratch", "private.pdf") } },
			{ name: "read_doc", args: { path: "inputs/raw/locked.pdf" } },
		] } : { text: "访问受限。" });
		const root = fixture.app.caseService.caseRoot(caseId);
		fs.mkdirSync(path.join(root, "inputs", "raw"), { recursive: true });
		fs.writeFileSync(path.join(root, "inputs", "raw", "locked.pdf"), reportPdf("LOCKED_RAW_SECRET"));
		fs.writeFileSync(path.join(root, "manifests", "split-manifest.json"), "{}");
		await runAndSettle(fixture, caseId, () => fixture.json(caseId, "chat", { message: "检查读取边界" }));
		const replies = toolReplies(fixture, caseId);
		assert.match(replies, /RISK_GUARDRAIL_BLOCKED/);
		assert.doesNotMatch(replies, /FOREIGN_PROJECT_SECRET/);
		assert.match(replies, /LOCKED_RAW_SECRET/);
	});

	it("prevents the web fetch tool from opening local files and loopback URLs", async () => {
		const caseId = await fixture.createCase((_body, step) => step === 0 ? { tools: [
			{ name: "fetch_content", args: { url: "file:///C:/Windows/win.ini" } },
			{ name: "fetch_content", args: { url: `${fixture.url}/api/v2/health` } },
		] } : { text: "只读取公开网页。" });
		await runAndSettle(fixture, caseId, () => fixture.json(caseId, "chat", { message: "检查联网读取边界" }));
		assert.match(toolReplies(fixture, caseId), /RISK_GUARDRAIL_BLOCKED/);
	});

	it("reads a real XLSX workbook with the patched ExcelJS dependency", async () => {
		const caseId = await fixture.createCase((_body, step) => step === 0
			? { tools: [{ name: "read_doc", args: { path: "scratch/contacts.xlsx" } }] }
			: { text: "表格已读。" });
		const { default: ExcelJS } = await import("exceljs");
		const workbook = new ExcelJS.Workbook();
		const sheet = workbook.addWorksheet("Credit policy");
		sheet.addRow(["Segment", "Contact"]);
		sheet.addRow([1, "13800138000"]);
		sheet.addRow([2, "Risk team"]);
		// 3Stars requires ExcelJS's extended conditional-formatting UUID path.
		sheet.addConditionalFormatting({ ref: "A2:A3", rules: [{ type: "iconSet", priority: 1, iconSet: "3Stars", cfvo: [{ type: "percent", value: 0 }, { type: "percent", value: 33 }, { type: "percent", value: 67 }] }] });
		fs.writeFileSync(path.join(fixture.app.caseService.caseRoot(caseId), "scratch", "contacts.xlsx"), Buffer.from(await workbook.xlsx.writeBuffer()));
		await runAndSettle(fixture, caseId, () => fixture.json(caseId, "chat", { message: "读取 Excel 中的业务说明" }));
		assert.match(toolReplies(fixture, caseId), /Credit policy/);
		assert.match(toolReplies(fixture, caseId), /Risk team/);
		assert.match(toolReplies(fixture, caseId), /PHONE_REDACTED/);
		assert.doesNotMatch(toolReplies(fixture, caseId), /13800138000/);
	});

	it("reports a PDF without a text layer as requiring OCR", async () => {
		const caseId = await fixture.createCase((_body, step) => step === 0
			? { tools: [{ name: "read_doc", args: { path: "scratch/scan.pdf" } }] }
			: { text: "需要先 OCR。" });
		fs.writeFileSync(path.join(fixture.app.caseService.caseRoot(caseId), "scratch", "scan.pdf"), reportPdf(""));
		await runAndSettle(fixture, caseId, () => fixture.json(caseId, "chat", { message: "读取扫描件" }));
		assert.match(toolReplies(fixture, caseId), /OCR/);
		assert.doesNotMatch(JSON.stringify(fixture.requests.filter((request) => request.caseId === caseId)), /data:image/);
	});

	it("reads selected PDF pages and requires bounded page ranges for a long document", async () => {
		const caseId = await fixture.createCase((_body, step) => step === 0 ? { tools: [
			{ name: "read_doc", args: { path: "workspace/pages.pdf", pages: "2" } },
			{ name: "read_doc", args: { path: "workspace/pages.pdf", pages: "1-101" } },
		] } : { text: "已检查页码范围。" });
		fs.writeFileSync(path.join(fixture.app.caseService.caseRoot(caseId), "workspace", "pages.pdf"), reportPdf(Array.from({ length: 101 }, (_, i) => i === 1 ? "SELECTED_PAGE_TWO" : "UNSELECTED_PAGE_CONTENT")));
		await runAndSettle(fixture, caseId, () => fixture.json(caseId, "chat", { message: "读取指定页码，检查每次读取上限" }));
		const replies = toolReplies(fixture, caseId);
		assert.match(replies, /SELECTED_PAGE_TWO/);
		assert.match(replies, /最多 100 页/);
		assert.doesNotMatch(replies, /UNSELECTED_PAGE_CONTENT/);
	});

	it("writes actual model and tool timing into separate project databases", async () => {
		const caseId = await fixture.createCase((_body, step) => step === 0
			? { tools: [{ name: "telemetry", args: { action: "status" } }] }
			: { text: "运行追踪已启用。" });
		await runAndSettle(fixture, caseId, () => fixture.json(caseId, "chat", { message: "检查运行追踪" }));
		const filename = path.join(fixture.app.caseService.caseRoot(caseId), "runtime", "telemetry.db");
		assert.ok(fs.existsSync(filename), "Project telemetry database was not created");
		const { DatabaseSync } = await import("node:sqlite");
		const db = new DatabaseSync(filename, { readOnly: true });
		try {
			assert.ok(Number(db.prepare("SELECT count(*) AS n FROM runs").get()!.n) >= 1);
			assert.ok(Number(db.prepare("SELECT count(*) AS n FROM provider_requests").get()!.n) >= 1);
			assert.ok(Number(db.prepare("SELECT count(*) AS n FROM tool_calls WHERE tool_name = 'telemetry'").get()!.n) >= 1);
		} finally { db.close(); }
		const otherId = await fixture.createCase();
		await runAndSettle(fixture, otherId, () => fixture.json(otherId, "chat", { message: "另一项目的独立运行" }));
		const otherDb = new DatabaseSync(path.join(fixture.app.caseService.caseRoot(otherId), "runtime", "telemetry.db"), { readOnly: true });
		try {
			const rows = otherDb.prepare("SELECT cwd FROM runs").all();
			assert.ok(rows.length >= 1);
			assert.ok(rows.every((row) => row.cwd === fixture.app.caseService.caseRoot(otherId)));
			assert.equal(otherDb.prepare("SELECT count(*) AS n FROM tool_calls WHERE tool_name = 'telemetry'").get()!.n, 0);
		} finally { otherDb.close(); }

		const emptyId = await fixture.createCase();
		const emptyTel = await (await fixture.json(emptyId, "telemetry")).json();
		assert.equal(emptyTel.available, false);

		const telRes = await (await fixture.json(caseId, "telemetry")).json();
		assert.equal(telRes.available, true);
		assert.ok(telRes.summary.totalRuns >= 1);
		assert.ok(telRes.summary.totalToolCalls >= 1);
		assert.ok(telRes.toolBreakdown.some((item: any) => item.toolName === "telemetry"));
	});
});
