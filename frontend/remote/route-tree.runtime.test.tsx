import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import type { RemoteBackendIdentity } from "@shared/remote-access/application";
import {
	defaultScheduler,
	notifyManager,
	QueryClient,
	QueryClientProvider,
} from "@tanstack/react-query";
import { parseHTML } from "linkedom";
import { act, type ComponentType, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import * as basePath from "./base-path";
import { businessTransport } from "./business-transport";
import {
	authenticateRemoteSession,
	clearRemoteRuntime,
	initializeRemoteRuntime,
	isRemoteSessionAuthenticated,
} from "./runtime";

// Follow the production remote substitutions before loading any API or socket consumer.
mock.module("@frontend/lib/base-path", () => basePath);
mock.module("@frontend/lib/business-transport", () => ({ businessTransport }));
const { getAuthSnapshot, setToken } = await import("@frontend/lib/api/client");
const { useRuntimeSettings } = await import("@frontend/hooks/useRuntimeSettings");
const { useModelOptions, modelCatalogKeys } = await import("@frontend/hooks/useModelCatalog");
const { narratorWSManager } = await import("@frontend/lib/narrator-ws-manager");
function Consumer() {
	const runtime = useRuntimeSettings();
	const options = useModelOptions({}, true);
	return (
		<output>
			{runtime.data?.agent.defaultModel}/{options.data?.revision}
		</output>
	);
}
const box = ({ children }: { children?: ReactNode }) => <div>{children}</div>;
function route(options: unknown) {
	return {
		options,
		addChildren() {
			return this;
		},
	};
}
mock.module("@tanstack/react-router", () => ({
	createRootRoute: route,
	createRoute: route,
	Link: box,
	Navigate: box,
	useParams: () => ({}),
	Outlet: () => (isRemoteSessionAuthenticated() ? <Consumer /> : null),
}));
mock.module("@mantine/core", () => ({
	Alert: box,
	Box: box,
	Button: box,
	Group: box,
	Loader: box,
	SimpleGrid: box,
	Stack: box,
	Text: box,
	TextInput: box,
	Title: box,
}));
mock.module("react-i18next", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
mock.module("@frontend/components/narrator/NarratorPanel", () => ({ NarratorPanel: box }));
mock.module("@frontend/components/project/ProjectSessionList", () => ({ ProjectSessionList: box }));
mock.module("@frontend/components/project/ProjectSummaryCard", () => ({ ProjectSummaryCard: box }));
mock.module("@frontend/hooks/useProjects", () => ({ useProject: mock(), useProjects: mock() }));
mock.module("./LoginPage", () => ({ RemoteLoginPage: box }));
const { remoteRouteTree } = await import("./route-tree");
const Shell = remoteRouteTree.options.component as ComponentType;

const identity: RemoteBackendIdentity = {
	nfVersion: "0.1.0",
	repository: "owner/test",
	sourceCommit: "a".repeat(40),
	bootstrapAbi: 1,
	apiEpoch: 1,
	wireVersion: 2,
	capabilities: ["projects", "narrators"],
};
let revision: number;
const requests: string[] = [];
const ended = () => window.dispatchEvent(new window.Event("narrafork:remote-session-ended"));
const close = mock(() => {
	ended();
});
const nativeRequest = mock(() => {
	throw new Error("Unexpected native transport");
});
const connections = new Set<Parameters<typeof narratorWSManager.onConnectionChange>[0]>();
let client: QueryClient;
let root: Root;
let host: HTMLElement;
const originals = new Map<string, PropertyDescriptor | undefined>();
beforeEach(() => {
	const { window } = parseHTML("<html><body></body></html>");
	const local = new Map<string, string>();
	for (const [key, value] of Object.entries({
		window,
		document: window.document,
		IS_REACT_ACT_ENVIRONMENT: true,
		fetch: nativeRequest,
		location: new URL("https://example.test/"),
		localStorage: {
			getItem: (key: string) => local.get(key) ?? null,
			setItem: (key: string, value: string) => local.set(key, value),
			removeItem: (key: string) => local.delete(key),
		},
	})) {
		originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
		Object.defineProperty(globalThis, key, { value, writable: true, configurable: true });
	}
	notifyManager.setScheduler(queueMicrotask);
	client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	host = document.body.appendChild(document.createElement("div"));
	root = createRoot(host);
	revision = 1;
	requests.length = 0;
	connections.clear();
	close.mockClear();
	nativeRequest.mockClear();
	spyOn(narratorWSManager, "connect").mockImplementation(() => {});
	spyOn(narratorWSManager, "disconnect").mockImplementation(() => {});
	spyOn(narratorWSManager, "onConnectionChange").mockImplementation((callback) => {
		connections.add(callback);
		return () => connections.delete(callback);
	});
	initializeRemoteRuntime({
		backendIdentity: identity,
		assetBase: `/remote/frontends/${"b".repeat(64)}/`,
		root: host,
		transport: {
			backendIdentity: identity,
			authenticate: async () => {},
			request: async (path) => {
				requests.push(path);
				if (path === "/api/settings/runtime")
					return Response.json({ revision, agent: { defaultModel: `model-${revision}` } });
				if (path.startsWith("/api/model-catalog/options"))
					return Response.json({
						revision: String(revision),
						items: [],
						hasMore: false,
						nextCursor: null,
					});
				throw new Error(`Unexpected remote path: ${path}`);
			},
			openSocket: () => {
				throw new Error("Unexpected socket");
			},
			upload: async () => {
				throw new Error("Unexpected upload");
			},
			close,
		},
	});
	setToken("fixture-a");
});
afterEach(async () => {
	await act(async () => root.unmount());
	client.clear();
	clearRemoteRuntime();
	mock.restore();
	notifyManager.setScheduler(defaultScheduler);
	for (const [key, descriptor] of originals) {
		if (descriptor) Object.defineProperty(globalThis, key, descriptor);
		else Reflect.deleteProperty(globalThis, key);
	}
	originals.clear();
});
async function render(authenticated = true) {
	if (authenticated) await authenticateRemoteSession("fixture-a");
	await act(async () =>
		root.render(
			<QueryClientProvider client={client}>
				<Shell />
			</QueryClientProvider>,
		),
	);
}

test("remote projection markers update active settings and options through the remote transport", async () => {
	await render();
	expect(host.querySelector("output")?.textContent).toBe("model-1/1");
	const runtimeKey = modelCatalogKeys.runtime(getAuthSnapshot().generation, "inactive");
	client.setQueryData(runtimeKey, {});
	revision = 2;
	await act(async () => narratorWSManager.dispatchLocalFrame({ type: "model_catalog_changed" }));
	expect(client.getQueryState(runtimeKey)?.isInvalidated).toBe(true);
	expect(host.querySelector("output")?.textContent).toBe("model-1/2");
	revision = 3;
	await act(async () =>
		narratorWSManager.dispatchLocalFrame({ type: "settings_runtime_changed", revision }),
	);
	expect(host.querySelector("output")?.textContent).toBe("model-3/3");
	expect(requests.filter((path) => path === "/api/settings/runtime")).toHaveLength(2);
	expect(nativeRequest).not.toHaveBeenCalled();
});

test("reconnect reconciles a restarted backend; a reentrant end event closes only once", async () => {
	await render();
	expect(connections.size).toBe(1);
	revision = 0;
	await act(async () => {
		for (const connection of connections) connection(true, true);
	});
	expect(host.querySelector("output")?.textContent).toBe("model-0/0");
	const reads = requests.length;
	await act(async () => {
		narratorWSManager.dispatchLocalFrame({ type: "settings_runtime_changed", revision: 5 });
		ended();
		ended();
	});
	expect(host.textContent).toContain("sessionEnded");
	expect(isRemoteSessionAuthenticated()).toBe(false);
	expect(narratorWSManager.disconnect).toHaveBeenCalledTimes(1);
	expect(close).toHaveBeenCalledTimes(1);
	expect(connections.size).toBe(0);
	expect(client.getQueryCache().getAll()).toHaveLength(0);
	await act(async () => narratorWSManager.dispatchLocalFrame({ type: "model_catalog_changed" }));
	expect(requests).toHaveLength(reads);
});

test("paired sessions stay idle and replacing a live session rebinds the socket and listener", async () => {
	await render(false);
	expect(connections.size).toBe(0);
	expect(narratorWSManager.connect).not.toHaveBeenCalled();
	expect(requests).toHaveLength(0);
	await render();
	expect(narratorWSManager.connect).toHaveBeenCalledTimes(1);
	const previous = getAuthSnapshot().generation;
	revision = 2;
	await act(async () => {
		setToken("fixture-b");
	});
	expect(narratorWSManager.disconnect).toHaveBeenCalledTimes(1);
	expect(narratorWSManager.connect).toHaveBeenCalledTimes(2);
	expect(connections.size).toBe(1);
	expect(client.getQueryData(modelCatalogKeys.options(previous, {}))).toBeUndefined();
	expect(host.querySelector("output")?.textContent).toBe("model-2/2");
	await act(async () => root.render(null));
	expect(connections.size).toBe(0);
	expect(narratorWSManager.disconnect).toHaveBeenCalledTimes(2);
});
