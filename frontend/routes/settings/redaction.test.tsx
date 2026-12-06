import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { DEFAULT_REDACTION_SETTINGS, type RedactionSettings } from "@shared/redaction";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { parseHTML } from "linkedom";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";

type Settings = { redaction: RedactionSettings };
let settings: Settings;
let failLoad = false;
let loadGate: Promise<void> | undefined;
let saveGate: Promise<void> | undefined;
const patches: Settings[] = [];
mock.module("@mantine/core", () => {
	type Props = {
		children?: ReactNode;
		label?: string;
		role?: string;
		value?: string;
		checked?: boolean;
		disabled?: boolean;
		loading?: boolean;
		onClick?: () => void;
		onChange?: (event: { currentTarget: HTMLInputElement }) => void;
	};
	const Block = ({ children, role }: Props) => <div role={role}>{children}</div>;
	const Button = ({ children, disabled, loading, onClick }: Props) => (
		<button type="button" disabled={disabled || loading} onClick={onClick}>
			{children}
		</button>
	);
	return {
		...Object.fromEntries(
			["Alert", "Badge", "Box", "Card", "Divider", "Group", "Loader", "Stack", "Text", "Title"].map(
				(name) => [name, Block],
			),
		),
		Button,
		ActionIcon: Button,
		Switch: ({ label, checked, onChange, disabled }: Props) => (
			<input
				type="checkbox"
				aria-label={label}
				checked={checked}
				onChange={onChange}
				disabled={disabled}
			/>
		),
		TextInput: ({ label, value, onChange, disabled }: Props) => (
			<input aria-label={label} value={value} onInput={onChange} disabled={disabled} />
		),
		Textarea: ({
			label,
			value,
			onChange,
			disabled,
		}: Omit<Props, "onChange"> & {
			onChange?: (event: { currentTarget: HTMLTextAreaElement }) => void;
		}) => (
			<textarea
				aria-label={label}
				value={value}
				disabled={disabled}
				onInput={onChange}
				ref={(element) => {
					if (element) element.value = value ?? "";
				}}
			/>
		),
		SegmentedControl: Block,
	};
});
mock.module("@mantine/notifications", () => ({ notifications: { show: () => {} } }));
mock.module("react-i18next", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
mock.module("@tanstack/react-router", () => ({
	createFileRoute: () => (options: unknown) => ({ options }),
}));
mock.module("../../lib/api", () => ({
	api: {
		getSettings: async () => {
			if (loadGate) await loadGate;
			if (failLoad) throw new Error("load failed");
			return structuredClone(settings);
		},
		updateSettings: async (patch: Settings) => {
			patches.push(structuredClone(patch));
			if (saveGate) await saveGate;
			settings = structuredClone(patch);
			return settings;
		},
	},
}));
const { Route } = await import("./redaction");
const Page = Route.options.component as () => ReactNode;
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
		IS_REACT_ACT_ENVIRONMENT: true,
	})) {
		globals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
		Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
	}
	settings = {
		redaction: {
			...structuredClone(DEFAULT_REDACTION_SETTINGS),
			enabled: true,
			words: ["original"],
			rules: [{ kind: "PRIVATE", prefix: "secret-" }],
		},
	};
	failLoad = false;
	loadGate = undefined;
	saveGate = undefined;
	patches.length = 0;
	client = new QueryClient({
		defaultOptions: { queries: { retry: false, staleTime: Infinity }, mutations: { retry: false } },
	});
	container = document.createElement("div");
	document.body.append(container);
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
		for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 0));
	});
}
async function render() {
	await flush(() =>
		root.render(
			<QueryClientProvider client={client}>
				<Page />
			</QueryClientProvider>,
		),
	);
	await flush();
}
function saveButton() {
	return [...container.querySelectorAll("button")].find(
		(button) => button.textContent === "redaction.save",
	);
}
function words() {
	const input = container.querySelector<HTMLTextAreaElement>(
		'textarea[aria-label="redaction.wordsLabel"]',
	);
	if (!input) throw new Error("missing words editor");
	return input;
}
async function editWords(value: string) {
	await flush(() => {
		words().value = value;
		words().dispatchEvent(new window.Event("input", { bubbles: true }));
	});
}

test("initial pending GET cannot save default redaction configuration", async () => {
	let release: () => void = () => {};
	loadGate = new Promise<void>((resolve) => {
		release = resolve;
	});
	await render();
	const button = saveButton();
	expect(!button || button.disabled).toBe(true);
	await flush(() => button?.click());
	expect(patches).toEqual([]);
	await flush(release);
	await flush();
	expect(words().value).toBe("original");
	expect(saveButton()?.disabled).toBe(false);
});

test("initial GET failure cannot save an empty configuration", async () => {
	failLoad = true;
	await render();
	const button = saveButton();
	expect(!button || button.disabled).toBe(true);
	await flush(() => button?.click());
	expect(patches).toEqual([]);
	expect(container.querySelector('[role="alert"]')).not.toBeNull();
});

test("background refresh preserves an unsaved draft", async () => {
	await render();
	await editWords("unsaved");
	await flush(() =>
		client.setQueryData(["settings"], {
			...settings,
			redaction: { ...settings.redaction, words: ["external"] },
		}),
	);
	expect(words().value).toBe("unsaved");
});

test("save response and refetch preserve edits made while saving and afterwards", async () => {
	await render();
	await editWords("submitted");
	let releaseSave: () => void = () => {};
	saveGate = new Promise<void>((resolve) => {
		releaseSave = resolve;
	});
	await flush(() => saveButton()?.click());
	expect(patches[0]?.redaction.words).toEqual(["submitted"]);
	await editWords("typed during save");
	let releaseLoad: () => void = () => {};
	loadGate = new Promise<void>((resolve) => {
		releaseLoad = resolve;
	});
	await flush(releaseSave);
	expect(words().value).toBe("typed during save");
	await editWords("typed during refetch");
	await flush(releaseLoad);
	await flush();
	expect(words().value).toBe("typed during refetch");
	loadGate = undefined;
	saveGate = undefined;
	await flush(() => saveButton()?.click());
	expect(patches[1]?.redaction.words).toEqual(["typed during refetch"]);
	expect(patches[1]?.redaction.enabled).toBe(true);
	expect(patches[1]?.redaction.rules).toEqual([{ kind: "PRIVATE", prefix: "secret-" }]);
});
