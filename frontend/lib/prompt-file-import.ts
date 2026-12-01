/** This budget applies to file imports only; prompt editing remains uncapped. */
export const MAX_PROMPT_FILE_BYTES = 1024 * 1024;
export const PROMPT_FILE_ACCEPT = ".txt,.md,.markdown";

export type PromptFileErrorCode = "extension" | "size" | "empty" | "binary" | "encoding" | "read";

export class PromptFileImportError extends Error {
	constructor(readonly code: PromptFileErrorCode) {
		super(code);
		this.name = "PromptFileImportError";
	}
}

/** Read only the explicitly selected browser File, without uploading it. */
export async function readPromptFile(file: File): Promise<string> {
	if (!/\.(txt|md|markdown)$/i.test(file.name)) throw new PromptFileImportError("extension");
	if (file.size > MAX_PROMPT_FILE_BYTES) throw new PromptFileImportError("size");
	let bytes: ArrayBuffer;
	try {
		bytes = await file.arrayBuffer();
	} catch {
		throw new PromptFileImportError("read");
	}
	if (bytes.byteLength > MAX_PROMPT_FILE_BYTES) throw new PromptFileImportError("size");
	if (new Uint8Array(bytes).includes(0)) throw new PromptFileImportError("binary");
	let text: string;
	try {
		// Preserve all whitespace, including a second BOM; remove only the leading UTF-8 BOM.
		text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
	} catch {
		throw new PromptFileImportError("encoding");
	}
	if (text.startsWith("\uFEFF")) text = text.slice(1);
	if (!text.trim()) throw new PromptFileImportError("empty");
	return text;
}

export function appendPromptText(current: string, incoming: string): string {
	return current ? `${current}\n\n${incoming}` : incoming;
}
