import * as fs from "node:fs";
import * as http from "node:http";
import * as path from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { VERSION as PI_VERSION } from "@earendil-works/pi-coding-agent";
import { AssetsService } from "./assets-service.ts";
import { CaseService, CaseServiceError, type FileInputSpec } from "./case-service.ts";
import { CHAT_ATTACHMENT_LIMITS, ChatAttachmentService } from "./chat-attachments.ts";
import { type AppConfig, loadAppConfig } from "./config.ts";
import { SessionHost } from "./session-host.ts";
import { DEFAULT_PREFERENCES, SettingsService } from "./settings-service.ts";
import { discoverCapabilities, resolveCapabilities } from "./capabilities.ts";
import { ProjectStorageError, projectPath } from "./project-storage.ts";
import { initializePiHttpTransport } from "./http-runtime.ts";
import { listExperienceCards, publishExperienceCard } from "../extensions/vknow/experience-cards.ts";

const MIME_TYPES: Record<string, string> = {
	".html": "text/html; charset=utf-8",
	".css": "text/css; charset=utf-8",
	".js": "application/javascript; charset=utf-8",
	".json": "application/json; charset=utf-8",
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".webp": "image/webp",
	".gif": "image/gif",
	".svg": "image/svg+xml",
	".csv": "text/csv; charset=utf-8",
	".zip": "application/zip",
	".ipynb": "application/x-ipynb+json; charset=utf-8",
	".md": "text/markdown; charset=utf-8",
};

function sendJson(res: http.ServerResponse, status: number, payload: unknown): void {
	const body = JSON.stringify(payload);
	res.writeHead(status, {
		"Content-Type": "application/json; charset=utf-8",
		"Content-Length": Buffer.byteLength(body),
	});
	res.end(body);
}

async function readJsonBody(req: http.IncomingMessage): Promise<any> {
	const chunks: Buffer[] = [];
	for await (const chunk of req) {
		chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
	}
	const raw = Buffer.concat(chunks).toString("utf-8").trim();
	return raw ? JSON.parse(raw) : {};
}

interface UploadedFile {
	field: string;
	path: string;
	originalName: string;
}

async function parseMultipartUpload(
	req: http.IncomingMessage,
	uploadDir: string,
	maxBodyBytes?: number,
): Promise<{
	fields: Record<string, string>;
	files: Record<string, UploadedFile>;
	filesByField: Record<string, UploadedFile[]>;
}> {
	const headers = new Headers();
	for (const [k, v] of Object.entries(req.headers)) {
		if (Array.isArray(v)) headers.set(k, v.join(", "));
		else if (v !== undefined) headers.set(k, v);
	}
	let body: Buffer | ReadableStream;
	if (maxBodyBytes) {
		if (Number(req.headers["content-length"]) > maxBodyBytes) {
			req.resume();
			throw new CaseServiceError(413, "本次附件总大小超过 200 MB");
		}
		body = await new Promise<Buffer>((resolve, reject) => {
			const chunks: Buffer[] = [];
			let total = 0;
			let rejected = false;
			req.on("data", (chunk: Buffer) => {
				total += chunk.length;
				if (rejected) return;
				if (total > maxBodyBytes) {
					rejected = true;
					chunks.length = 0;
					reject(new CaseServiceError(413, "本次附件总大小超过 200 MB"));
				} else chunks.push(chunk);
			});
			req.on("end", () => { if (!rejected) resolve(Buffer.concat(chunks)); });
			req.on("error", reject);
			req.on("aborted", () => reject(new CaseServiceError(400, "附件上传已中断")));
		});
	} else body = Readable.toWeb(req) as ReadableStream;
	let formData: FormData;
	try { formData = await new Response(body as BodyInit, { headers }).formData(); }
	catch { throw new CaseServiceError(400, "无法读取上传附件，请重新选择文件"); }
	const fields: Record<string, string> = {};
	const files: Record<string, UploadedFile> = {};
	const filesByField: Record<string, UploadedFile[]> = {};
	fs.mkdirSync(uploadDir, { recursive: true });

	let idx = 0;
	for (const [name, value] of formData.entries()) {
		if (typeof value === "string") {
			fields[name] = value;
		} else {
			idx += 1;
			const originalName = path.basename(value.name || "upload.dat");
			const safeName = `${Date.now()}_${idx}_${originalName.replace(/[^\w\u4e00-\u9fff.-]+/g, "_")}`;
			const dest = path.join(uploadDir, safeName);
			const buf = Buffer.from(await value.arrayBuffer());
			if (buf.length === 0 && !value.name) continue;
			fs.writeFileSync(dest, buf);
			const entry: UploadedFile = { field: name, path: dest, originalName };
			files[name] = entry;
			if (!filesByField[name]) filesByField[name] = [];
			filesByField[name].push(entry);
		}
	}
	return { fields, files, filesByField };
}

