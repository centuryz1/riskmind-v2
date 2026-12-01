import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { realPath, isWithin } from "../extensions/agent-workspace/guardrails.ts";
import type { KernelManager } from "../extensions/agent-workspace/python-kernel-client.ts";
import type { ExperienceEvidence } from "../extensions/vknow/experience-cards.ts";

export interface CapabilityExtensionSpec {
	entry: string;
	exportName: string;
	tools: string[];
}

export interface CapabilityExtensionContext {
	caseRoot: string;
	caseId: string;
	capabilityRoot: string;
	resourceRoots: string[];
	kernelManager: KernelManager;
	defaultActive: boolean;
	onExperience: (evidence: ExperienceEvidence) => void;
}

export interface CapabilityDefinition {
	id: string;
	name: string;
	description: string;
	root: string;
	skillPaths: string[];
	extensions: CapabilityExtensionSpec[];
}

function invalid(message: string): never { throw new Error(`CAPABILITY_INVALID: ${message}`); }

function resolveSafePackFile(root: string, relative: string, kindLabel: string): string {
	if (typeof relative !== "string" || !relative.trim() || path.isAbsolute(relative)) invalid(`${kindLabel}路径必须相对能力目录: ${relative}`);
	const lexical = path.resolve(root, relative);
	if (!isWithin(lexical, root)) invalid(`${kindLabel}路径越界: ${relative}`);
	const stat = fs.lstatSync(lexical, { throwIfNoEntry: false });
	if (stat?.isSymbolicLink()) invalid(`${kindLabel}不允许符号链接: ${relative}`);
	const full = realPath(lexical);
	if (!isWithin(full, root) || !fs.existsSync(full) || !fs.statSync(full).isFile()) invalid(`${kindLabel}路径无效或越界: ${relative}`);
	return full;
}

export function discoverCapabilities(directory: string): CapabilityDefinition[] {
	if (!fs.existsSync(directory)) return [];
	const base = realPath(directory), result: CapabilityDefinition[] = [], ids = new Set<string>(), skills = new Set<string>(), names = new Set<string>(), declaredTools = new Set<string>();
	for (const entry of fs.readdirSync(base, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
		if (entry.isSymbolicLink()) invalid(`能力目录不允许符号链接: ${entry.name}`);
		if (!entry.isDirectory()) continue;
		const root = realPath(path.join(base, entry.name));
		if (!isWithin(root, base)) invalid(`能力目录越界: ${entry.name}`);
		const manifestPath = path.join(root, "capability.json");
		if (!fs.existsSync(manifestPath)) continue;
		if (!isWithin(realPath(manifestPath), root)) invalid(`能力清单越界: ${entry.name}`);
		let manifest: any;
		try { manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8").replace(/^\uFEFF/, "")); }
		catch { invalid(`清单不是有效 JSON: ${entry.name}`); }
		if (!manifest || typeof manifest.id !== "string" || !/^[a-z][a-z0-9-]{0,63}$/.test(manifest.id) || ids.has(manifest.id)) invalid(`未知或重复能力 ID: ${manifest?.id}`);
		if (typeof manifest.name !== "string" || !manifest.name.trim() || typeof manifest.description !== "string") invalid(`能力名称与说明缺失: ${manifest.id}`);
		if (!Array.isArray(manifest.skills) || !manifest.skills.length) invalid(`Skill 列表为空: ${manifest.id}`);
		const skillPaths: string[] = [];
		for (const relative of manifest.skills) {
			const full = resolveSafePackFile(root, relative, "Skill");
			if (path.basename(full) !== "SKILL.md") invalid(`Skill 路径无效或越界: ${relative}`);
			if (skills.has(full)) invalid(`重复 Skill: ${relative}`);
			const content = fs.readFileSync(full, "utf8");
			const skillName = /^name:\s*["']?([^\r\n"']+)/m.exec(content)?.[1]?.trim();
			if (!skillName || names.has(skillName)) invalid(`Skill 名称缺失或重复: ${relative}`);
			names.add(skillName); skills.add(full); skillPaths.push(full);
		}
		const extensions: CapabilityExtensionSpec[] = [];
		if (manifest.extensions !== undefined) {
			if (!Array.isArray(manifest.extensions)) invalid(`extensions 必须为数组: ${manifest.id}`);
			for (const ext of manifest.extensions) {
				if (!ext || typeof ext !== "object") invalid(`扩展声明无效: ${manifest.id}`);
				const full = resolveSafePackFile(root, ext.entry, "扩展入口");
				if (![".ts", ".js"].includes(path.extname(full).toLowerCase())) invalid(`扩展入口必须为 .ts 或 .js 文件: ${ext.entry}`);
				const exportName = ext.exportName === undefined ? "createCapabilityExtension" : ext.exportName;
				if (typeof exportName !== "string" || !exportName.trim()) invalid(`扩展导出名无效: ${manifest.id}`);
				if (!Array.isArray(ext.tools) || !ext.tools.length) invalid(`扩展工具列表不能为空: ${manifest.id}`);
				const tools: string[] = [];
				for (const toolName of ext.tools) {
					if (typeof toolName !== "string" || !/^[a-z][a-z0-9_]{0,63}$/.test(toolName)) invalid(`扩展工具名无效: ${toolName}`);
					if (declaredTools.has(toolName)) invalid(`重复声明扩展工具: ${toolName}`);
					declaredTools.add(toolName);
					tools.push(toolName);
				}
				extensions.push({ entry: full, exportName: exportName.trim(), tools });
			}
		}
		ids.add(manifest.id);
		result.push({ id: manifest.id, name: manifest.name, description: manifest.description, root, skillPaths, extensions });
	}
	return result;
}

export async function loadCapabilityExtensions(
	catalog: CapabilityDefinition[],
	makeContext: (capability: CapabilityDefinition) => CapabilityExtensionContext,
): Promise<Array<{ name: string; factory: ExtensionFactory }>> {
	const loaded: Array<{ name: string; factory: ExtensionFactory }> = [];
	for (const capability of catalog) {
		for (let i = 0; i < capability.extensions.length; i++) {
			const spec = capability.extensions[i];
			const mod = await import(pathToFileURL(spec.entry).href);
			const creator = mod?.[spec.exportName];
			if (typeof creator !== "function") {
				invalid(`扩展入口缺少导出函数 ${spec.exportName}: ${capability.id}`);
			}
			const factory = creator(makeContext(capability));
			if (typeof factory !== "function") {
				invalid(`扩展导出 ${spec.exportName} 未返回 ExtensionFactory: ${capability.id}`);
			}
			loaded.push({
				name: capability.extensions.length === 1 ? capability.id : `${capability.id}-${i}`,
				factory,
			});
		}
	}
	return loaded;
}

export function resolveCapabilities(catalog: CapabilityDefinition[], ids: string[]) {
	if (!Array.isArray(ids) || ids.some(id => typeof id !== "string") || new Set(ids).size !== ids.length) invalid("能力选择含重复或无效 ID");
	const items = ids.map(id => catalog.find(item => item.id === id) ?? invalid(`能力不存在: ${id}`));
	return { items, skillPaths: items.flatMap(item => item.skillPaths), resourceRoots: items.map(item => item.root) };
}
