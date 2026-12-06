import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { parseHTML } from "linkedom";
import { act, type ReactNode, useSyncExternalStore } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { SearchFilterState } from "../components/search/SearchFilterBar";
import type { SearchRequest, SearchSectionName } from "../lib/api";

interface Params {
	q?: string;
	tab?: string;
	page?: number;
	project?: string;
	mine?: string;
	sort?: string;
	include?: string;
	range?: string;
}
let params: Params;
const listeners = new Set<() => void>();
const requests: SearchRequest[] = [];
const filterCases: Array<[string, Partial<SearchFilterState>]> = [
	["project", { projectId: "small" }],
	["mine", { mine: true }],
	["sort", { sort: "time" }],
	["include", { include: ["archived"] }],
	["range", { range: "7d" }],
];
mock.module("@tanstack/react-router", () => ({
	createFileRoute: () => (options: unknown) => ({
		options,
		useSearch: () =>
			useSyncExternalStore(
				(listener) => {
					listeners.add(listener);
					return () => listeners.delete(listener);
				},
				() => params,
			),
		useNavigate:
			() =>
			({ search }: { search: (previous: Params) => Params }) => {
				params = search(params);
				for (const listener of listeners) listener();
			},
	}),
}));
mock.module("@mantine/core", () => {
	const Block = ({ children }: { children?: ReactNode }) => <div>{children}</div>;
	return {
		Alert: Block,
		Button: Block,
		Group: Block,
		Loader: Block,
		Stack: Block,
		Text: Block,
		Mark: Block,
		Tabs: Object.assign(Block, { List: Block, Tab: Block }),
		Pagination: ({ value }: { value: number }) => <div data-page={value} />,
	};
});
mock.module("react-i18next", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
mock.module("../components/nav/MobileNavButton", () => ({ MobileNavButton: () => null }));
mock.module("../components/search/SearchQueryBox", () => ({ SearchQueryBox: () => null }));
mock.module("../components/search/SearchFilterBar", () => ({
	SearchFilterBar: ({ onChange }: { onChange: (patch: Partial<SearchFilterState>) => void }) => (
		<div>
			{filterCases.map(([name, patch]) => (
				<button type="button" key={name} onClick={() => onChange(patch)}>
					{name}
				</button>
			))}
		</div>
	),
}));
mock.module("../components/search/SessionResultCard", () => ({
	SessionResultCard: ({ result }: { result: { title: string } }) => (
		<article>{result.title}</article>
	),
}));
mock.module("../components/search/EntityResultCard", () => ({ EntityResultCard: () => null }));
mock.module("../lib/api", () => ({
	api: {
		searchSections: async (request: SearchRequest, sections: readonly SearchSectionName[]) => {
			requests.push(structuredClone(request));
			const filtered = !!(
				request.projectId ||
				request.mine ||
				request.from ||
				request.include?.length ||
				request.sort === "time"
			);
			const page = request.page ?? 1;
			return {
				sections: Object.fromEntries(
					sections.map((section) => [
						section,
						{
							items:
								filtered && page > 1
									? []
									: [
											{
												id: "result",
												type: "session",
												title: filtered ? "filtered result" : "page three result",
											},
										],
							total: filtered ? 5 : 60,
							totalIsLowerBound: false,
							nextCursor: filtered ? null : "next",
						},
					]),
				),
			};
		},
	},
}));
const { Route } = await import("./search");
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
	params = { q: "needle", tab: "sessions", page: 3 };
	requests.length = 0;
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

test.each(
	filterCases,
)("changing %s from page three requests and displays page one", async (name) => {
	await flush(() =>
		root.render(
			<QueryClientProvider client={client}>
				<Page />
			</QueryClientProvider>,
		),
	);
	await flush();
	expect(container.textContent).toContain("page three result");
	expect(requests.some((request) => request.page === 3)).toBe(true);
	requests.length = 0;
	const button = [...container.querySelectorAll("button")].find(
		(element) => element.textContent === name,
	);
	expect(button).toBeDefined();
	await flush(() => button?.click());
	await flush();
	expect(params.page).toBeUndefined();
	expect(params.tab).toBe("sessions");
	expect(params.q).toBe("needle");
	expect(requests.some((request) => request.page === 1)).toBe(true);
	expect(requests.some((request) => request.page === 3)).toBe(false);
	expect(container.textContent).toContain("filtered result");
	expect(container.querySelector('[data-page="3"]')).toBeNull();
});
