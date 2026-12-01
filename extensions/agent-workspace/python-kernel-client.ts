import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import * as crypto from "node:crypto";
import * as path from "node:path";
import * as readline from "node:readline";

export interface KernelChartEntry {
	id: string;
	filename: string;
	path: string;
	rel_path: string;
	title: string;
	created_at: string;
	size: number;
}

export interface KernelExecResult {
	ok: boolean;
	stdout: string;
	stderr: string;
	result: string | null;
	error: string | null;
	charts: KernelChartEntry[];
	duration_ms: number;
	cell_index: number;
}

interface PendingReq {
	resolve: (value: any) => void;
	reject: (err: Error) => void;
	timer?: NodeJS.Timeout;
	onChart?: (chart: KernelChartEntry) => void;
}

class CaseKernelProcess {
	private proc: ChildProcessWithoutNullStreams | null = null;
	private readyPromise: Promise<void> | null = null;
	private pending = new Map<string, PendingReq>();
	private queue: Promise<unknown> = Promise.resolve();
	private readonly processClosures = new Set<Promise<void>>();
	private disposed = false;
	private readonly pythonExe: string;
	private readonly workerScript: string;
	private readonly caseRoot: string;
	private readonly resourceRoots: string[];

	constructor(pythonExe: string, workerScript: string, caseRoot: string, resourceRoots: string[]) {
		this.pythonExe = pythonExe;
		this.workerScript = workerScript;
		this.caseRoot = path.resolve(caseRoot);
		this.resourceRoots = [...resourceRoots];
	}

	private async ensureStarted(): Promise<void> {
		if (this.disposed) throw new Error("Python kernel has been disposed.");
		if (this.proc && !this.proc.killed && this.readyPromise) {
			return this.readyPromise;
		}
		this.readyPromise = new Promise<void>((resolve, reject) => {
			const child = spawn(this.pythonExe, ["-B", "-X", "utf8", this.workerScript, "--case-root", this.caseRoot, "--resource-roots", JSON.stringify(this.resourceRoots)], {
				cwd: this.caseRoot,
				env: {
					...process.env,
					PYTHONUTF8: "1",
					PYTHONIOENCODING: "utf-8",
					MPLBACKEND: "Agg",
				},
				stdio: ["pipe", "pipe", "pipe"],
			});
			this.proc = child;
			const closed = new Promise<void>(resolve => child.once("close", () => resolve()));
			this.processClosures.add(closed);
			void closed.then(() => this.processClosures.delete(closed));
			let readyResolved = false;
			let stderrTail = "";

			const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
			rl.on("line", (line) => {
				if (this.proc !== child) return;
				const trimmed = line.trim();
				if (!trimmed) return;
				let msg: any;
				try {
					msg = JSON.parse(trimmed);
				} catch {
					return;
				}
				if (msg.type === "ready" && !readyResolved) {
					readyResolved = true;
					resolve();
					return;
				}
				if (msg.id && this.pending.has(msg.id)) {
					const req = this.pending.get(msg.id)!;
					if (msg.type === "chart_saved") {
						req.onChart?.(msg.chart);
						return;
					}
					this.pending.delete(msg.id);
					if (req.timer) clearTimeout(req.timer);
					if (msg.data !== undefined) {
						req.resolve(msg.data);
					} else if (msg.ok === false) {
						req.reject(new Error(msg.error || "Kernel execution failed"));
					} else {
						req.resolve(msg);
					}
				}
			});

			child.stderr.on("data", (chunk) => {
				stderrTail = (stderrTail + chunk.toString("utf-8")).slice(-2000);
			});

			child.on("error", (err) => {
				if (!readyResolved) {
					readyResolved = true;
					reject(err);
				}
				if (this.proc !== child) return;
				this.failAllPending(err);
				this.proc = null;
				this.readyPromise = null;
			});

			child.on("exit", (code, sig) => {
				const err = new Error(
					`Python kernel exited (code=${code}, signal=${sig})${stderrTail ? `: ${stderrTail}` : ""}`,
				);
				if (!readyResolved) {
					readyResolved = true;
					reject(err);
				}
				if (this.proc !== child) return;
				this.failAllPending(err);
				this.proc = null;
				this.readyPromise = null;
			});
		});
		return this.readyPromise;
	}

	private failAllPending(err: Error): void {
		for (const [id, req] of this.pending.entries()) {
			if (req.timer) clearTimeout(req.timer);
			req.reject(err);
			this.pending.delete(id);
		}
	}

