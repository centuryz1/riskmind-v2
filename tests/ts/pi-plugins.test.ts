import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { after, before, describe, it } from "node:test";
import { zipSync, strToU8 } from "fflate";
import { createInteractionFixture, runAndSettle, type InteractionFixture } from "./helpers/interaction-fixture.ts";

function reportPdf(text: string): Buffer {
	const stream = `BT /F1 12 Tf 40 750 Td (${text}) Tj ET`;
	const objects = [
		"<< /Type /Catalog /Pages 2 0 R >>",
		"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
		"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
		"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
		`<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`,
	];
	let pdf = "%PDF-1.4\n";
	const offsets = objects.map((object, index) => {
		const offset = Buffer.byteLength(pdf);
		pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
		return offset;
	});
	const xref = Buffer.byteLength(pdf);
	pdf += `xref\n0 6\n0000000000 65535 f \n${offsets.map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("")}trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
	return Buffer.from(pdf);
}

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
	});
});
