import { strFromU8, strToU8, zipSync } from "fflate";
import { inflateRawSync } from "node:zlib";
import { loadPluginModule } from "./shared.ts";

const MAX_ENTRY = 32 * 1024 * 1024, MAX_EXPANSION = 100 * 1024 * 1024;
function expansionError(): Error { return new Error("Office 文档解压后过大：单个内容最多 32 MB，总计最多 100 MB，文件条目最多 10000 个。"); }
function invalidArchive(): never { throw new Error("Office 文档 ZIP 结构或展开大小与文件声明不符。"); }

function readOfficeArchive(buffer: Buffer): Record<string, Uint8Array> {
	let eocd = -1;
	for (let i = buffer.length - 22; i >= Math.max(0, buffer.length - 65557); i--) {
		if (buffer.readUInt32LE(i) === 0x06054b50 && i + 22 + buffer.readUInt16LE(i + 20) === buffer.length) { eocd = i; break; }
	}
	if (eocd < 0) invalidArchive();
	const count = buffer.readUInt16LE(eocd + 10), directory = buffer.readUInt32LE(eocd + 16), directoryEnd = directory + buffer.readUInt32LE(eocd + 12);
	if (count > 10_000) throw expansionError();
	if (buffer.readUInt16LE(eocd + 4) || buffer.readUInt16LE(eocd + 6) || buffer.readUInt16LE(eocd + 8) !== count || directoryEnd > eocd) invalidArchive();
	const entries: Array<{ name: string; method: number; size: number; expected: number; offset: number }> = [];
	const names = new Set<string>();
	let declaredBytes = 0, position = directory;
	// Validate the whole directory before allocating any expanded payload.
	for (let i = 0; i < count; i++) {
		if (position + 46 > directoryEnd || buffer.readUInt32LE(position) !== 0x02014b50) invalidArchive();
		const nameLength = buffer.readUInt16LE(position + 28), extra = buffer.readUInt16LE(position + 30), comment = buffer.readUInt16LE(position + 32);
		const next = position + 46 + nameLength + extra + comment;
		if (next > directoryEnd) invalidArchive();
		const flags = buffer.readUInt16LE(position + 8), method = buffer.readUInt16LE(position + 10), size = buffer.readUInt32LE(position + 20), expected = buffer.readUInt32LE(position + 24), offset = buffer.readUInt32LE(position + 42);
		const name = buffer.toString(flags & 0x800 ? "utf8" : "latin1", position + 46, position + 46 + nameLength);
		if ((flags & 1) || ![0, 8].includes(method) || names.has(name) || offset === 0xffffffff || size === 0xffffffff) invalidArchive();
		declaredBytes += expected;
		if (expected > MAX_ENTRY || declaredBytes > MAX_EXPANSION) throw expansionError();
		names.add(name); entries.push({ name, method, size, expected, offset }); position = next;
	}
	if (position !== directoryEnd) invalidArchive();
	const files: Record<string, Uint8Array> = Object.create(null);
	let actualBytes = 0;
	for (const entry of entries) {
		if (entry.offset + 30 > directory || buffer.readUInt32LE(entry.offset) !== 0x04034b50) invalidArchive();
		const start = entry.offset + 30 + buffer.readUInt16LE(entry.offset + 26) + buffer.readUInt16LE(entry.offset + 28);
		if (start + entry.size > directory) invalidArchive();
		const compressed = buffer.subarray(start, start + entry.size);
		const limit = Math.max(1, Math.min(MAX_ENTRY, MAX_EXPANSION - actualBytes));
		let content: Buffer;
		try {
			if (entry.method === 0 && compressed.length > limit) throw expansionError();
			// zlib stops at the actual output limit even if ZIP sizes were forged.
			content = entry.method === 0 ? Buffer.from(compressed) : inflateRawSync(compressed, { maxOutputLength: limit });
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ERR_BUFFER_TOO_LARGE") throw expansionError();
			throw error;
		}
		actualBytes += content.length;
		if (actualBytes > MAX_EXPANSION) throw expansionError();
		if (content.length !== entry.expected) invalidArchive();
		files[entry.name] = content;
	}
	return files;
}

export function normalizeOfficeArchive(buffer: Buffer): Buffer {
	return Buffer.from(zipSync(readOfficeArchive(buffer), { level: 0 }));
}

