import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ImageContent, TextContent } from "@earendil-works/pi-ai";

export const DEFAULT_MAX_REQUEST_BYTES = 700 * 1024;
export const MODEL_CHART_IMAGE_BUDGET = 192 * 1024;
export const MODEL_TOTAL_IMAGE_BUDGET = 320 * 1024;

const MIN_CONFIGURED_REQUEST_BYTES = 128 * 1024;
const TRUNCATE_TEXT_THRESHOLD_BYTES = 1200;
const TRUNCATE_HEAD_CHARS = 500;
const TRUNCATE_TAIL_CHARS = 300;
const TRUNCATION_MARKER = "\n...[truncated to stay within gateway request size limit]...\n";

export interface ContextBudgetOptions {
	maxRequestBytes?: number;
	maxTotalImageBytes?: number;
	maxToolImageBytes?: number;
}

interface ContentCarrier {
	role?: string;
	content?: unknown;
}

function isImagePart(part: unknown): part is ImageContent {
	return (
		typeof part === "object" &&
		part !== null &&
		(part as { type?: unknown }).type === "image" &&
		typeof (part as { data?: unknown }).data === "string"
	);
}

function isTextPart(part: unknown): part is TextContent {
	return (
		typeof part === "object" &&
		part !== null &&
		(part as { type?: unknown }).type === "text" &&
		typeof (part as { text?: unknown }).text === "string"
	);
}

function resolveEnvMaxRequestBytes(): number | undefined {
	const raw = process.env.RISKMIND_MAX_REQUEST_BYTES?.trim();
	if (!raw || !/^\d+$/.test(raw)) return undefined;
	const parsed = Number(raw);
	if (!Number.isSafeInteger(parsed) || parsed < MIN_CONFIGURED_REQUEST_BYTES) return undefined;
	return parsed;
}

function jsonByteLength(value: unknown): number {
	return Buffer.byteLength(JSON.stringify(value), "utf8");
}

function stripImagesFromMessage<T extends AgentMessage>(message: T): T {
	const carrier = message as ContentCarrier;
	if (!Array.isArray(carrier.content)) return message;
	let hasImage = false;
	for (const part of carrier.content) {
		if (isImagePart(part)) {
			hasImage = true;
			break;
		}
	}
	if (!hasImage) return message;
	return {
		...message,
		content: carrier.content.filter((part) => !isImagePart(part)),
	};
}

function filterMessageImages<T extends AgentMessage>(
	message: T,
	keepImage: (part: ImageContent) => boolean,
	placeholderText: string,
): T {
	const carrier = message as ContentCarrier;
	if (!Array.isArray(carrier.content)) return message;

	let droppedAny = false;
	const nextContent: unknown[] = [];
	for (const part of carrier.content) {
		if (!isImagePart(part)) {
			nextContent.push(part);
			continue;
		}
		if (keepImage(part)) {
			nextContent.push(part);
		} else {
			droppedAny = true;
		}
	}

	if (!droppedAny) return message;
	if (nextContent.length === 0) {
		nextContent.push({ type: "text", text: placeholderText });
	}
	return {
		...message,
		content: nextContent,
	};
}

function shrinkToolResultText<T extends AgentMessage>(message: T): { message: T; changed: boolean } {
	const carrier = message as ContentCarrier;
	if (carrier.role !== "toolResult" || !Array.isArray(carrier.content)) {
		return { message, changed: false };
	}

	let changed = false;
	const nextContent = carrier.content.map((part) => {
		if (!isTextPart(part)) return part;
		if (Buffer.byteLength(part.text, "utf8") <= TRUNCATE_TEXT_THRESHOLD_BYTES) return part;
		const shortened =
			part.text.slice(0, TRUNCATE_HEAD_CHARS) + TRUNCATION_MARKER + part.text.slice(-TRUNCATE_TAIL_CHARS);
		if (Buffer.byteLength(shortened, "utf8") >= Buffer.byteLength(part.text, "utf8")) return part;
		changed = true;
		return { ...part, text: shortened };
	});

	if (!changed) return { message, changed: false };
	return {
		message: {
			...message,
			content: nextContent,
		},
		changed: true,
	};
}

