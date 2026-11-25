import { abortable, loadPluginModule } from "./shared.ts";

/** Use the pinned document reader's local PDF engine; parse only the selected pages. */
export async function extractPdfPages(buffer: Buffer, select: (total: number) => number[], signal?: AbortSignal): Promise<{ totalPages: number; pages: number[]; pageTexts: string[] }> {
	signal?.throwIfAborted();
	const { getDocumentProxy } = await loadPluginModule<typeof import("unpdf")>("unpdf");
	const opening = getDocumentProxy(new Uint8Array(buffer), { verbosity: 0 });
	let pdf: Awaited<typeof opening>;
	try { pdf = await abortable(opening, signal); }
	catch (error) {
		void opening.then(document => document.loadingTask.destroy(), () => {}).catch(() => {});
		throw error;
	}
	try {
		const totalPages = pdf.numPages;
		const pages = select(totalPages);
		if (pages.length > 100) throw new Error("每次最多 100 页，请分批指定 PDF 页码。");
		const pageTexts: string[] = [];
		for (const number of pages) {
			signal?.throwIfAborted();
			const page = await abortable(pdf.getPage(number), signal);
			const text = await abortable(page.getTextContent(), signal);
			pageTexts.push(text.items.map(item => "str" in item ? item.str : "").join(" ").replace(/\s+/g, " ").trim());
			page.cleanup();
		}
		return { totalPages, pages, pageTexts };
	} finally { await pdf.loadingTask.destroy(); }
}
