import type { ExtensionAPI, ExtensionFactory, ToolDefinition } from "@earendil-works/pi-coding-agent";

export type PluginTool = ToolDefinition<any>;

export async function loadPluginModule<T>(specifier: string): Promise<T> {
	return await import(specifier) as T;
}

export async function loadPluginFactory(specifier: string): Promise<ExtensionFactory> {
	const loaded = await loadPluginModule<{ default: unknown }>(specifier);
	if (typeof loaded.default !== "function") throw new Error(`插件入口无效：${specifier}`);
	return loaded.default as ExtensionFactory;
}

export function abortable<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
	if (!signal) return promise;
	if (signal.aborted) { void promise.catch(() => {}); return Promise.reject(signal.reason); }
	return new Promise((resolve, reject) => {
		const abort = () => reject(signal.reason);
		signal.addEventListener("abort", abort, { once: true });
		promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
	});
}

/** Keep the vendor's tool implementation and session lifecycle; the host owns exposure. */
export function pluginApi(pi: ExtensionAPI, register: (tool: PluginTool) => void): ExtensionAPI {
	return new Proxy(pi, {
		get(target, key) {
			if (key === "registerTool") return register;
			if (["registerCommand", "registerShortcut", "setActiveTools"].includes(String(key))) return () => {};
			const value = Reflect.get(target, key);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
}

export function blocked(reason: string) {
	return { content: [{ type: "text" as const, text: `RISK_GUARDRAIL_BLOCKED: ${reason}` }], details: { blocked: true } };
}
