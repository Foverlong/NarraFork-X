import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

interface Settings {
	providerReadiness: [];
	branding?: { name: string };
	agent: {
		defaultModel: string;
		summaryModel: string;
		translationModel: string;
		promptOptimizeModel: string;
		maxTurns: number;
		subagentModels: Record<"explore" | "plan" | "search" | "review", string>;
		subagentAllowedModels: { general: string[] };
		subagentModelReasoningEfforts: Partial<
			Record<"explore" | "general" | "plan" | "review" | "search", Record<string, string>>
		>;
	};
}
let settings: Settings;
let completeSave: (value: Settings) => void = () => {};
const patches: Record<string, unknown>[] = [];
mock.module("@mantine/notifications", () => ({ notifications: { show: () => {} } }));
mock.module("react-i18next", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
mock.module("../lib/api", () => ({
	api: {
		getSettings: async () => structuredClone(settings),
		updateSettings: (patch: Record<string, unknown>) => {
			patches.push(structuredClone(patch));
			return new Promise<Settings>((resolve) => {
				completeSave = resolve;
			});
		},
	},
}));
const { useInstanceSettings } = await import("./useInstanceSettings");
let state: ReturnType<typeof useInstanceSettings>;
function Harness() {
	state = useInstanceSettings();
	return null;
}
let root: Root;
let container: HTMLElement;
let client: QueryClient;
const globals = new Map<string, PropertyDescriptor | undefined>();
function makeSettings(prefix: string): Settings {
	return {
		providerReadiness: [],
		agent: {
			defaultModel: `${prefix}:default`,
			summaryModel: `${prefix}:summary`,
			translationModel: `${prefix}:translate`,
			promptOptimizeModel: `${prefix}:optimize`,
			maxTurns: 10,
			subagentModels: {
				explore: `${prefix}:explore`,
				plan: `${prefix}:plan`,
				search: `${prefix}:search`,
				review: `${prefix}:review`,
			},
			subagentAllowedModels: { general: [`${prefix}:allowed`] },
			subagentModelReasoningEfforts: { general: { [`${prefix}:allowed`]: "high" } },
		},
	};
}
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
	settings = makeSettings("old");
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
	client.setQueryData(["settings"], structuredClone(settings));
	await flush(() =>
		root.render(
			<QueryClientProvider client={client}>
				<Harness />
			</QueryClientProvider>,
		),
	);
}

test("prefix migration rebases unchanged fields while keeping unrelated unsaved edits", async () => {
	await render();
	await flush(() => state.setBrandName("unsaved brand"));
	const migrated = makeSettings("new");
	await flush(() => client.setQueryData(["settings"], migrated));
	expect(state.defaultModel).toBe("new:default");
	expect(state.summaryModel).toBe("new:summary");
	expect(state.translationModel).toBe("new:translate");
	expect(state.promptOptimizeModel).toBe("new:optimize");
	expect(state.subagentExploreModel).toBe("new:explore");
	expect(state.subagentPlanModel).toBe("new:plan");
	expect(state.subagentSearchModel).toBe("new:search");
	expect(state.subagentReviewModel).toBe("new:review");
	expect(state.subagentAllowedModels.general).toEqual(["new:allowed"]);
	expect(state.subagentModelReasoningEfforts).toEqual({ general: { "new:allowed": "high" } });
	expect(state.brandName).toBe("unsaved brand");
	expect(state.isDirty).toBe(true);
	await flush(() => state.save());
	expect(patches[0]?.branding).toMatchObject({ name: "unsaved brand" });
	expect(patches[0]?.agent).toMatchObject({
		defaultModel: "new:default",
		summaryModel: "new:summary",
		translationModel: "new:translate",
		promptOptimizeModel: "new:optimize",
		subagentModels: migrated.agent.subagentModels,
		subagentAllowedModels: migrated.agent.subagentAllowedModels,
	});
	// Unedited reasoning overrides are omitted so the migrated server map stays intact.
	expect(patches[0]?.agent).not.toHaveProperty("subagentModelReasoningEfforts");
	await flush(() => completeSave({ ...migrated, branding: { name: "unsaved brand" } }));
	expect(state.isDirty).toBe(false);
});

test("saving in the same turn as a prefix migration reads the latest cache", async () => {
	await render();
	await flush(() => state.setBrandName("pending brand"));
	const migrated = makeSettings("new");
	await flush(() => {
		client.setQueryData(["settings"], migrated);
		state.save();
	});
	expect(patches[0]?.agent).toMatchObject({
		defaultModel: "new:default",
		summaryModel: "new:summary",
		subagentModels: migrated.agent.subagentModels,
	});
	expect(patches[0]?.branding).toMatchObject({ name: "pending brand" });
	await flush(() => completeSave({ ...migrated, branding: { name: "pending brand" } }));
	expect(state.defaultModel).toBe("new:default");
	expect(state.isDirty).toBe(false);
});

test("cache refresh preserves a deliberately edited model and updates clean model roles", async () => {
	await render();
	await flush(() => state.setSummaryModel("choice:manual"));
	await flush(() => client.setQueryData(["settings"], makeSettings("new")));
	expect(state.summaryModel).toBe("choice:manual");
	expect(state.defaultModel).toBe("new:default");
	expect(state.isDirty).toBe(true);
	await flush(() => state.save());
	expect(patches[0]?.agent).toMatchObject({
		defaultModel: "new:default",
		summaryModel: "choice:manual",
	});
	await flush(() =>
		completeSave({
			...settings,
			agent: { ...makeSettings("new").agent, summaryModel: "choice:manual" },
		}),
	);
	expect(state.summaryModel).toBe("choice:manual");
	expect(state.isDirty).toBe(false);
});

test("save acknowledgement preserves edits made while the request was pending", async () => {
	await render();
	await flush(() => state.setMaxTurns(20));
	await flush(() => state.save());
	await flush(() => state.setMaxTurns(30));
	await flush(() => completeSave({ ...settings, agent: { ...settings.agent, maxTurns: 20 } }));
	expect(state.maxTurns).toBe(30);
	expect(state.isDirty).toBe(true);
	await flush(() => state.save());
	expect(patches[1]?.agent).toMatchObject({ maxTurns: 30 });
	await flush(() => completeSave({ ...settings, agent: { ...settings.agent, maxTurns: 30 } }));
	expect(state.isDirty).toBe(false);
});
