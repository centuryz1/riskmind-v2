import dns from "node:dns";
import type { TcpNetConnectOpts } from "node:net";
import { abortable, loadPluginModule } from "./shared.ts";
import { extractPdfPages } from "./pdf-text.ts";

export interface PublicContent { url: string; title: string; content: string; error: string | null; mimeType?: string; status?: number }
type Address = { address: string; family: number };
type RemoteOptions = { allowRanges: string[]; trustEnvProxy: boolean; proxy: string; redirects: "same-origin"; lookup: (host: string) => Promise<Address[]>; domainPolicy: { allow: string[]; deny: string[] } };
type HttpModule = { fetchRemoteUrl: (url: string, init: RequestInit, options: RemoteOptions & { fetch: typeof fetch }) => Promise<Response>; loadFetchContentDomainPolicy: () => RemoteOptions["domainPolicy"] };

// Use fetch and Agent from the same Undici version; Node's built-in fetch can use a different dispatcher API.
export const publicHttpTransport = {
	async fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
		const undici = await loadPluginModule<typeof import("undici")>("undici");
		return await undici.fetch(input instanceof Request ? input.url : String(input), init as any) as unknown as Response;
	},
};

async function readBuffer(response: Response, maxBytes: number, signal: AbortSignal): Promise<Buffer> {
	if (Number(response.headers.get("content-length")) > maxBytes) {
		await response.body?.cancel();
		throw new Error(`内容超过 ${maxBytes / 1024 / 1024} MB 读取上限。`);
	}
	const reader = response.body?.getReader();
	if (!reader) return Buffer.alloc(0);
	const chunks: Buffer[] = [];
	let size = 0;
	try {
		while (true) {
			const { done, value } = await abortable(reader.read(), signal);
			if (done) break;
			size += value.byteLength;
			if (size > maxBytes) throw new Error(`内容超过 ${maxBytes / 1024 / 1024} MB 读取上限。`);
			chunks.push(Buffer.from(value));
		}
		return Buffer.concat(chunks);
	} finally {
		await reader.cancel().catch(() => {});
		reader.releaseLock();
	}
}

async function readableHtml(html: string, url: string): Promise<{ title: string; content: string }> {
	const [{ parseHTML }, { Readability }, { default: Turndown }] = await Promise.all([
		loadPluginModule<{ parseHTML: (html: string) => { document: any } }>("linkedom"),
		loadPluginModule<{ Readability: new (document: any, options: { charThreshold: number }) => { parse: () => { title?: string; content?: string } | null } }>("@mozilla/readability"),
		loadPluginModule<{ default: new () => { turndown: (html: string) => string } }>("turndown"),
	]);
	const { document } = parseHTML(html);
	const title = document.title?.trim() || url;
	for (const node of document.querySelectorAll("script,style,noscript,template,svg,canvas,iframe,[hidden],[aria-hidden='true']")) node.remove();
	for (const anchor of document.querySelectorAll("a[href]")) {
		try { anchor.setAttribute("href", new URL(anchor.getAttribute("href"), url).href); } catch { anchor.removeAttribute("href"); }
	}
	const main = document.querySelector("main,article,[role='main']") || document.body;
	const article = new Readability(document.cloneNode(true), { charThreshold: 0 }).parse();
	const source = article?.content || main?.innerHTML || "";
	const content = new Turndown().turndown(source).trim();
	if (!content) throw new Error("网页未提供可提取的正文，可能需要浏览器登录或等待页面加载。");
	return { title: article?.title?.trim() || title, content };
}

/** Only HTTP transport and local text parsers: no vendor cloning, cloud PDF routes or shared PDF cache. */
export async function readPublicContent(url: string, signal?: AbortSignal): Promise<PublicContent> {
	const deadline = AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(30_000)]);
	const { Agent } = await loadPluginModule<typeof import("undici")>("undici");
	const answers = new Map<string, Address[]>();
	const lookup = async (host: string) => {
		const addresses = await abortable(dns.promises.lookup(host, { all: true, verbatim: true }), deadline);
		answers.set(host.toLowerCase(), addresses);
		return addresses;
	};
	// DNS is resolved and validated once per request; the socket uses those exact public answers.
	const pinnedLookup: NonNullable<TcpNetConnectOpts["lookup"]> = (host, options, callback) => {
		const addresses = answers.get(host.toLowerCase().replace(/\.$/, ""));
		const matches = addresses?.filter(address => !options.family || Number(options.family) === address.family);
		if (!matches?.length) return callback(new Error("连接缺少已校验的公网地址。"), "", 4);
		if (options.all) (callback as any)(null, matches);
		else callback(null, matches[0].address, matches[0].family);
	};
	const dispatcher = new Agent({ connect: { lookup: pinnedLookup }, connectTimeout: 10_000, headersTimeout: 30_000, bodyTimeout: 30_000 });
	try {
		deadline.throwIfAborted();
		const http = await loadPluginModule<HttpModule>("pi-web-access/ssrf-protection.ts");
		const response = await http.fetchRemoteUrl(url, {
			signal: deadline, headers: { "User-Agent": "RiskMind/2.0", Accept: "text/html,text/plain,text/markdown,application/pdf;q=0.9,*/*;q=0.5" },
			dispatcher, __proxy: "",
		} as RequestInit, { allowRanges: [], trustEnvProxy: false, proxy: "", redirects: "same-origin", lookup, domainPolicy: http.loadFetchContentDomainPolicy(), fetch: publicHttpTransport.fetch });
		if (!response.ok) { await response.body?.cancel(); throw new Error(`HTTP ${response.status}: ${response.statusText}`); }
		const sourceUrl = response.url || url;
		const mimeType = (response.headers.get("content-type") || "").split(";", 1)[0].trim().toLowerCase();
		const pdf = mimeType === "application/pdf" || /\.pdf$/i.test(new URL(sourceUrl).pathname);
		if (!pdf && mimeType && !mimeType.startsWith("text/") && !["application/json", "application/ld+json", "application/xml", "application/xhtml+xml"].includes(mimeType)) {
			await response.body?.cancel(); throw new Error(`不支持的网页内容格式：${mimeType}。`);
		}
		const buffer = await readBuffer(response, (pdf ? 20 : 5) * 1024 * 1024, deadline);
		let title = url, content: string;
		if (pdf) {
			if (!buffer.subarray(0, 1024).includes(Buffer.from("%PDF-"))) throw new Error("公开文件不是有效的 PDF。");
			const { totalPages, pageTexts } = await extractPdfPages(buffer, total => Array.from({ length: Math.min(total, 100) }, (_, i) => i + 1), deadline);
			title = `PDF: ${new URL(sourceUrl).pathname.split("/").pop() || sourceUrl}`;
			content = [`[PDF: ${totalPages} pages; showing ${pageTexts.length}]`, ...pageTexts.flatMap((text, i) => [`### Page ${i + 1}`, text || "[此页没有可提取的文字层。请先 OCR，图像内容尚未读取。]"])].join("\n\n");
		} else {
			content = buffer.toString("utf8");
			if (["text/html", "application/xhtml+xml"].includes(mimeType) || (!mimeType && /^\s*<(?:!doctype|html)/i.test(content))) ({ title, content } = await readableHtml(content, sourceUrl));
		}
		deadline.throwIfAborted();
		return { url, title, content, error: null, mimeType, status: response.status };
	} catch (error) {
		if (signal?.aborted) throw error;
		return { url, title: "", content: "", error: deadline.aborted ? "网页读取超过 30 秒，请稍后重试。" : error instanceof Error ? error.message : String(error) };
	} finally {
		await dispatcher.destroy();
	}
}