function serveFile(res: http.ServerResponse, filePath: string, downloadName?: string, mimeType?: string): void {
	if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
		sendJson(res, 404, { error: "File not found" });
		return;
	}
	const ext = path.extname(filePath).toLowerCase();
	const headers: Record<string, string | number> = {
		"Content-Type": mimeType || MIME_TYPES[ext] || "application/octet-stream",
		"Content-Length": fs.statSync(filePath).size,
	};
	if (downloadName) {
		headers["Content-Disposition"] = `attachment; filename*=UTF-8''${encodeURIComponent(downloadName)}`;
	}
	res.writeHead(200, headers);
	fs.createReadStream(filePath).pipe(res);
}

export function createRiskMindServer(config: AppConfig) {
	initializePiHttpTransport(config.agentDir);
	const settingsService = new SettingsService(config.workbenchRoot);
	const effectiveConfig = config;
	const caseService = new CaseService(effectiveConfig);
	const attachmentService = new ChatAttachmentService(caseService);
	const assetsService = new AssetsService(effectiveConfig, caseService);
	const sessionHost = new SessionHost(effectiveConfig, caseService, () => settingsService.getSettings().preferences, attachmentService);
	let modelAssetsLoading: Promise<import("../extensions/model-assets/index.ts").ModelAssetsReader> | null = null;
	const getModelAssets = () => modelAssetsLoading ||= import("../extensions/model-assets/index.ts")
		.then(({ createModelAssets }) => createModelAssets(effectiveConfig, caseService))
		.catch((error) => { modelAssetsLoading = null; throw error; });

	const server = http.createServer(async (req, res) => {
		try {
			const url = new URL(req.url || "/", `http://${req.headers.host || "127.0.0.1"}`);
			const pathname = url.pathname;
			const method = (req.method || "GET").toUpperCase();

			// ---- API routes ----
			if (pathname === "/api/v2/health" && method === "GET") {
				const models = await sessionHost.listAvailableModels();
				sendJson(res, 200, {
					ok: true,
					service: "riskmind-v2",
					piVersion: PI_VERSION,
					pythonExe: config.pythonExe,
					workbenchRoot: config.workbenchRoot,
					offline: process.env.PI_OFFLINE === "1",
					models,
					attachmentLimits: CHAT_ATTACHMENT_LIMITS,
					presets: config.presets,
				});
				return;
			}

			if (pathname === "/api/v2/models" && method === "GET") {
				sendJson(res, 200, { models: await sessionHost.listAvailableModels() });
				return;
			}

			if (pathname === "/api/v2/settings" && method === "GET") {
				sendJson(res, 200, {
					...settingsService.getSettings(),
					defaults: {
						preferences: DEFAULT_PREFERENCES,
					},
					env: {
						modelsConfigPath: path.join(config.agentDir, "models.json"),
						workbenchRoot: config.workbenchRoot,
						presetCount: config.presets.length,
						offline: process.env.PI_OFFLINE === "1",
					},
				});
				return;
			}

			if (pathname === "/api/v2/settings" && method === "PUT") {
				const body = await readJsonBody(req);
				const updated = settingsService.updateSettings({
					preferences: body?.preferences,
				});
				sendJson(res, 200, updated);
				return;
			}

			if (pathname === "/api/v2/settings/reset" && method === "POST") {
				const updated = settingsService.updateSettings({ preferences: DEFAULT_PREFERENCES });
				sendJson(res, 200, updated);
				return;
			}

            if (pathname === "/api/v2/capabilities" && method === "GET") {
                sendJson(res, 200, { items: discoverCapabilities(config.capabilityDir).map(({id,name,description}) => ({id,name,description})) }); return;
            }
            if (pathname.startsWith("/api/v2/model-assets/")) {
                if (method !== "GET") { res.setHeader("Allow", "GET"); sendJson(res, 405, { error: "模型资产接口仅支持读取" }); return; }
                sendJson(res, 200, await (await getModelAssets()).read(url)); return;
            }
            if (pathname === "/api/v2/assets/projects" && method === "GET") { sendJson(res, 200, await assetsService.getProjects()); return; }
            if (pathname === "/api/v2/assets/summary" && method === "GET") { sendJson(res, 200, await assetsService.getSummary()); return; }
            if (pathname === "/api/v2/assets/results" && method === "GET") { sendJson(res, 200, await assetsService.getResults()); return; }
            if (pathname.startsWith("/api/v2/assets/")) { sendJson(res, 410, { error: "LEGACY_ROUTE_DISABLED: 旧领域资产入口已停用，当前工作台读取项目文件与能力清单" }); return; }

			if (pathname === "/api/v2/cases" && method === "GET") {
				sendJson(res, 200, { cases: caseService.listCases(), presets: config.presets });
				return;
			}

			if (pathname === "/api/v2/cases" && method === "POST") {
				const ct = String(req.headers["content-type"] || "");
				let caseId: string | undefined;
				let goal = "";
				let datasetPath: string | undefined;
				let datasetOriginalName: string | undefined;
				let dictionaryPath: string | undefined;
				let dictionaryOriginalName: string | undefined;
				let rawFiles: FileInputSpec[] = [];
				let label: string | undefined;
				let capabilityIds: string[] = [];

				if (ct.includes("multipart/form-data")) {
					const { fields, files, filesByField } = await parseMultipartUpload(req, config.uploadsRoot);
					caseId = fields.caseId || undefined;
					goal = fields.goal || "";
					if (files.dataset) {
						datasetPath = files.dataset.path;
						datasetOriginalName = files.dataset.originalName;
					}
					if (files.dictionary) {
						dictionaryPath = files.dictionary.path;
						dictionaryOriginalName = files.dictionary.originalName;
					}
					const rawList = [
						...(filesByField.rawFiles || []),
						...(filesByField.raw_files || []),
						...(filesByField.files || []),
					];
					rawFiles = rawList.map((f) => ({ path: f.path, originalName: f.originalName }));
					label = fields.label || undefined;
					capabilityIds = fields.capabilityIds ? JSON.parse(fields.capabilityIds) : [];
				} else {
					const body = await readJsonBody(req);
					caseId = body.caseId;
					goal = body.goal || "";
					label = body.label;
					capabilityIds = body.capabilityIds ?? [];
					if (body.presetId) {
						const preset = config.presets.find((p) => p.id === body.presetId);
						if (!preset) {
							sendJson(res, 404, { error: `预设数据集不存在: ${body.presetId}` });
							return;
						}
						datasetPath = preset.datasetPath;
						datasetOriginalName = path.basename(preset.datasetPath);
						dictionaryPath = preset.dictionaryPath;
						dictionaryOriginalName = preset.dictionaryPath ? path.basename(preset.dictionaryPath) : undefined;
						goal = goal || preset.defaultGoal;
					} else {
						datasetPath = body.datasetPath || undefined;
						dictionaryPath = body.dictionaryPath || undefined;
					}
				}

				const created = await caseService.createCase({
					caseId,
					goal,
					datasetPath,
					datasetOriginalName,
					dictionaryPath,
					dictionaryOriginalName,
					rawFiles,
					label,
					capabilityIds,
				});
				sendJson(res, 201, {
					caseId: created.caseId,
					detail: caseService.getCaseDetail(created.caseId),
				});
				return;
			}

			// Case-scoped routes: /api/v2/cases/:id/...
			const caseMatch = pathname.match(/^\/api\/v2\/cases\/([^/]+)(?:\/(.*))?$/);
			if (caseMatch) {
				const caseId = decodeURIComponent(caseMatch[1]);
				const rest = caseMatch[2] || "";

				if (rest === "" && method === "GET") {
					const detail = caseService.getCaseDetail(caseId);
					const conversation = await sessionHost.getConversationView(caseId, url.searchParams.get("sessionPath") ?? undefined);
					const experienceCards = listExperienceCards(caseService.caseRoot(caseId), config.vknow);
					sendJson(res, 200, { detail: { ...detail, experienceCards }, conversation });
					return;
				}
				const publishCardMatch = rest.match(/^experience-cards\/([^/]+)\/publish$/);
				if (publishCardMatch && method === "POST") {
					if (req.headers.origin !== url.origin) throw new CaseServiceError(403, "请在当前工作台审核并确认发布");
					const caseRoot = caseService.assertMutable(caseId);
					const approval = await readJsonBody(req);
					const receipt = await publishExperienceCard(caseRoot, publishCardMatch[1], approval, config.vknow);
					sendJson(res, 200, receipt);
					return;
				}

				if (rest === "events" && method === "GET") {
					await sessionHost.subscribeSse(caseId, res);
					return;
				}

				if (rest === "interactions" && method === "GET") {
					sendJson(res, 200, await sessionHost.getInteractionView(caseId));
					return;
				}
				const answerMatch = rest.match(/^interactions\/([^/]+)\/answer$/);
				if (answerMatch && method === "POST") {
					const body = await readJsonBody(req);
					sendJson(res, 200, await sessionHost.answerUser(caseId, decodeURIComponent(answerMatch[1]), body.sessionId, body.answers));
					return;
				}
				const controlMatch = rest.match(/^session\/(pause|resume|cancel)$/);
				if (controlMatch && method === "POST") {
					const body = await readJsonBody(req);
					sendJson(res, 200, await sessionHost.controlSession(caseId, controlMatch[1] as "pause" | "resume" | "cancel", body.sessionId));
					return;
				}

				if (rest === "attachments" && method === "POST") {
					if (!String(req.headers["content-type"] || "").includes("multipart/form-data")) throw new CaseServiceError(415, "请使用文件上传格式传入附件");
					fs.mkdirSync(config.uploadsRoot, { recursive: true });
					const temporary = fs.mkdtempSync(path.join(config.uploadsRoot, "chat-"));
					try {
						// Leave room for multipart headers without increasing the file budget.
						const { filesByField } = await parseMultipartUpload(req, temporary, CHAT_ATTACHMENT_LIMITS.maxTotalBytes + 64 * 1024);
						const attachments = await attachmentService.save(caseId, (filesByField.files || []).map((file) => ({ path: file.path, originalName: file.originalName })));
						sendJson(res, 201, { attachments });
					} finally {
						const relative = path.relative(path.resolve(config.uploadsRoot), path.resolve(temporary));
						if (relative && !relative.startsWith("..") && !path.isAbsolute(relative)) fs.rmSync(temporary, { recursive: true, force: true });
					}
					return;
				}

				const attachmentMatch = rest.match(/^attachments\/([^/]+)$/);
				if (attachmentMatch && method === "GET") {
					const attachment = attachmentService.get(caseId, decodeURIComponent(attachmentMatch[1]));
					serveFile(res, attachmentService.filePath(caseId, attachment), attachment.kind === "data" ? attachment.name : undefined, attachment.mimeType);
					return;
				}

				if (rest === "chat" && method === "POST") {
					const body = await readJsonBody(req);
					const message = String(body.message || "").trim();
					if (!message && !body.attachmentIds?.length) {
						sendJson(res, 400, { error: "消息不能为空" });
						return;
					}
					const r = await sessionHost.sendChat(caseId, message, {
						streamingBehavior: body.streamingBehavior,
						provider: body.provider,
						modelId: body.modelId,
						attachmentIds: body.attachmentIds,
					});
					sendJson(res, 200, r);
					return;
				}

				if (rest === "abort" && method === "POST") {
					await sessionHost.abort(caseId);
					sendJson(res, 200, { ok: true });
					return;
				}

                if ((rest === "confirm" || rest === "score") && method === "POST") {
                    sendJson(res, 410, { error: "LEGACY_ROUTE_DISABLED: 旧流程执行入口已停用，请使用通用 Agent 与已启用能力" }); return;
                }
                if (rest === "artifacts" && method === "GET") { sendJson(res, 200, { items: caseService.getCaseDetail(caseId).artifacts }); return; }
                if (rest === "files" && method === "GET") {
                    const relative = url.searchParams.get("path");
                    if (!relative) throw new CaseServiceError(400, "缺少文件路径");
                    const file = caseService.projectFile(caseId, relative);
                    serveFile(res, file, path.basename(file)); return;
                }

				if (rest === "fork" && method === "POST") {
					const body = await readJsonBody(req);
					if (!body.entryId) {
						sendJson(res, 400, { error: "缺少 entryId" });
						return;
					}
					const forked = await sessionHost.fork(caseId, String(body.entryId));
					sendJson(res, 200, {
						forked,
						conversation: await sessionHost.getConversationView(caseId),
					});
					return;
				}

				if (rest === "session/switch" && method === "POST") {
					const body = await readJsonBody(req);
					const switched = await sessionHost.switchSession(caseId, String(body.sessionPath || ""));
					sendJson(res, 200, {
						switched,
						conversation: await sessionHost.getConversationView(caseId),
					});
					return;
				}

				if (rest === "export/notebook" && method === "GET") {
					const nb = caseService.exportNotebook(caseId);
					res.writeHead(200, { "Content-Type": "application/x-ipynb+json; charset=utf-8", "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(path.basename(nb.path))}` });
					res.end(nb.buffer);
					return;
				}

				if (rest === "delivery/bundle" && method === "GET") {
					const detail = caseService.getCaseDetail(caseId);
					if (!detail.delivery.bundleFilename) {
						sendJson(res, 404, { error: "未找到历史压缩包" });
						return;
					}
					const zipPath = caseService.projectFile(caseId, `delivery/${detail.delivery.bundleFilename}`);
					serveFile(res, zipPath, detail.delivery.bundleFilename);
					return;
				}

				if (rest === "dataset" && method === "POST") {
					const ct = String(req.headers["content-type"] || "");
					let result;
					if (ct.includes("multipart/form-data")) {
						const { fields, files } = await parseMultipartUpload(req, config.uploadsRoot);
						if (!files.dataset && !fields.scratchPath) {
							sendJson(res, 400, { error: "请上传输入表格" });
							return;
						}
						result = await caseService.attachDataset(caseId, {
							datasetPath: files.dataset?.path,
							originalName: files.dataset?.originalName,
							scratchPath: fields.scratchPath || undefined,
							dictionaryPath: files.dictionary?.path,
							dictionaryOriginalName: files.dictionary?.originalName,
							label: fields.label || undefined,
						});
					} else {
						const body = await readJsonBody(req);
						if (body.presetId) {
							const preset = config.presets.find((p) => p.id === body.presetId);
							if (!preset) {
								sendJson(res, 404, { error: `预设数据集不存在: ${body.presetId}` });
								return;
							}
							result = await caseService.attachDataset(caseId, {
								datasetPath: preset.datasetPath,
								originalName: path.basename(preset.datasetPath),
								dictionaryPath: preset.dictionaryPath,
								dictionaryOriginalName: preset.dictionaryPath ? path.basename(preset.dictionaryPath) : undefined,
								label: body.label || undefined,
							});
						} else {
							result = await caseService.attachDataset(caseId, {
								datasetPath: body.datasetPath || undefined,
								originalName: body.originalName || undefined,
								scratchPath: body.scratchPath || undefined,
								dictionaryPath: body.dictionaryPath || undefined,
								label: body.label || undefined,
							});
						}
					}
					await sessionHost.notifyDataChanged(caseId, true);
					sendJson(res, 200, {
						ok: true,
						...result,
						detail: caseService.getCaseDetail(caseId),
					});
					return;
				}

				if (rest === "dictionary" && method === "POST") {
					const ct = String(req.headers["content-type"] || "");
					let result;
					if (ct.includes("multipart/form-data")) {
						const { fields, files } = await parseMultipartUpload(req, config.uploadsRoot);
						const dictFile = files.dictionary || files.file;
						if (!dictFile && !fields.scratchPath) {
							sendJson(res, 400, { error: "请上传数据字典文件" });
							return;
						}
						result = await caseService.attachDictionary(caseId, {
							dictionaryPath: dictFile?.path,
							originalName: dictFile?.originalName,
							scratchPath: fields.scratchPath || undefined,
						});
					} else {
						const body = await readJsonBody(req);
						result = await caseService.attachDictionary(caseId, {
							dictionaryPath: body.dictionaryPath || undefined,
							originalName: body.originalName || undefined,
							scratchPath: body.scratchPath || undefined,
						});
					}
					await sessionHost.notifyDataChanged(caseId, false);
					sendJson(res, 200, {
						ok: true,
						...result,
						detail: caseService.getCaseDetail(caseId),
					});
					return;
				}

				if (rest === "raw-files" && method === "POST") {
					const { filesByField } = await parseMultipartUpload(req, config.uploadsRoot);
					const list = [
						...(filesByField.files || []),
						...(filesByField.rawFiles || []),
						...(filesByField.file || []),
					];
					if (list.length === 0) {
						sendJson(res, 400, { error: "请至少选择一个原始数据文件" });
						return;
					}
					const uploaded = await caseService.uploadRawFiles(
						caseId,
						list.map((f) => ({ path: f.path, originalName: f.originalName })),
					);
					await sessionHost.notifyDataChanged(caseId, false);
					sendJson(res, 200, {
						ok: true,
						uploaded,
						detail: caseService.getCaseDetail(caseId),
					});
					return;
				}

				const rawFileMatch = rest.match(/^raw-files\/([^/]+)$/);
				if (rawFileMatch && method === "DELETE") {
					const filename = decodeURIComponent(rawFileMatch[1]);
					const deleted = caseService.deleteRawFile(caseId, filename);
					await sessionHost.notifyDataChanged(caseId, false);
					sendJson(res, 200, {
						ok: true,
						...deleted,
						detail: caseService.getCaseDetail(caseId),
					});
					return;
				}

				const chartMatch = rest.match(/^charts\/([^/]+)$/);
				if (chartMatch && method === "GET") {
					const filename = path.basename(decodeURIComponent(chartMatch[1]));
					const chartPath = caseService.projectFile(caseId, `scratch/charts/${filename}`);
					serveFile(res, chartPath);
					return;
				}

				const scoreFileMatch = rest.match(/^scoring\/([^/]+)$/);
				if (scoreFileMatch && method === "GET") {
					const filename = path.basename(decodeURIComponent(scoreFileMatch[1]));
					const csvPath = caseService.projectFile(caseId, `scoring/${filename}`);
					serveFile(res, csvPath, filename);
					return;
				}
			}

			// ---- Static frontend files ----
			const relStatic = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
			const staticPath = path.resolve(config.webDir, relStatic);
			const relCheck = path.relative(path.resolve(config.webDir), staticPath);
			if (!relCheck.startsWith("..") && !path.isAbsolute(relCheck) && fs.existsSync(staticPath) && fs.statSync(staticPath).isFile()) {
				serveFile(res, staticPath);
				return;
			}

			sendJson(res, 404, { error: `Not found: ${method} ${pathname}` });
		} catch (err) {
			const status = err instanceof ProjectStorageError ? err.status : err instanceof SyntaxError || (err instanceof Error && err.message.startsWith("CAPABILITY_")) ? 400 : 500;
			const msg = err instanceof Error ? err.message : String(err);
			sendJson(res, status, { error: msg });
		}
	});

	return {
		server,
		caseService,
		attachmentService,
		assetsService,
		sessionHost,
		async close() {
			if (modelAssetsLoading) (await modelAssetsLoading.catch(() => null))?.dispose();
			assetsService.dispose();
			await sessionHost.disposeAll();
			await new Promise<void>((resolve) => server.close(() => resolve()));
		},
	};
}

// Direct entry point (use realpathSync to handle Windows Desktop junctions / symlinks)
const isMain = (() => {
	if (!process.argv[1]) return false;
	try {
		return fs.realpathSync(process.argv[1]).toLowerCase() === fs.realpathSync(fileURLToPath(import.meta.url)).toLowerCase();
	} catch {
		return path.resolve(process.argv[1]).toLowerCase() === path.resolve(fileURLToPath(import.meta.url)).toLowerCase();
	}
})();
if (isMain) {
	const config = loadAppConfig();
	const app = createRiskMindServer(config);
	app.server.listen(config.port, config.host, () => {
		console.log(`RiskMind v2 (Pi ${PI_VERSION}) listening at http://${config.host}:${config.port}/`);
		console.log(`  Workbench : ${config.workbenchRoot}`);
		console.log(`  Python    : ${config.pythonExe}`);
		console.log(`  Capabilities: ${config.capabilityDir}`);
		console.log(`  Offline   : PI_OFFLINE=${process.env.PI_OFFLINE}, PI_TELEMETRY=${process.env.PI_TELEMETRY}`);
	});

	const shutdown = async () => {
		console.log("\nShutting down RiskMind v2...");
		await app.close();
		process.exit(0);
	};
	process.on("SIGINT", shutdown);
	process.on("SIGTERM", shutdown);
}