	private sendRequest<T>(payload: Record<string, unknown>, timeoutMs: number, signal?: AbortSignal, onChart?: PendingReq["onChart"]): Promise<T> {
		const task = this.queue.then(async () => {
			if (signal?.aborted) throw new Error("Operation aborted");
			const id = crypto.randomUUID();
			return new Promise<T>((resolve, reject) => {
				const cleanup = () => {
					clearTimeout(timer);
					signal?.removeEventListener("abort", onAbort);
				};
				const stop = (error: Error) => {
					if (!this.pending.delete(id)) return;
					cleanup();
					// Drain the old process before the queue can start a replacement.
					void this.kill().then(() => reject(error), reject);
				};
				const onAbort = () => stop(new Error("Python execution aborted; kernel restarted cleanly."));
				const timer = setTimeout(() => stop(new Error(`Python execution timed out after ${Math.round(timeoutMs / 1000)}s; kernel reset.`)), timeoutMs);
				this.pending.set(id, {
					resolve: (val) => {
						cleanup();
						resolve(val as T);
					},
					reject: (err) => {
						cleanup();
						reject(err);
					},
					timer,
					onChart,
				});
				signal?.addEventListener("abort", onAbort, { once: true });
				// The deadline and cancellation cover bootstrap as well as execution.
				void (async () => {
					try {
						await this.ensureStarted();
						if (!this.pending.has(id)) return;
						const child = this.proc;
						if (!child || child.killed) throw new Error("Python kernel is not running");
						child.stdin.write(`${JSON.stringify({ id, ...payload })}\n`, "utf-8");
					} catch (error) {
						const req = this.pending.get(id);
						this.pending.delete(id);
						req?.reject(error instanceof Error ? error : new Error(String(error)));
					}
				})();
			});
		});
		this.queue = task.catch(() => {});
		return task;
	}

	isRunning(): boolean {
		return Boolean(this.proc && !this.proc.killed);
	}

	async exec(code: string, label = "", timeoutMs = 120_000, signal?: AbortSignal, resourceRoots = this.resourceRoots, onChart?: PendingReq["onChart"]): Promise<KernelExecResult> {
		return this.sendRequest<KernelExecResult>({ op: "exec", code, label, resource_roots: [...resourceRoots], stream_charts: Boolean(onChart) }, timeoutMs, signal, onChart);
	}

	async state(): Promise<Record<string, unknown>> {
		return this.sendRequest<Record<string, unknown>>({ op: "state" }, 15_000);
	}

	async reset(): Promise<{ reset: boolean }> {
		return this.sendRequest<{ reset: boolean }>({ op: "reset" }, 15_000);
	}

	async invalidateCache(): Promise<{ invalidated: boolean }> {
		if (!this.isRunning()) return { invalidated: true };
		return this.sendRequest<{ invalidated: boolean }>({ op: "invalidate_cache" }, 10_000);
	}

	dispose(): Promise<void> {
		this.disposed = true;
		return this.kill();
	}

	kill(): Promise<void> {
		const child = this.proc;
		this.proc = null;
		this.readyPromise = null;
		this.failAllPending(new Error("Python kernel stopped."));
		if (child && !child.killed) {
			try {
				child.kill("SIGKILL");
			} catch {
				try {
					child.kill();
				} catch {
					// ignore
				}
			}
		}
		return Promise.all(this.processClosures).then(() => {});
	}
}

export class KernelManager {
	private readonly kernels = new Map<string, CaseKernelProcess>();
	private readonly pythonExe: string;
	private readonly workerScript: string;

	constructor(pythonExe: string, workerScript: string) {
		this.pythonExe = pythonExe;
		this.workerScript = workerScript;
	}

	get(caseRoot: string, resourceRoots: string[] = []): CaseKernelProcess {
		const key = path.resolve(caseRoot).toLowerCase();
		let kernel = this.kernels.get(key);
		if (!kernel) {
			kernel = new CaseKernelProcess(this.pythonExe, this.workerScript, caseRoot, resourceRoots);
			this.kernels.set(key, kernel);
		}
		return kernel;
	}

	async invalidateCaseCache(caseRoot: string): Promise<void> {
		const key = path.resolve(caseRoot).toLowerCase();
		const kernel = this.kernels.get(key);
		if (kernel && kernel.isRunning()) {
			try {
				await kernel.invalidateCache();
			} catch {
				// Ignore if kernel exited concurrently
			}
		}
	}

	async disposeCase(caseRoot: string): Promise<void> {
		const key = path.resolve(caseRoot).toLowerCase();
		const kernel = this.kernels.get(key);
		if (kernel) {
			this.kernels.delete(key);
			await kernel.dispose();
		}
	}

	async disposeAll(): Promise<void> {
		const stopped = [...this.kernels.values()].map(kernel => kernel.dispose());
		this.kernels.clear();
		await Promise.all(stopped);
	}
}
