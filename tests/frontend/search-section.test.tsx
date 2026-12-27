import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import type { SearchRequest, SearchSectionName, SearchSectionsResponse } from "@frontend/lib/api";
import {
	defaultScheduler,
	notifyManager,
	QueryClient,
	QueryClientProvider,
} from "@tanstack/react-query";
import { parseHTML } from "linkedom";
import { act, type ComponentType, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";

let params: { q: string; tab: SearchSectionName; page: number };
let failed: boolean;
const requests: Array<{ tab: string; page?: number }> = [];
mock.module("@frontend/lib/api", () => ({
	api: {
		searchSections: async (
			request: SearchRequest,
			sections: readonly SearchSectionName[],
		): Promise<SearchSectionsResponse> => {
			if (sections.length !== 1) return { sections: {} };
			const tab = sections[0];
			requests.push({ tab, page: request.page });
			if (failed) throw new Error("SEARCH_QUERY_TIMEOUT");
			const page = { total: 30, totalIsLowerBound: false, nextCursor: null };
			return {
				sections:
					tab === "sessions"
						? {
								sessions: {
									...page,
									items: [
										{
											type: "session",
											id: "current",
											titleMatch: true,
											hitCount: 0,
											hits: [],
											score: 1,
										},
									],
								},
							}
						: {
								knowledge: {
									...page,
									items: [{ type: "knowledge", id: "current", snippet: "query" }],
								},
							},
			};
		},
	},
}));
const box = ({ children, role }: { children?: ReactNode; role?: string }) => (
	<div role={role}>{children}</div>
);
const card = ({ result }: { result: { id: string } }) => <output>{result.id}</output>;
mock.module("@mantine/core", () => ({
	Alert: box,
	Group: box,
	Loader: box,
	Mark: box,
	Text: box,
	Stack: box,
	Button: ({ children, onClick }: { children?: ReactNode; onClick: () => void }) => (
		<button type="button" onClick={onClick}>
			{children}
		</button>
	),
	Pagination: ({ value }: { value: number }) => <div data-page={value} />,
	Tabs: Object.assign(box, { List: box, Tab: box }),
}));
mock.module("@tanstack/react-router", () => ({
	createFileRoute: () => (options: unknown) => ({
		options,
		useSearch: () => params,
		useNavigate: () => mock(),
	}),
}));
mock.module("react-i18next", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
mock.module("@frontend/components/nav/MobileNavButton", () => ({ MobileNavButton: box }));
mock.module("@frontend/components/search/SearchFilterBar", () => ({ SearchFilterBar: box }));
mock.module("@frontend/components/search/SearchQueryBox", () => ({ SearchQueryBox: box }));
mock.module("@frontend/components/search/SessionResultCard", () => ({ SessionResultCard: card }));
mock.module("@frontend/components/search/EntityResultCard", () => ({ EntityResultCard: card }));
const { Route } = await import("@frontend/routes/search");
const Page = Route.options.component as ComponentType;
let root: Root;
let host: HTMLElement;
let client: QueryClient;
const originals = new Map<string, PropertyDescriptor | undefined>();
beforeEach(() => {
	const { window } = parseHTML("<html><body></body></html>");
	for (const [key, value] of Object.entries({
		window,
		document: window.document,
		IS_REACT_ACT_ENVIRONMENT: true,
	})) {
		originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
		Object.defineProperty(globalThis, key, { value, writable: true, configurable: true });
	}
	notifyManager.setScheduler(queueMicrotask);
	client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	host = document.body.appendChild(document.createElement("div"));
	root = createRoot(host);
	requests.length = 0;
	failed = true;
});
afterEach(async () => {
	await act(async () => root.unmount());
	client.clear();
	notifyManager.setScheduler(defaultScheduler);
	for (const [key, descriptor] of originals) {
		if (descriptor) Object.defineProperty(globalThis, key, descriptor);
		else Reflect.deleteProperty(globalThis, key);
	}
	originals.clear();
});
async function render() {
	await act(async () =>
		root.render(
			<QueryClientProvider client={client}>
				<Page />
			</QueryClientProvider>,
		),
	);
}
for (const [tab, page] of [
	["sessions", 1],
	["knowledge", 2],
] as const) {
	test(`${tab} page ${page}: failure replaces empty results and retry requests the same page`, async () => {
		params = { q: "query", tab, page };
		await render();
		expect(host.querySelector('[role="alert"]')?.textContent).toContain("operationFailed");
		expect(host.textContent).not.toContain("noResults");
		expect(host.querySelector("[data-page]")).toBeNull();
		const retry = host.querySelector("button");
		expect(retry?.textContent).toBe("retry");
		failed = false;
		await act(async () => retry?.click());
		expect(requests).toEqual([
			{ tab, page },
			{ tab, page },
		]);
		expect(host.querySelector('[role="alert"]')).toBeNull();
		expect(host.querySelector("output")?.textContent).toBe("current");
		expect(host.querySelector("[data-page]")?.getAttribute("data-page")).toBe(String(page));
	});
}
test("a failed background refresh does not present previous results as current", async () => {
	params = { q: "query", tab: "sessions", page: 1 };
	failed = false;
	await render();
	expect(host.querySelector("output")?.textContent).toBe("current");
	failed = true;
	await act(async () => client.invalidateQueries({ queryKey: ["search", "section"] }));
	expect(host.querySelector("output")).toBeNull();
	expect(host.querySelector('[role="alert"]')?.textContent).toContain("retry");
});
