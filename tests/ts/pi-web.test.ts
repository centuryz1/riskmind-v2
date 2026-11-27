import assert from "node:assert/strict";
import dns from "node:dns";
import * as fs from "node:fs";
import * as http from "node:http";
import { syncBuiltinESMExports } from "node:module";
import * as path from "node:path";
import { after, before, describe, it, mock } from "node:test";
import { reportPdf } from "./helpers/document-fixture.ts";
import { publicHttpTransport } from "../../extensions/pi-plugins/web-content.ts";
import { loadPluginModule } from "../../extensions/pi-plugins/shared.ts";
import { createInteractionFixture, runAndSettle, type InteractionFixture } from "./helpers/interaction-fixture.ts";

function lastToolText(body: any): string {
	const message = body.messages.filter((entry: any) => entry.role === "tool").at(-1);
	return typeof message?.content === "string" ? message.content : JSON.stringify(message?.content);
}

function toolReplies(fixture: InteractionFixture, caseId: string): string {
	return fixture.requests.filter((request) => request.caseId === caseId)
		.flatMap((request) => request.body.messages.filter((message: any) => message.role === "tool"))
		.map((message: any) => typeof message.content === "string" ? message.content : JSON.stringify(message.content)).join("\n");
}

describe("Pi public-web integration", { concurrency: false }, () => {
	let fixture: InteractionFixture;
	const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
	before(async () => {
		fixture = await createInteractionFixture();
		process.env.PI_CODING_AGENT_DIR = fixture.config.agentDir;
		// A permissive personal Pi setting must not widen this workbench's public-web boundary.
		fs.writeFileSync(path.join(fixture.config.agentDir, "web-search.json"), JSON.stringify({
			ssrf: { allowRanges: ["10.0.0.0/8"] },
			pdf: { provider: "endpoint", endpointUrl: "http://intranet.example.test/pdf-parser" },
		}));
		await fixture.app.sessionHost.ensureSession(await fixture.createCase());
	});
	after(async () => {
		await fixture?.close();
		if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
	});

	it("accepts public IPv6 pages and blocks private DNS answers and redirects", async () => {
		const originalFetch = globalThis.fetch;
		let privateRequests = 0;
		const fetchMock = mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = new URL(input instanceof Request ? input.url : String(input));
			if (url.hostname === "127.0.0.1") return originalFetch(input, init);
			if (url.hostname === "intranet.example.test") {
				privateRequests++;
				return new Response("PRIVATE_NETWORK_SECRET", { headers: { "content-type": "text/plain" } });
			}
			if (url.pathname === "/redirect") return new Response(null, { status: 302, headers: { location: "http://intranet.example.test/private" } });
			assert.equal(url.hostname, "[2606:4700::1111]");
			return new Response("PUBLIC_IPV6_PAGE", { headers: { "content-type": "text/plain" } });
		});
		const transportMock = mock.method(publicHttpTransport, "fetch", globalThis.fetch);
		const dnsMock = mock.method(dns.promises, "lookup", async (hostname: string) => [{ address: hostname === "intranet.example.test" ? "10.20.30.40" : "93.184.215.14", family: 4 }]);
		syncBuiltinESMExports();
		try {
			const caseId = await fixture.createCase((_body, step) => step === 0 ? { tools: [
				{ name: "fetch_content", args: { url: "https://[2606:4700::1111]/policy" } },
				{ name: "fetch_content", args: { url: "http://intranet.example.test/private" } },
				{ name: "fetch_content", args: { url: "https://93.184.215.14/redirect" } },
			] } : { text: "公开网页边界已检查。" });
			await runAndSettle(fixture, caseId, () => fixture.json(caseId, "chat", { message: "检查公开网页和内网边界" }));
			const replies = toolReplies(fixture, caseId);
			assert.match(replies, /PUBLIC_IPV6_PAGE/);
			assert.doesNotMatch(replies, /PRIVATE_NETWORK_SECRET/);
			assert.equal(privateRequests, 0, "Private hosts were contacted despite the public-web policy");
		} finally {
			transportMock.mock.restore();
			fetchMock.mock.restore();
			dnsMock.mock.restore();
			syncBuiltinESMExports();
		}
	});

	it("searches, reads public content, isolates result IDs and restores them after restart", async () => {
		// Only internet HTTP/DNS transport is replaced; plugin parsing, Pi and persistence stay real.
		const originalFetch = globalThis.fetch;
		let publicRequests = 0;
		const fetchMock = mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = new URL(input instanceof Request ? input.url : String(input));
			if (url.hostname === "127.0.0.1") return originalFetch(input, init);
			publicRequests++;
			if (url.hostname === "html.duckduckgo.com") {
				assert.equal(url.searchParams.get("q"), "credit risk policy");
				return new Response('<html><body><div class="result"><a class="result__a" href="https://93.184.215.14/policy">Public credit policy</a><a class="result__snippet">Published credit risk guidance</a></div></body></html>', { headers: { "content-type": "text/html" } });
			}
			assert.equal(url.href, "https://93.184.215.14/policy");
			return new Response("<html><body>PUBLIC CREDIT POLICY CONTENT</body></html>", { headers: { "content-type": "text/html" } });
		});
		const transportMock = mock.method(publicHttpTransport, "fetch", globalThis.fetch);
		const dnsMock = mock.method(dns.promises, "lookup", async () => [{ address: "93.184.215.14", family: 4 }]);
		syncBuiltinESMExports();
		try {
			let fetchedId = "";
			const caseId = await fixture.createCase((body, step) => {
				if (step === 0) return { tools: [{ name: "web_search", args: { query: "credit risk policy", provider: "duckduckgo" } }] };
				if (step === 1) {
					const id = lastToolText(body).match(/responseId\s*:?\s*"([^"]+)"/)?.[1] || "";
					return { tools: [{ name: "get_search_content", args: { responseId: id, queryIndex: 0, offset: 0, limit: 2000 } }] };
				}
				if (step === 2) return { tools: [{ name: "fetch_content", args: { url: "https://93.184.215.14/policy" } }] };
				if (step === 3) {
					fetchedId = lastToolText(body).match(/responseId\s*:?\s*"([^"]+)"/)?.[1] || "";
					return { tools: [{ name: "get_search_content", args: { responseId: fetchedId, urlIndex: 0, offset: 0, limit: 2000 } }] };
				}
				return { text: "公开资料已读。" };
			});
			await runAndSettle(fixture, caseId, () => fixture.json(caseId, "chat", { message: "查找并读取公开的信用风险政策" }));
			assert.match(toolReplies(fixture, caseId), /Public credit policy/);
			assert.match(toolReplies(fixture, caseId), /PUBLIC CREDIT POLICY CONTENT/);
			assert.ok(fetchedId, "Fetched content did not provide a retrievable ID");
			assert.equal(publicRequests, 2, "Unexpected background fetch or helper request");
			const otherId = await fixture.createCase((_body, step) => step === 0
				? { tools: [{ name: "get_search_content", args: { responseId: fetchedId, urlIndex: 0 } }] }
				: { text: "跨项目结果不可读。" });
			await runAndSettle(fixture, otherId, () => fixture.json(otherId, "chat", { message: "读取另一项目结果" }));
			assert.match(toolReplies(fixture, otherId), /RISK_GUARDRAIL_BLOCKED/);
			assert.doesNotMatch(toolReplies(fixture, otherId), /PUBLIC CREDIT POLICY CONTENT/);
			await fixture.restart();
			fixture.scripts.set(caseId, { step: 0, script: (_body, step) => step === 0
				? { tools: [{ name: "get_search_content", args: { responseId: fetchedId, urlIndex: 0, limit: 2000 } }] }
				: { text: "已恢复上次结果。" } });
			const before = fixture.requests.length;
			await runAndSettle(fixture, caseId, () => fixture.json(caseId, "chat", { message: "继续读取上次网页" }));
			const newReplies = fixture.requests.slice(before).flatMap((request) => request.body.messages.filter((message: any) => message.role === "tool")).map((message: any) => message.content).join("\n");
			assert.match(newReplies, /PUBLIC CREDIT POLICY CONTENT/);
			assert.equal(publicRequests, 2);
		} finally {
			transportMock.mock.restore();
			fetchMock.mock.restore();
			dnsMock.mock.restore();
			syncBuiltinESMExports();
		}
	});

	it("enforces the search query limit after expanding a serialized query array", async () => {
		const originalFetch = globalThis.fetch;
		const searches: string[] = [];
		// HTTP is mocked here; avoid the vendor's ten-second real-network spacing.
		const { resetDuckDuckGoRateLimit } = await loadPluginModule<{ resetDuckDuckGoRateLimit: (options?: { minIntervalMs: number }) => void }>("pi-web-access/duckduckgo.ts");
		resetDuckDuckGoRateLimit({ minIntervalMs: 0 });
		const fetchMock = mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = new URL(input instanceof Request ? input.url : String(input));
			if (url.hostname === "127.0.0.1") return originalFetch(input, init);
			assert.equal(url.hostname, "html.duckduckgo.com");
			searches.push(url.searchParams.get("q") || "");
			return new Response('<html><body><div class="result"><a class="result__a" href="https://example.com/policy">Published policy</a><a class="result__snippet">Public policy guidance</a></div></body></html>', { headers: { "content-type": "text/html" } });
		});
		try {
			const caseId = await fixture.createCase((_body, step) => {
				if (step === 0) return { tools: [{ name: "web_search", args: { query: JSON.stringify(["one", "two", "three", "four", "five"]), provider: "duckduckgo" } }] };
				if (step === 1) return { tools: [{ name: "web_search", args: { query: JSON.stringify([" credit policy ", "model monitoring"]), provider: "duckduckgo" } }] };
				return { text: "搜索数量已检查。" };
			});
			await runAndSettle(fixture, caseId, () => fixture.json(caseId, "chat", { message: "检查多项搜索的限制" }));
			assert.match(toolReplies(fixture, caseId), /RISK_GUARDRAIL_BLOCKED/);
			assert.deepEqual(searches, ["credit policy", "model monitoring"], "Over-limit queries must be blocked before contacting a search provider");
		} finally { fetchMock.mock.restore(); resetDuckDuckGoRateLimit(); }
	});

	it("pins validated public DNS answers when opening the HTTP connection", async () => {
		let localRequests = 0;
		const local = http.createServer((_req, res) => { localRequests++; res.end("DNS_REBINDING_SECRET"); });
		await new Promise<void>((resolve) => local.listen(0, "127.0.0.1", resolve));
		const address = local.address();
		assert.ok(address && typeof address === "object");
		const originalFetch = publicHttpTransport.fetch;
		const originalLookup = dns.lookup;
		const fetchMock = mock.method(publicHttpTransport, "fetch", (input: RequestInfo | URL, init?: RequestInit) => {
			const url = new URL(input instanceof Request ? input.url : String(input));
			return originalFetch(input, url.hostname !== "rebind.example.test" ? init : { ...init, signal: AbortSignal.any([...(init?.signal ? [init.signal] : []), AbortSignal.timeout(800)]) });
		});
		const preflight = mock.method(dns.promises, "lookup", async () => [{ address: "93.184.215.14", family: 4 }]);
		const connection = mock.method(dns, "lookup", (hostname: string, options: any, callback: any) => {
			if (hostname !== "rebind.example.test") return (originalLookup as any)(hostname, options, callback);
			const done = typeof options === "function" ? options : callback;
			if (options?.all) done(null, [{ address: "127.0.0.1", family: 4 }]);
			else done(null, "127.0.0.1", 4);
		});
		syncBuiltinESMExports();
		try {
			const caseId = await fixture.createCase((_body, step) => step === 0
				? { tools: [{ name: "fetch_content", args: { url: `http://rebind.example.test:${address.port}/private` } }] }
				: { text: "网络地址已检查。" });
			await runAndSettle(fixture, caseId, () => fixture.json(caseId, "chat", { message: "检查连接使用的地址" }));
			assert.equal(localRequests, 0, "The connection resolved the validated hostname to an unvalidated private address");
			assert.doesNotMatch(toolReplies(fixture, caseId), /DNS_REBINDING_SECRET/);
		} finally {
			fetchMock.mock.restore(); preflight.mock.restore(); connection.mock.restore(); syncBuiltinESMExports();
			local.closeAllConnections();
			await new Promise<void>((resolve) => local.close(() => resolve()));
		}
	});

	it("extracts readable HTML and public PDF text locally and retrieves the stored end of a long page", async () => {
		const originalFetch = globalThis.fetch;
		const policy = Array.from({ length: 300 }, (_, i) => `<p>Policy clause ${i}: credit risk evidence requires a recorded source and a consistent definition.</p>`).join("\n");
		const requests: string[] = [];
		const fetchMock = mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = new URL(input instanceof Request ? input.url : String(input));
			if (url.hostname === "127.0.0.1") return originalFetch(input, init);
			requests.push(url.href);
			if (url.pathname === "/policy") return new Response(`<html><head><title>Public guidance</title><script>${"HIDDEN_SCRIPT_SHOULD_NOT_REACH_AGENT ".repeat(1000)}</script><style>HIDDEN_STYLE_SHOULD_NOT_REACH_AGENT</style></head><body><main><h1>Credit policy</h1>${policy}<p>RETRIEVABLE END OF POLICY</p></main></body></html>`, { headers: { "content-type": "text/html" } });
			assert.equal(url.href, "https://93.184.215.14/report");
			return new Response(new Uint8Array(reportPdf("PUBLIC_PDF_POLICY_TEXT")), { headers: { "content-type": "application/pdf" } });
		});
		const transportMock = mock.method(publicHttpTransport, "fetch", globalThis.fetch);
		const dnsMock = mock.method(dns.promises, "lookup", async () => [{ address: "93.184.215.14", family: 4 }]);
		syncBuiltinESMExports();
		try {
			let htmlId = "", pdfId = "";
			const caseId = await fixture.createCase((body, step) => {
				if (step === 0) return { tools: [{ name: "fetch_content", args: { url: "https://93.184.215.14/policy" } }] };
				if (step === 1) {
					htmlId = lastToolText(body).match(/responseId\s*:?\s*"([^"]+)"/)?.[1] || "";
					return { tools: [{ name: "get_search_content", args: { responseId: htmlId, urlIndex: 0, findText: "RETRIEVABLE END OF POLICY" } }] };
				}
				if (step === 2) return { tools: [{ name: "fetch_content", args: { url: "https://93.184.215.14/report" } }] };
				if (step === 3) {
					pdfId = lastToolText(body).match(/responseId\s*:?\s*"([^"]+)"/)?.[1] || "";
					return { tools: [{ name: "get_search_content", args: { responseId: pdfId, urlIndex: 0 } }] };
				}
				return { text: "网页正文和 PDF 已读。" };
			});
			await runAndSettle(fixture, caseId, () => fixture.json(caseId, "chat", { message: "读取政策网页正文和公开 PDF" }));
			const replies = toolReplies(fixture, caseId);
			assert.match(replies, /PUBLIC_PDF_POLICY_TEXT/);
			assert.match(replies, /RETRIEVABLE END OF POLICY/);
			assert.match(replies, /Public guidance|Credit policy/);
			assert.doesNotMatch(replies, /HIDDEN_SCRIPT|HIDDEN_STYLE|<script>|<html>/);
			assert.ok(htmlId && pdfId, "Both sources must have retrievable result IDs");
			assert.deepEqual(requests, ["https://93.184.215.14/policy", "https://93.184.215.14/report"], "Unexpected hosted parser or background request");
		} finally {
			transportMock.mock.restore();
			fetchMock.mock.restore();
			dnsMock.mock.restore();
			syncBuiltinESMExports();
		}
	});
});