/**
 * Prunes historical image blocks (and, as a last resort, oversized historical toolResult text)
 * so serialized LLM requests stay below gateway payload limits without mutating persisted history.
 */
export function pruneContextForPayloadLimit<T extends AgentMessage>(
	messages: T[],
	options?: ContextBudgetOptions,
): T[] {
	const maxRequestBytes =
		options?.maxRequestBytes ?? resolveEnvMaxRequestBytes() ?? DEFAULT_MAX_REQUEST_BYTES;
	const maxTotalImageBytes = options?.maxTotalImageBytes ?? MODEL_TOTAL_IMAGE_BUDGET;
	const maxToolImageBytes = options?.maxToolImageBytes ?? MODEL_CHART_IMAGE_BUDGET;

	const stripped = messages.map(stripImagesFromMessage);
	const nonImageBytes = jsonByteLength(stripped);

	const availableForImages = Math.max(0, maxRequestBytes - nonImageBytes);
	let totalImageRemaining = Math.min(maxTotalImageBytes, availableForImages);
	let toolImageRemaining = Math.min(maxToolImageBytes, totalImageRemaining);

	const result = messages.slice();

	// Prioritize the latest user message containing images so user attachments are not starved by older charts.
	let lastUserIdx = -1;
	for (let i = result.length - 1; i >= 0; i--) {
		const carrier = result[i] as ContentCarrier;
		if (carrier.role === "user" && Array.isArray(carrier.content) && carrier.content.some(isImagePart)) {
			lastUserIdx = i;
			break;
		}
	}

	if (lastUserIdx >= 0) {
		result[lastUserIdx] = filterMessageImages(
			result[lastUserIdx],
			(part) => {
				if (part.data.length > totalImageRemaining) return false;
				totalImageRemaining -= part.data.length;
				toolImageRemaining = Math.min(toolImageRemaining, totalImageRemaining);
				return true;
			},
			"(earlier image omitted to stay within request size limit)",
		);
	}

	for (let i = result.length - 1; i >= 0; i--) {
		if (i === lastUserIdx) continue;
		const carrier = result[i] as ContentCarrier;
		if (!Array.isArray(carrier.content)) continue;

		if (carrier.role === "user") {
			result[i] = filterMessageImages(
				result[i],
				(part) => {
					if (part.data.length > totalImageRemaining) return false;
					totalImageRemaining -= part.data.length;
					toolImageRemaining = Math.min(toolImageRemaining, totalImageRemaining);
					return true;
				},
				"(earlier image omitted to stay within request size limit)",
			);
		} else if (carrier.role === "toolResult") {
			result[i] = filterMessageImages(
				result[i],
				(part) => {
					const limit = Math.min(totalImageRemaining, toolImageRemaining);
					if (part.data.length > limit) return false;
					totalImageRemaining -= part.data.length;
					toolImageRemaining -= part.data.length;
					return true;
				},
				"(chart image omitted to stay within request size limit; view file via chart path)",
			);
		}
	}

	// Hard backstop: if non-image text alone exceeds maxRequestBytes, shrink oldest toolResult text blocks.
	let totalBytes = jsonByteLength(result);
	if (totalBytes > maxRequestBytes) {
		for (const skipLast of [true, false]) {
			for (let i = 0; i < result.length && totalBytes > maxRequestBytes; i++) {
				if (skipLast && i === result.length - 1) continue;
				const shrunk = shrinkToolResultText(result[i]);
				if (shrunk.changed) {
					result[i] = shrunk.message;
					totalBytes = jsonByteLength(result);
				}
			}
			if (totalBytes <= maxRequestBytes) break;
		}
	}

	return result;
}
