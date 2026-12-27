import { afterAll, describe, expect, mock, test } from "bun:test";

const realWs = { ...(await import("../../../websocket/narrator-ws")) };
const toAll: Record<string, unknown>[] = [];
const toAdmins: Record<string, unknown>[] = [];
mock.module("../../../websocket/narrator-ws", () => ({
	...realWs,
	broadcastToAll: (message: Record<string, unknown>) => toAll.push(message),
	broadcastToAdmins: (message: Record<string, unknown>) => toAdmins.push(message),
}));

const provider = { ...(await import("../provider")) };
let providerError: Error;
mock.module("../provider", () => ({
	...provider,
	resolveProviderAndModel() {
		throw providerError;
	},
}));
const { summaryGenerate } = await import("../index");
afterAll(() => {
	mock.module("../provider", () => provider);
	mock.module("../../../websocket/narrator-ws", () => realWs);
});

// Exercise the real retry/reporting boundary on this branch, without a network request.
async function failSummary(error: Error) {
	providerError = error;
	const failure = await summaryGenerate(
		"sample",
		undefined,
		undefined,
		undefined,
		undefined,
		"openai:gpt-test",
	).catch((err: unknown) => err);
	expect(failure).toBe(error);
	await flushBroadcast();
}

async function flushBroadcast(): Promise<void> {
	for (let i = 0; i < 10 && toAdmins.length + toAll.length === 0; i++) {
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}

describe("summary-model failure broadcasts", () => {
	test("raw provider errors reach admin connections only", async () => {
		const error = new Error('400 Bad Request: {"input":"private conversation text"}');
		await failSummary(error);
		expect(toAll).toEqual([]);
		expect(toAdmins).toEqual([
			{ type: "summary_model_error", model: "openai:gpt-test", error: error.message },
		]);
	});

	test("unavailable summary models are reported to admin connections only", async () => {
		toAdmins.length = 0;
		const error = Object.assign(new Error("No default model is configured."), {
			name: "DefaultModelNotConfiguredError",
		});
		await failSummary(error);
		expect(toAll).toEqual([]);
		expect(toAdmins.map((message) => message.type)).toEqual(["summary_model_unavailable"]);
	});
});
