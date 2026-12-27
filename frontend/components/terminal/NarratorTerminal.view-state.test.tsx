import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import {
	defaultScheduler,
	notifyManager,
	QueryClient,
	QueryClientProvider,
} from "@tanstack/react-query";
import { parseHTML } from "linkedom";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { useTerminalViewState } from "../../hooks/useTerminalViewState";

type View = NonNullable<ReturnType<typeof useTerminalViewState>["data"]>;
type Save = Partial<View> & { narratorId: string };
const initialView: View = { layout: "single", activeTabId: "t2", panelAssignments: null };
const terminals = ["t1", "t2", "t3"].map((id) => ({ id, name: id, status: "running" }));
const scope = { generation: 1, hasToken: true };
let list: { data?: typeof terminals; isError?: boolean; isFetching?: boolean };
const stored = new Map<string, View>();
const saves: Save[] = [];
const readView = mock(
	async ({ narratorId }: { narratorId: string }) => stored.get(narratorId) ?? initialView,
);
const saveView = mock(async (save: Save) => {
	saves.push(save);
	const { narratorId, ...patch } = save;
	stored.set(narratorId, { ...(stored.get(narratorId) ?? initialView), ...patch });
	return stored.get(narratorId);
});
mock.module("../../lib/api", () => ({
	api: { getTerminalViewState: readView, updateTerminalViewState: saveView },
}));
mock.module("../../lib/api/client", () => ({ getAuthSnapshot: () => scope }));
mock.module("../../hooks/useNarratorUiSummary", () => ({ useNarratorUiScope: () => scope }));
mock.module("../../hooks/usePlatform", () => ({
	useTerminalCapability: () => ({ supported: true }),
}));
mock.module("../../hooks/useTerminals", () => ({
	useCanOpenTerminals: () => true,
	useNarratorTerminals: () => list,
	useCreateNarratorTerminal: () => ({}),
	useDeleteNarratorTerminal: () => ({}),
	useRenameTerminal: () => ({}),
}));
const box = ({ children }: { children?: ReactNode }) => <div>{children}</div>;
mock.module("@mantine/core", () => ({
	ActionIcon: box,
	Box: box,
	Group: box,
	Text: box,
	Tooltip: box,
	Button: ({ children, onClick }: { children: ReactNode; onClick: () => void }) => (
		<button type="button" onClick={onClick}>
			{children}
		</button>
	),
}));
mock.module("react-i18next", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
mock.module("./SshTerminalMenu", () => ({ SshTerminalMenu: () => null }));
mock.module("./LayoutSelector", () => ({ LayoutSelector: () => null }));
mock.module("./TerminalTabBar", () => ({ TerminalTabBar: () => null }));
mock.module("./TerminalGrid", () => ({
	TerminalGrid: ({ activeTerminalId }: { activeTerminalId: string }) => (
		<output>{activeTerminalId}</output>
	),
}));
const { NarratorTerminal } = await import("./NarratorTerminal");
const { useTerminalViewState: useView } = await import("../../hooks/useTerminalViewState");
let view: ReturnType<typeof useView>;
function Harness({ narratorId }: { narratorId: string }) {
	view = useView({ narratorId });
	return null;
}
let qc: QueryClient;
let host: HTMLElement;
let root: Root;
const originals = new Map<string, PropertyDescriptor | undefined>();
beforeEach(() => {
	const { window } = parseHTML("<html><body></body></html>");
	Object.defineProperty(window.document, "visibilityState", {
		value: "visible",
		configurable: true,
	});
	for (const [key, value] of Object.entries({
		window,
		document: window.document,
		IS_REACT_ACT_ENVIRONMENT: true,
	})) {
		originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
		Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
	}
	notifyManager.setScheduler(queueMicrotask);
	qc = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
	host = document.body.appendChild(document.createElement("div"));
	root = createRoot(host);
	list = { data: terminals };
	saves.length = 0;
	stored.clear();
	readView.mockClear();
});
afterEach(async () => {
	await act(async () => root.unmount());
	qc.clear();
	notifyManager.setScheduler(defaultScheduler);
	for (const [key, descriptor] of originals) {
		if (descriptor) Object.defineProperty(globalThis, key, descriptor);
		else Reflect.deleteProperty(globalThis, key);
	}
	originals.clear();
});
async function render(child: ReactNode = <NarratorTerminal narratorId="a" />) {
	await act(async () =>
		root.render(<QueryClientProvider client={qc}>{child}</QueryClientProvider>),
	);
}

test("layout, reorder and selection survive one debounce and the authoritative reread", async () => {
	await render(<Harness narratorId="a" />);
	const panelAssignments = { tabOrder: ["t2", "t3", "t1"] };
	await act(async () => {
		view.update({ layout: "split-h" });
		view.update({ panelAssignments });
		view.update({ activeTabId: "t1" });
		view.update({ activeTabId: "t3" });
	});
	const patch = { layout: "split-h", panelAssignments, activeTabId: "t3" };
	expect(view.data).toEqual(patch);
	expect(saves).toHaveLength(0);
	await act(async () => {
		await Bun.sleep(550);
	});
	expect(saves).toEqual([{ narratorId: "a", ...patch }]);
	expect(readView).toHaveBeenCalledTimes(2);
	expect(view.data).toEqual(patch);
});

test("changing narrator and unmounting flush separate drafts to their original owners", async () => {
	await render(<Harness narratorId="a" />);
	const previousUpdate = view.update;
	await act(async () => previousUpdate({ activeTabId: "a-tab" }));
	await render(<Harness narratorId="b" />);
	expect(view.data).toEqual(initialView);
	await act(async () => {
		previousUpdate({ activeTabId: "stale" });
		view.update({ layout: "split-v" });
	});
	await render(null);
	expect(saves).toEqual([
		{ narratorId: "a", activeTabId: "a-tab" },
		{ narratorId: "b", layout: "split-v" },
	]);
});

test("a new login generation retires both the optimistic view and its pending save", async () => {
	await render(<Harness narratorId="a" />);
	await act(async () => view.update({ activeTabId: "old" }));
	scope.generation++;
	await render(<Harness narratorId="a" />);
	expect(view.data).toEqual(initialView);
	await render(null);
	expect(saves).toHaveLength(0);
});

test("the view arriving first is not cleared while the list loads", async () => {
	list = {};
	await render();
	expect(host.querySelector("output")).toBeNull();
	list = { data: terminals };
	await render();
	expect(host.querySelector("output")?.textContent).toBe("t2");
	await render(null);
	expect(saves).toHaveLength(0);
});

test("the list arriving first does not select or persist the wrong terminal", async () => {
	let resolve!: (value: View) => void;
	readView.mockImplementationOnce(
		() =>
			new Promise<View>((done) => {
				resolve = done;
			}),
	);
	await render();
	expect(host.querySelector("output")).toBeNull();
	await act(async () => resolve(initialView));
	expect(host.querySelector("output")?.textContent).toBe("t2");
	await render(null);
	expect(saves).toHaveLength(0);
});

test("a failed view read offers retry without writing a default selection", async () => {
	readView.mockRejectedValueOnce(new Error("unavailable"));
	await render();
	expect(host.textContent).toContain("operationFailed");
	await act(async () => host.querySelector("button")?.click());
	expect(host.querySelector("output")?.textContent).toBe("t2");
	await render(null);
	expect(saves).toHaveLength(0);
});

test("a failed or refreshing list cannot erase the saved selection", async () => {
	list = { isError: true };
	await render();
	expect(host.textContent).toContain("operationFailed");
	list = { data: [], isError: true };
	await render();
	list = { data: [terminals[0]], isFetching: true };
	await render();
	list = { data: terminals };
	await render();
	expect(host.querySelector("output")?.textContent).toBe("t2");
	await render(null);
	expect(saves).toHaveLength(0);
});

test("a successful list repairs a removed tab in saved order and clears the last tab", async () => {
	stored.set("a", { ...initialView, panelAssignments: { tabOrder: ["t3", "t1"] } });
	list = { data: [terminals[0], terminals[2]] };
	await render();
	expect(host.querySelector("output")?.textContent).toBe("t3");
	await render(null);
	expect(saves).toEqual([{ narratorId: "a", activeTabId: "t3" }]);
	list = { data: [] };
	await render();
	expect(host.textContent).toContain("noTerminals");
	await render(null);
	expect(saves.at(-1)).toEqual({ narratorId: "a", activeTabId: null });
});