const REDACTIONS = [
	{ pattern: /\b[1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx]\b/g, replacement: "[ID_REDACTED]" },
	{ pattern: /(?<!\d)1[3-9]\d{9}(?!\d)/g, replacement: "[PHONE_REDACTED]" },
];

function redactParagraph(paragraph: any, prefix: string): number {
	const segments: Array<{ node: any; start: number; end: number }> = [];
	let plain = "";
	for (const node of paragraph.getElementsByTagName(`${prefix}:t`)) {
		segments.push({ node, start: plain.length, end: plain.length + node.textContent.length });
		plain += node.textContent;
	}
	const matches = REDACTIONS.flatMap(({ pattern, replacement }) => [...plain.matchAll(pattern)].map(match => ({ start: match.index!, end: match.index! + match[0].length, replacement })))
		.sort((a, b) => b.start - a.start);
	for (const match of matches) {
		let inserted = false;
		for (const segment of segments.filter(segment => segment.start < match.end && segment.end > match.start)) {
			const from = Math.max(0, match.start - segment.start), to = Math.min(segment.end - segment.start, match.end - segment.start);
			segment.node.textContent = segment.node.textContent.slice(0, from) + (inserted ? "" : match.replacement) + segment.node.textContent.slice(to);
			inserted = true;
		}
	}
	return matches.length;
}

function tablesInSlide(document: any): string[] {
	return [...document.getElementsByTagName("a:tbl")].map(table => {
		const rows: string[][] = [...table.getElementsByTagName("a:tr")].map(row => [...row.getElementsByTagName("a:tc")].map(cell =>
			[...cell.getElementsByTagName("a:p")].map(paragraph => [...paragraph.getElementsByTagName("a:t")].map(run => run.textContent).join("")).join(" / ").replace(/\|/g, "\\|").replace(/\s+/g, " ").trim()));
		const width = Math.max(0, ...rows.map(row => row.length));
		if (!width) return "";
		const render = (row: string[]) => `| ${Array.from({ length: width }, (_, i) => row[i] || "").join(" | ")} |`;
		return [render(rows[0]), render(Array(width).fill("---")), ...rows.slice(1).map(render)].join("\n");
	}).filter(Boolean);
}

/** Redact visible runs before style markers are inserted, and retain PowerPoint table text. */
export async function prepareOfficeText(buffer: Buffer, format: "docx" | "pptx"): Promise<{ buffer: Buffer; redactedCount: number; tables: Map<number, string[]> }> {
	const files = readOfficeArchive(buffer);
	if (format === "pptx") for (const name of Object.keys(files)) if (name !== "[Content_Types].xml" && !/^ppt\/(?:slides\/slide|notesSlides\/notesSlide)\d+\.xml$/.test(name)) delete files[name];
	const { DOMParser } = await loadPluginModule<{ DOMParser: new () => { parseFromString: (xml: string, format: string) => any } }>("linkedom");
	let redactedCount = 0;
	const tables = new Map<number, string[]>();
	for (const [name, content] of Object.entries(files)) {
		if (!(format === "docx" ? /^word\/.*\.xml$/ : /^ppt\/(?:slides|notesSlides)\/.*\.xml$/).test(name)) continue;
		const document = new DOMParser().parseFromString(strFromU8(content), "application/xml");
		const prefix = format === "docx" ? "w" : "a";
		let changed = 0;
		for (const paragraph of document.getElementsByTagName(`${prefix}:p`)) changed += redactParagraph(paragraph, prefix);
		redactedCount += changed;
		if (changed) files[name] = strToU8(document.toString());
		const slide = /^ppt\/slides\/slide(\d+)\.xml$/.exec(name);
		if (slide) tables.set(Number(slide[1]), tablesInSlide(document));
	}
	return { buffer: Buffer.from(zipSync(files, { level: 0 })), redactedCount, tables };
}

export function includePptxTables(markdown: string, tables: Map<number, string[]>): string {
	for (const [number, content] of tables) {
		if (!content.length) continue;
		const start = markdown.indexOf(`### Slide ${number}\n`);
		if (start < 0) continue;
		const boundaries = [markdown.indexOf("\n### Slide ", start + 1), markdown.indexOf("\n## Notes", start + 1), markdown.length].filter(index => index >= 0);
		const end = Math.min(...boundaries);
		const section = markdown.slice(start, end).replace("(no text on this slide)", "").trimEnd();
		markdown = markdown.slice(0, start) + section + "\n\n" + content.join("\n\n") + "\n" + markdown.slice(end);
	}
	return markdown;
}
