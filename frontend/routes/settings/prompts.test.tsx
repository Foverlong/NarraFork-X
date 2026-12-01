import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { parseHTML } from "linkedom";
import { act, type ReactNode, type RefObject, useEffect, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import locale from "../../locales/en/settings.json";

interface Settings {
	agent: {
		defaultSystemPrompt: string;
		modelSystemPrompts: { model: string; prompt: string; enabled?: boolean }[];
	};
}
const patches: Settings[] = [];
let settings: Settings;
let failSave = false;
let failLoad = false;
let saveGate: Promise<void> | null = null;

// Keep real React state, queries, imports and mutations; replace Mantine's layout/portal layer.
mock.module("@mantine/core", () => {
	type ControlProps = {
		children?: ReactNode;
		label?: string;
		"aria-label"?: string;
		role?: string;
		value?: string;
		disabled?: boolean;
		readOnly?: boolean;
		checked?: boolean;
		error?: string;
		onClick?: () => void;
		onChange?: (event: { currentTarget: HTMLInputElement }) => void;
	};
	const Block = ({ children, role }: ControlProps) => <div role={role}>{children}</div>;
	const Button = ({ children, disabled, onClick, "aria-label": label }: ControlProps) => (
		<button type="button" disabled={disabled} onClick={onClick} aria-label={label}>
			{children}
		</button>
	);
	return {
		...Object.fromEntries(
			["Alert", "Badge", "Card", "Group", "Stack", "Text", "Title", "Tooltip"].map((name) => [
				name,
				Block,
			]),
		),
		ActionIcon: Button,
		Button,
		Autocomplete: ({
			label,
			value,
			disabled,
			error,
			onChange,
		}: Omit<ControlProps, "onChange"> & { onChange: (value: string) => void }) => (
			<div>
				<input
					data-model=""
					aria-label={label}
					value={value}
					disabled={disabled}
					onInput={(event) => onChange(event.currentTarget.value)}
				/>
				{error && <span role="alert">{error}</span>}
			</div>
		),
		Textarea: ({
			label,
			value,
			disabled,
			readOnly,
			onChange,
			"aria-label": ariaLabel,
		}: Omit<ControlProps, "onChange"> & {
			onChange?: (event: { currentTarget: HTMLTextAreaElement }) => void;
		}) => (
			<textarea
				ref={(element) => {
					// linkedom does not reflect a textarea's initial defaultValue into value.
					if (element) element.value = value ?? "";
				}}
				aria-label={ariaLabel || label}
				value={value}
				disabled={disabled}
				readOnly={readOnly}
				onInput={onChange}
			/>
		),
		Switch: ({ label, checked, disabled, onChange }: ControlProps) => (
			<input
				type="checkbox"
				aria-label={label}
				checked={checked}
				disabled={disabled}
				onChange={onChange}
			/>
		),
		Modal: ({ opened, children }: { opened: boolean; children: ReactNode }) =>
			opened ? <div role="dialog">{children}</div> : null,
		FileButton: ({
			children,
			onChange,
			disabled,
			resetRef,
			inputProps,
		}: {
			children: (props: { onClick: () => void }) => ReactNode;
			onChange: (file: File | null) => void;
			disabled: boolean;
			resetRef: RefObject<(() => void) | null>;
			inputProps: { "aria-label": string };
		}) => {
			const input = useRef<HTMLInputElement>(null);
			useEffect(() => {
				resetRef.current = () => {
					if (input.current) input.current.value = "";
				};
			}, [resetRef]);
			return (
				<>
					<input
						ref={input}
						type="file"
						disabled={disabled}
						{...inputProps}
						onChange={(event) => onChange(event.currentTarget.files?.[0] ?? null)}
					/>
					{children({ onClick: () => input.current?.click() })}
				</>
			);
		},
	};
});
mock.module("@tanstack/react-router", () => ({
	createFileRoute: () => (options: unknown) => ({ options }),
}));
mock.module("react-i18next", () => ({
	useTranslation: () => ({
		t: (key: string, values?: Record<string, unknown>) =>
			String(locale[key as keyof typeof locale] ?? key).replace(/\{\{(\w+)\}\}/g, (_, name) =>
				String(values?.[name] ?? ""),
			),
	}),
}));
mock.module("../../hooks/useModels", () => ({ useAllModels: () => ({ allModels: [] }) }));
mock.module("../../lib/api", () => ({
	api: {
		getSettings: async () => {
			if (failLoad) throw new Error("load failed");
			return structuredClone(settings);
		},
		updateSettings: async (patch: Settings) => {
			patches.push(structuredClone(patch));
			if (saveGate) await saveGate;
			if (failSave) throw new Error("save failed");
			settings = structuredClone(patch);
			return settings;
		},
	},
}));
const { SettingsPromptsPage } = await import("./prompts");
let root: Root;
let container: HTMLElement;
let client: QueryClient;
const globals = new Map<string, PropertyDescriptor | undefined>();

beforeEach(() => {
	const { window } = parseHTML("<html><body></body></html>");
	for (const [key, value] of Object.entries({
		window,
		document: window.document,
		navigator: window.navigator,
		HTMLElement: window.HTMLElement,
		Element: window.Element,
		Node: window.Node,
		Event: window.Event,
		IS_REACT_ACT_ENVIRONMENT: true,
	})) {
		globals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
		Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
	}
	settings = {
		agent: {
			defaultSystemPrompt: "old default",
			modelSystemPrompts: [
				{ model: "model:first", prompt: "first text" },
				{ model: "model:second", prompt: "second text", enabled: false },
			],
		},
	};
	failSave = false;
	failLoad = false;
	saveGate = null;
	patches.length = 0;
	client = new QueryClient({
		defaultOptions: { queries: { retry: false, staleTime: Infinity }, mutations: { retry: false } },
	});
	container = document.createElement("div");
	document.body.appendChild(container);
	root = createRoot(container);
});
afterEach(async () => {
	await act(async () => root.unmount());
	client.clear();
	container.remove();
	for (const [key, descriptor] of globals) {
		if (descriptor) Object.defineProperty(globalThis, key, descriptor);
		else Reflect.deleteProperty(globalThis, key);
	}
	globals.clear();
});

async function flush(action?: () => void) {
	await act(async () => {
		action?.();
		await new Promise((resolve) => setTimeout(resolve, 10));
	});
}
async function renderPage(cache = true) {
	if (cache) client.setQueryData(["settings"], structuredClone(settings));
	await flush(() =>
		root.render(
			<QueryClientProvider client={client}>
				<SettingsPromptsPage />
			</QueryClientProvider>,
		),
	);
}
function button(text: string, index = 0) {
	const found = [...container.querySelectorAll("button")].filter(
		(element) => element.textContent === text || element.getAttribute("aria-label") === text,
	)[index];
	if (!found) throw new Error(`Missing button: ${text}`);
	return found;
}
async function click(text: string, index = 0) {
	await flush(() => button(text, index).dispatchEvent(new Event("click", { bubbles: true })));
}
function textareas() {
	return [...container.querySelectorAll("textarea")].filter(
		(element) => !element.closest('[role="dialog"]'),
	);
}
async function input(
	element: HTMLInputElement | HTMLTextAreaElement | null | undefined,
	value: string,
) {
	if (!element) throw new Error("Input missing");
	await flush(() => {
		element.value = value;
		element.dispatchEvent(new Event("input", { bubbles: true }));
	});
}
async function choose(file: File, target = 0) {
	const picker = container.querySelectorAll<HTMLInputElement>('input[type="file"]')[target];
	if (!picker) throw new Error("File picker missing");
	await flush(() => {
		Object.defineProperty(picker, "files", { value: [file], configurable: true });
		picker.value = file.name;
		picker.dispatchEvent(new Event("change", { bubbles: true }));
	});
	expect(picker.value).toBe("");
}
function delayedFile(name = "late.md") {
	let resolve!: (value: ArrayBuffer) => void;
	const pending = new Promise<ArrayBuffer>((done) => {
		resolve = done;
	});
	const file = new File([], name);
	Object.defineProperty(file, "arrayBuffer", { value: () => pending });
	return {
		file,
		resolve: (text: string) => resolve(new TextEncoder().encode(text).buffer as ArrayBuffer),
	};
}

describe("prompt settings file import and save", () => {
	test("previews filename, target and exact text; replace/append remain local until explicit save", async () => {
		await renderPage();
		const file = new File(["\uFEFF  中文\r\n正文\r\n"], "instructions.md");
		await choose(file);
		expect(container.querySelector('[role="dialog"]')?.textContent).toContain("instructions.md");
		expect(container.querySelector('[role="dialog"]')?.textContent).toContain(
			locale.promptsDefaultTitle,
		);
		expect(container.querySelector<HTMLTextAreaElement>('[role="dialog"] textarea')?.value).toBe(
			"  中文\r\n正文\r\n",
		);
		expect(textareas()[0]?.value).toBe("old default");
		expect(patches).toHaveLength(0);
		await click(locale.promptsImportReplace);
		expect(textareas()[0]?.value).toBe("  中文\r\n正文\r\n");
		await choose(file);
		await click(locale.promptsImportAppend);
		expect(patches).toHaveLength(0);
		await click(locale.promptsSave);
		expect(patches).toEqual([
			{
				agent: {
					...settings.agent,
					defaultSystemPrompt: "  中文\r\n正文\r\n\n\n  中文\r\n正文\r\n",
				},
			},
		]);
	});

	test("cancel and read failures preserve a dirty draft without saving", async () => {
		await renderPage();
		await input(textareas()[0], "unsaved writing");
		await choose(new File(["discard this"], "cancel.txt"));
		await click(locale.promptsImportCancel);
		const broken = new File(["text"], "broken.txt");
		Object.defineProperty(broken, "arrayBuffer", {
			value: async () => {
				throw new Error("unreadable");
			},
		});
		await choose(broken);
		expect(container.textContent).toContain(locale.promptsImportError_read);
		await click(locale.promptsImportCancel);
		expect(textareas()[0]?.value).toBe("unsaved writing");
		expect(patches).toHaveLength(0);
	});

	test("model import follows stable identity after a preceding row is removed and preserves enabled/order", async () => {
		await renderPage();
		await click(locale.promptsRemoveRow);
		await choose(new File(["new second"], "second.txt"), 1);
		expect(container.querySelector('[role="dialog"]')?.textContent).toContain("model:second");
		await click(locale.promptsImportAppend);
		await click(locale.promptsSave);
		expect(patches[0]).toEqual({
			agent: {
				defaultSystemPrompt: "old default",
				modelSystemPrompts: [
					{ model: "model:second", prompt: "second text\n\nnew second", enabled: false },
				],
			},
		});
	});

	test("save failure retains imported draft and a retry saves it", async () => {
		await renderPage();
		await choose(new File(["keep me"], "prompt.txt"));
		await click(locale.promptsImportReplace);
		failSave = true;
		await click(locale.promptsSave);
		expect(container.textContent).toContain(locale.promptsSaveError);
		expect(textareas()[0]?.value).toBe("keep me");
		expect(button(locale.promptsSave).disabled).toBe(false);
		failSave = false;
		await click(locale.promptsSave);
		expect(settings.agent.defaultSystemPrompt).toBe("keep me");
	});

	test("save pending disables all mutations and file selection", async () => {
		let finish!: () => void;
		saveGate = new Promise<void>((resolve) => {
			finish = resolve;
		});
		await renderPage();
		await input(textareas()[0], "snapshot");
		await click(locale.promptsSave);
		for (const field of container.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>(
			"input, textarea",
		))
			expect(field.disabled).toBe(true);
		expect(button(locale.promptsAddRow).disabled).toBe(true);
		expect(button(locale.promptsRemoveRow).disabled).toBe(true);
		await choose(new File(["late overwrite"], "late.txt"));
		expect(container.querySelector('[role="dialog"]')).toBeNull();
		await flush(finish);
		expect(textareas()[0]?.value).toBe("snapshot");
		expect(patches).toHaveLength(1);
	});

	test("cancelled reads cannot overwrite a later import or save", async () => {
		await renderPage();
		const late = delayedFile();
		await choose(late.file, 1);
		expect(button(locale.promptsSave).disabled).toBe(true);
		expect(button(locale.promptsRemoveRow).disabled).toBe(true);
		await click(locale.promptsImportCancel);
		await click(locale.promptsRemoveRow);
		await choose(new File(["right target"], "second.md"), 1);
		await flush(() => late.resolve("wrong target"));
		expect(container.querySelector<HTMLTextAreaElement>('[role="dialog"] textarea')?.value).toBe(
			"right target",
		);
		await click(locale.promptsImportReplace);
		await click(locale.promptsSave);
		expect(patches[0]?.agent.modelSystemPrompts).toEqual([
			{ model: "model:second", prompt: "right target", enabled: false },
		]);
	});

	test("unmount discards a pending read", async () => {
		await renderPage();
		const late = delayedFile();
		await choose(late.file);
		await flush(() => root.render(<div>another page</div>));
		await flush(() => late.resolve("stale text"));
		expect(container.textContent).toBe("another page");
		expect(patches).toHaveLength(0);
	});

	test("blank model blocks saving while normalized duplicates warn and retain order", async () => {
		await renderPage();
		await click(locale.promptsAddRow);
		await input(textareas().at(-1), "must not be dropped");
		await click(locale.promptsSave);
		expect(container.textContent).toContain(locale.promptsModelRequired);
		expect(patches).toHaveLength(0);
		const models = container.querySelectorAll<HTMLInputElement>("input[data-model]");
		await input(models[2], "  MODEL:FIRST  ");
		await click(locale.promptsSave);
		expect(container.textContent).toContain(locale.promptsModelDuplicate);
		expect(patches[0]?.agent.modelSystemPrompts).toEqual([
			{ model: "model:first", prompt: "first text" },
			{ model: "model:second", prompt: "second text", enabled: false },
			{ model: "MODEL:FIRST", prompt: "must not be dropped" },
		]);
	});

	test("existing enabled and disabled duplicates do not prevent saving the default", async () => {
		settings.agent.modelSystemPrompts = [
			{ model: "model:first", prompt: "disabled", enabled: false },
			{ model: "MODEL:FIRST", prompt: "first enabled" },
			{ model: "model:first", prompt: "later enabled" },
		];
		const originalRows = structuredClone(settings.agent.modelSystemPrompts);
		await renderPage();
		expect(container.textContent).toContain(locale.promptsModelDuplicate);
		await input(textareas()[0], "new default");
		await click(locale.promptsSave);
		expect(patches[0]).toEqual({
			agent: { defaultSystemPrompt: "new default", modelSystemPrompts: originalRows },
		});
	});

	test("enforces model-name and model-count limits without truncating text", async () => {
		settings.agent.modelSystemPrompts = Array.from({ length: 200 }, (_, i) => ({
			model: `model:${i}`,
			prompt: "",
		}));
		await renderPage();
		expect(button(locale.promptsAddRow).disabled).toBe(true);
		const model = container.querySelector<HTMLInputElement>("input[data-model]");
		await input(model, "m".repeat(201));
		await click(locale.promptsSave);
		expect(container.textContent).toContain(locale.promptsModelTooLong.replace("{{max}}", "200"));
		expect(patches).toHaveLength(0);
		await input(model, "m".repeat(200));
		await click(locale.promptsSave);
		expect(patches[0]?.agent.modelSystemPrompts).toHaveLength(200);
	});

	test("load failure offers retry without an empty form that could overwrite saved settings", async () => {
		failLoad = true;
		await renderPage(false);
		await flush();
		expect(container.textContent).toContain(locale.promptsLoadError);
		expect(textareas()).toHaveLength(0);
		failLoad = false;
		await click(locale.promptsRetry);
		expect(textareas()[0]?.value).toBe("old default");
		expect(patches).toHaveLength(0);
	});
});
