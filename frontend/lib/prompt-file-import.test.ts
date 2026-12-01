import { describe, expect, mock, test } from "bun:test";
import {
	appendPromptText,
	MAX_PROMPT_FILE_BYTES,
	type PromptFileErrorCode,
	PromptFileImportError,
	readPromptFile,
} from "./prompt-file-import";

async function expectError(file: File, code: PromptFileErrorCode) {
	try {
		await readPromptFile(file);
		throw new Error("Expected import to fail");
	} catch (error) {
		expect(error).toBeInstanceOf(PromptFileImportError);
		expect((error as PromptFileImportError).code).toBe(code);
	}
}

describe("prompt file import", () => {
	test("decodes UTF-8 and preserves Chinese, CRLF, spaces and a trailing newline", async () => {
		const text = "  中文提示词\r\n\t第二行\r\n";
		expect(await readPromptFile(new File([text], "prompt.MARKDOWN"))).toBe(text);
	});

	test("removes only one leading UTF-8 BOM", async () => {
		expect(await readPromptFile(new File(["\uFEFF\uFEFF  内容\n"], "prompt.md"))).toBe(
			"\uFEFF  内容\n",
		);
	});

	test("rejects empty and whitespace-only files", async () => {
		for (const text of ["", " \r\n\t", "\uFEFF\r\n"]) {
			await expectError(new File([text], "prompt.txt"), "empty");
		}
	});

	test("rejects unsupported extensions and oversized files before reading", async () => {
		for (const [name, size, code] of [
			["prompt.json", 10, "extension"],
			["prompt.md.exe", 10, "extension"],
			["prompt.txt", MAX_PROMPT_FILE_BYTES + 1, "size"],
		] as const) {
			const file = new File(["text"], name);
			const read = mock(async () => new ArrayBuffer(0));
			Object.defineProperties(file, { size: { value: size }, arrayBuffer: { value: read } });
			await expectError(file, code);
			expect(read).not.toHaveBeenCalled();
		}
	});

	test("accepts the exact 1 MiB budget without truncation", async () => {
		const text = "x".repeat(MAX_PROMPT_FILE_BYTES);
		expect(await readPromptFile(new File([text], "prompt.txt"))).toBe(text);
	});

	test("rejects NUL bytes and malformed UTF-8 instead of replacing invalid characters", async () => {
		await expectError(new File(["hello\0world"], "prompt.txt"), "binary");
		await expectError(new File([new Uint8Array([0xc3, 0x28])], "prompt.md"), "encoding");
	});

	test("reports file read errors", async () => {
		const file = new File(["text"], "prompt.txt");
		Object.defineProperty(file, "arrayBuffer", {
			value: async () => {
				throw new Error("unavailable");
			},
		});
		await expectError(file, "read");
	});

	test("appends with a blank line while preserving both texts and uncapped existing drafts", () => {
		const current = `  ${"x".repeat(MAX_PROMPT_FILE_BYTES + 1)}\r\n`;
		expect(appendPromptText(current, "\t中文\r\n")).toBe(`${current}\n\n\t中文\r\n`);
		expect(appendPromptText("", "  text\n")).toBe("  text\n");
	});
});
