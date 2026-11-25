import { isIP } from "node:net";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { sanitizeToolOutput } from "../agent-workspace/guardrails.ts";
import { readPublicContent, type PublicContent } from "./web-content.ts";
import { blocked, loadPluginFactory, loadPluginModule, pluginApi } from "./shared.ts";

function publicUrl(raw: string): boolean {
	try {
		const url = new URL(raw);
		if (!["https:", "http:"].includes(url.protocol) || url.username || url.password) return false;
		const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
		if (!host || host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || (!isIP(host) && !host.includes("."))) return false;
		return true;
	} catch {
		return false;
	}
}

const SEARCH_PARAMS = Type.Object({
	query: Type.Optional(Type.String({ minLength: 1 })),
	queries: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { minItems: 1, maxItems: 4 })),
	numResults: Type.Optional(Type.Integer({ minimum: 1, maximum: 20 })),
	recencyFilter: Type.Optional(Type.Union(["day", "week", "month", "year"].map((value) => Type.Literal(value)))),
	domainFilter: Type.Optional(Type.Array(Type.String())),
	provider: Type.Optional(Type.String()),
}, { additionalProperties: false });
const FETCH_PARAMS = Type.Object({
	url: Type.Optional(Type.String()),
	urls: Type.Optional(Type.Array(Type.String(), { minItems: 1, maxItems: 5 })),
}, { additionalProperties: false });

export async function registerWebPlugin(pi: ExtensionAPI, caseRoot: string): Promise<void> {
	const { generateId, storeResult, holdResults, releaseResults } = await loadPluginModule<{
		generateId: () => string; storeResult: (id: string, data: unknown) => void; holdResults: (ids: Iterable<string>) => void; releaseResults: (ids: Iterable<string>) => void;
	}>("pi-web-access/storage.ts");
	const { expandQueryString, normalizeQueryList } = await loadPluginModule<{
		expandQueryString: (query: unknown) => string[]; normalizeQueryList: (queries: unknown[]) => string[];
	}>("pi-web-access/web-tool-core.ts");
	const ownedIds = new Set<string>();
	const fetchedIds = new Set<string>();
	const releaseFetched = () => { releaseResults(fetchedIds); fetchedIds.clear(); };
	pi.on("session_start", (_event, ctx) => {
		releaseFetched();
		ownedIds.clear();
		for (const entry of ctx.sessionManager.getBranch()) {
			if (entry.type === "custom" && entry.customType === "web-search-results" && typeof (entry.data as any)?.id === "string") ownedIds.add((entry.data as any).id);
		}
	});
	pi.on("session_shutdown", releaseFetched);
	// Use one source-module graph so the adapter and native retrieval share the same result store.
	const factory = await loadPluginFactory("pi-web-access/index.ts");
	const api = pluginApi(pi, (tool) => {
		const name = ({ "Web Search": "web_search", "Fetch Content": "fetch_content", "Get Search Content": "get_search_content" } as Record<string, string>)[tool.label];
		if (!name) return;
		pi.registerTool({
			...tool,
			name,
			exposure: "direct",
			defaultActive: true,
			...(name === "web_search" ? { parameters: SEARCH_PARAMS, description: "搜索公开网页资料，返回来源链接。可提供一个 query 或至多四个 queries；结果全文用 get_search_content 分批读取。" } : {}),
			...(name === "fetch_content" ? { parameters: FETCH_PARAMS, description: "读取公开 HTTP/HTTPS 网页正文或 PDF 文字，返回来源与内容。全文可用 get_search_content 分批读取；本地文档使用 read_doc。", promptSnippet: "读取公开网页正文或 PDF 文字。" } : {}),
			async execute(callId, args, signal, onUpdate, ctx) {
				const params = args as Record<string, unknown>;
				if (name === "fetch_content") {
					const urls = Array.isArray(params.urls) ? params.urls : params.url ? [params.url] : [];
					if (!urls.length || !urls.every((url: unknown) => typeof url === "string")) return blocked("联网工具需要公开 HTTP/HTTPS 地址。");
					if (!urls.every((url) => publicUrl(url))) return blocked("联网工具仅允许公开 HTTP/HTTPS 地址，不能读取本地文件或内网服务。");
					const fetched: PublicContent[] = await Promise.all(urls.map((url) => readPublicContent(url, signal)));
					for (const result of fetched) {
						for (const key of ["content", "title", "error"] as const) if (result[key]) result[key] = sanitizeToolOutput(result[key]!, caseRoot, "fetch_content", Infinity, Infinity).text;
					}
					const responseId = generateId();
					const data = { id: responseId, type: "fetch", timestamp: Date.now(), urls: fetched };
					storeResult(responseId, data);
					holdResults([responseId]); fetchedIds.add(responseId); ownedIds.add(responseId);
					// Inline journal data stays in this project and restores through the vendor's native retrieval lifecycle.
					pi.appendEntry("web-search-results", data);
					const hint = `\n\n---\nFull content is stored as responseId "${responseId}". Use get_search_content({ responseId: "${responseId}", urlIndex: 0, offset: 0 }) to read bounded slices; urlIndex follows the source order.`;
					const body = fetched.length === 1 ? `Source: ${fetched[0].url}\n# ${fetched[0].title}\n\n${fetched[0].error ? `Error: ${fetched[0].error}` : fetched[0].content.slice(0, 12_000)}`
						: fetched.map(result => `- ${result.url}: ${result.error ? `Error: ${result.error}` : `${result.title} (${result.content.length} chars)`}`).join("\n");
					const successful = fetched.filter(result => !result.error).length;
					return { content: [{ type: "text", text: body + hint }], details: { responseId, urls, urlCount: fetched.length, successful, mode: "readable", truncated: fetched.length === 1 && fetched[0].content.length > 12_000, ...(successful ? {} : { error: fetched[0].error }) } };
				}
				if (name === "get_search_content" && !ownedIds.has(String(params.responseId))) return blocked("只能读取当前项目会话取得的联网结果。");
				if (name === "web_search") {
					const queries = normalizeQueryList(Array.isArray(params.queries) ? params.queries : expandQueryString(params.query));
					if (!queries.length || queries.length > 4) return blocked("每次搜索需要一至四个非空查询，请分批搜索。");
					return tool.execute(callId, { ...params, queries, workflow: "none", includeContent: false }, signal, onUpdate, ctx);
				}
				return tool.execute(callId, params, signal, onUpdate, ctx);
			},
		});
	});
	await factory(new Proxy(api, {
		get(target, key) {
			if (key === "appendEntry") return (customType: string, data: any) => {
				if (customType === "web-search-results" && typeof data?.id === "string") ownedIds.add(data.id);
				pi.appendEntry(customType, data);
			};
			return Reflect.get(target, key);
		},
	}));
}
