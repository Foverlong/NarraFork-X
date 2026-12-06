import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { parseHTML } from "linkedom";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { ApiError } from "../../../lib/api/client";

const entry = {
	id: "secret",
	title: "Private title",
	collectionId: "c1",
	currentContent: "Private body",
};
let failure: number | undefined;
let calls = 0;
mock.module("@mantine/core", () => {
	const Block = ({ children }: { children?: ReactNode }) => <div>{children}</div>;
	return Object.fromEntries(
		["Anchor", "Breadcrumbs", "Container", "Paper", "Stack", "Text", "Title"].map((key) => [
			key,
			Block,
		]),
	);
});
mock.module("react-i18next", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
mock.module("../router-links", () => ({
	AnchorLink: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
}));
mock.module("../../../lib/narrator-ws-manager", () => ({ narratorWSManager: {} }));
mock.module("../../../lib/api", () => ({
	api: {
		getKnowledgeEntry: async () => {
			calls++;
			if (failure) throw new ApiError("Access denied", failure);
			return entry;
		},
		listKnowledgeCollections: async () => [],
	},
}));
const { EntryPageFrame } = await import("./EntryPageFrame");
let client: QueryClient;
let root: Root;
let container: HTMLElement;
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
		Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
	}
	failure = undefined;
	calls = 0;
	client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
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

test.each([
	401, 403, 404,
])("a cached entry is hidden and discarded after HTTP %i", async (status) => {
	await flush(() =>
		root.render(
			<QueryClientProvider client={client}>
				<EntryPageFrame entryId="secret">
					{(value) => <article>{value.currentContent}</article>}
				</EntryPageFrame>
			</QueryClientProvider>,
		),
	);
	await flush();
	expect(container.textContent).toContain("Private body");
	failure = status;
	await flush(() => {
		void client.invalidateQueries({ queryKey: ["knowledge", "entry", "secret"] });
	});
	await flush();
	expect(container.textContent).not.toContain("Private body");
	expect(container.textContent).not.toContain("Private title");
	expect(container.textContent).toContain("entryNotFound");
	expect(client.getQueryData(["knowledge", "entry", "secret"])).toBeUndefined();
	expect(calls).toBe(2);
});
