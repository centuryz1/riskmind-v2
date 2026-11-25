import { spawn } from "node:child_process";
import * as path from "node:path";

export interface CliEnvelope {
	schema_version?: string;
	status: "SUCCEEDED" | "FAILED" | "WAITING_INPUT";
	command: string;
	case_id?: string | null;
	summary?: Record<string, unknown>;
	metrics?: Record<string, unknown>;
	artifacts?: Array<{
		role: string;
		path: string;
		absolute_path?: string;
		sha256?: string;
		size?: number;
	}>;
	warnings?: string[];
	errors?: Array<{ code: string; message: string; details?: unknown }>;
	next_actions?: string[];
	replayed?: boolean;
}

export interface RiskMindCliConfig {
	pythonExe: string;
	riskmindSrcDir: string;
	workbenchRoot: string;
	modelingConfigPath?: string;
}

export async function runRiskMindCli(
	config: RiskMindCliConfig,
	cliArgs: string[],
	options?: { timeoutMs?: number; signal?: AbortSignal },
): Promise<{ exitCode: number; envelope: CliEnvelope | null; rawStdout: string; rawStderr: string }> {
	const fullArgs = [
		"-X",
		"utf8",
		"-m",
		"riskmind_modeling.cli",
		"--workbench",
		path.resolve(config.workbenchRoot),
	];
	if (config.modelingConfigPath) {
		fullArgs.push("--config", path.resolve(config.modelingConfigPath));
	}
	fullArgs.push(...cliArgs);

	const sep = process.platform === "win32" ? ";" : ":";
	const existingPyPath = process.env.PYTHONPATH ? `${sep}${process.env.PYTHONPATH}` : "";

	return new Promise((resolve, reject) => {
		const child = spawn(config.pythonExe, fullArgs, {
			cwd: path.resolve(config.workbenchRoot),
			env: {
				...process.env,
				PYTHONUTF8: "1",
				PYTHONIOENCODING: "utf-8",
				PYTHONPATH: `${path.resolve(config.riskmindSrcDir)}${existingPyPath}`,
			},
			stdio: ["ignore", "pipe", "pipe"],
		});

		let stdout = "";
		let stderr = "";
		let timedOut = false;

		const timeoutMs = options?.timeoutMs ?? 300_000;
		const timer = setTimeout(() => {
			timedOut = true;
			try {
				child.kill("SIGKILL");
			} catch {
				child.kill();
			}
		}, timeoutMs);

		const onAbort = () => {
			try {
				child.kill("SIGKILL");
			} catch {
				child.kill();
			}
		};
		options?.signal?.addEventListener("abort", onAbort, { once: true });

		child.stdout.on("data", (chunk) => {
			stdout += chunk.toString("utf-8");
		});
		child.stderr.on("data", (chunk) => {
			stderr += chunk.toString("utf-8");
		});
		child.on("error", (err) => {
			clearTimeout(timer);
			options?.signal?.removeEventListener("abort", onAbort);
			reject(err);
		});
		child.on("close", (code) => {
			clearTimeout(timer);
			options?.signal?.removeEventListener("abort", onAbort);
			if (options?.signal?.aborted) {
				reject(new Error("riskmind_cli execution aborted"));
				return;
			}
			if (timedOut) {
				reject(new Error(`riskmind_cli timed out after ${Math.round(timeoutMs / 1000)}s`));
				return;
			}
			let envelope: CliEnvelope | null = null;
			const trimmed = stdout.trim();
			if (trimmed) {
				try {
					envelope = JSON.parse(trimmed) as CliEnvelope;
				} catch {
					// Fallback: parse last JSON object if warnings preceded stdout
					const firstBrace = trimmed.indexOf("{");
					if (firstBrace >= 0) {
						try {
							envelope = JSON.parse(trimmed.slice(firstBrace)) as CliEnvelope;
						} catch {
							envelope = null;
						}
					}
				}
			}
			resolve({
				exitCode: code ?? 1,
				envelope,
				rawStdout: stdout,
				rawStderr: stderr,
			});
		});
	});
}
