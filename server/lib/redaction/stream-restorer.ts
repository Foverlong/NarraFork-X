import type { ParsedStreamEvent, ProviderTextCitation } from "@shared/agent-protocol/types";
import type { RedactionRestorer } from "./redact";

const PLACEHOLDER = /\{\{[A-Z][A-Z0-9_]{0,23}_[a-z0-9]{8,12}\}\}/g;
const MAX_PLACEHOLDER_HOLD = 48;

/** Hold both opening/closing delimiter splits; ordinary braces are released at a boundary. */
function splitTrailingPlaceholderPrefix(text: string): { emit: string; held: string } {
	const lastOpen = text.lastIndexOf("{{");
	if (lastOpen >= 0) {
		const tail = text.slice(lastOpen);
		if (tail.length <= MAX_PLACEHOLDER_HOLD && /^\{\{[A-Za-z0-9_]*\}?$/.test(tail)) {
			return { emit: text.slice(0, lastOpen), held: tail };
		}
	}
	if (text.endsWith("{")) return { emit: text.slice(0, -1), held: "{" };
	return { emit: text, held: "" };
}

export class StreamingTextRestorer {
	private held = "";
	private rawLength = 0;
	private restoredLength = 0;
	private readonly changes: Array<{
		start: number;
		end: number;
		startOut: number;
		endOut: number;
	}> = [];

	constructor(private readonly engine: RedactionRestorer) {}

	push(chunk: string): string {
		const { emit, held } = splitTrailingPlaceholderPrefix(this.held + chunk);
		this.held = held;
		return this.restore(emit);
	}

	flush(): string {
		const pending = this.held;
		this.held = "";
		return this.restore(pending);
	}

	/** Provider citation offsets address the original text, before placeholder expansion. */
	mapOffset(offset: number, edge: "start" | "end" = "end"): number {
		let delta = 0;
		for (const change of this.changes) {
			if (offset <= change.start) break;
			if (offset < change.end) return edge === "start" ? change.startOut : change.endOut;
			delta = change.endOut - change.end;
		}
		return offset + delta;
	}

	private restore(text: string): string {
		let cursor = 0;
		let output = "";
		for (const match of text.matchAll(PLACEHOLDER)) {
			const value = this.engine.lookupOriginal(match[0]);
			if (value === undefined) continue;
			output += text.slice(cursor, match.index);
			const startOut = this.restoredLength + output.length;
			output += value;
			this.changes.push({
				start: this.rawLength + match.index,
				end: this.rawLength + match.index + match[0].length,
				startOut,
				endOut: this.restoredLength + output.length,
			});
			cursor = match.index + match[0].length;
		}
		output += text.slice(cursor);
		this.rawLength += text.length;
		this.restoredLength += output.length;
		return output;
	}
}

/** Decode only JSON string tokens, restore their content, then escape it again. */
export class StreamingJsonRestorer {
	private inString = false;
	private escape = "";
	private readonly text: StreamingTextRestorer;

	constructor(engine: RedactionRestorer) {
		this.text = new StreamingTextRestorer(engine);
	}

	push(chunk: string): string {
		let output = "";
		let decoded = "";
		const emitDecoded = () => {
			output += JSON.stringify(this.text.push(decoded)).slice(1, -1);
			decoded = "";
		};
		for (const character of chunk) {
			if (!this.inString) {
				output += character;
				if (character === '"') this.inString = true;
				continue;
			}
			if (this.escape) {
				this.escape += character;
				if (this.escape === "\\u" || (this.escape.startsWith("\\u") && this.escape.length < 6)) {
					continue;
				}
				// Invalid provider JSON stays an error; never silently change its meaning.
				decoded += JSON.parse(`"${this.escape}"`) as string;
				this.escape = "";
			} else if (character === "\\") {
				this.escape = "\\";
			} else if (character === '"') {
				emitDecoded();
				output += JSON.stringify(this.text.flush()).slice(1, -1);
				output += character;
				this.inString = false;
			} else {
				decoded += character;
			}
		}
		emitDecoded();
		return output;
	}

	flush(): string {
		const output = JSON.stringify(this.text.flush()).slice(1, -1) + this.escape;
		this.escape = "";
		return output;
	}
}

type ContentKind = "text" | "reasoning";
type LaneHint = { blockId?: string; outputIndex?: number };
type Lane = LaneHint & { kind: ContentKind; restorer: StreamingTextRestorer };

export async function* wrapRedactedStream(
	stream: AsyncGenerator<ParsedStreamEvent>,
	engine: RedactionRestorer,
): AsyncGenerator<ParsedStreamEvent> {
	const lanes = new Set<Lane>();
	const byId = new Map<string, Lane>();
	const byIndex = new Map<string, Lane>();
	const latest = new Map<ContentKind, Lane>();
	const tools = new Map<
		string,
		{ restorer: StreamingJsonRestorer; hint: NonNullable<ParsedStreamEvent["toolUseChunk"]> }
	>();

	const laneFor = (kind: ContentKind, hint: LaneHint): Lane => {
		const id = hint.blockId === undefined ? undefined : `${kind}:${hint.blockId}`;
		const index = hint.outputIndex === undefined ? undefined : `${kind}:${hint.outputIndex}`;
		let lane = id ? byId.get(id) : index ? byIndex.get(index) : latest.get(kind);
		if (!lane && id && index) {
			const indexed = byIndex.get(index);
			if (indexed && indexed.blockId === undefined) lane = indexed;
		}
		if (!lane) {
			lane = { kind, ...hint, restorer: new StreamingTextRestorer(engine) };
			lanes.add(lane);
		}
		if (hint.blockId !== undefined) lane.blockId = hint.blockId;
		if (hint.outputIndex !== undefined) lane.outputIndex = hint.outputIndex;
		if (id) byId.set(id, lane);
		if (index) byIndex.set(index, lane);
		latest.set(kind, lane);
		return lane;
	};
	const flushLane = (lane: Lane): ParsedStreamEvent | undefined => {
		const text = lane.restorer.flush();
		if (!text) return;
		return lane.kind === "text"
			? { text, textBlockId: lane.blockId, textOutputIndex: lane.outputIndex }
			: { reasoning: text, reasoningBlockId: lane.blockId, reasoningOutputIndex: lane.outputIndex };
	};
	const reasoningHint = (event: ParsedStreamEvent): LaneHint => ({
		blockId:
			event.reasoningBlockId ??
			event.reasoningMetadata?.openai?.itemId ??
			event.reasoningMetadata?.gemini?.stepId,
		outputIndex:
			event.reasoningOutputIndex ??
			event.reasoningMetadata?.anthropic?.blockIndex ??
			event.reasoningMetadata?.gemini?.stepIndex,
	});

	for await (const event of stream) {
		let next = event;
		const boundary = event.contentBoundary;
		if (boundary?.phase === "start") {
			const pending = flushLane(laneFor(boundary.kind, boundary));
			if (pending) yield pending;
		}
		if (typeof event.text === "string") {
			const lane = laneFor("text", {
				blockId: event.textBlockId,
				outputIndex: event.textOutputIndex,
			});
			next = { ...next, text: lane.restorer.push(event.text) };
		}
		if (typeof event.reasoning === "string") {
			const lane = laneFor("reasoning", reasoningHint(event));
			next = { ...next, reasoning: lane.restorer.push(event.reasoning) };
		}
		if (event.toolUseChunk) {
			const chunk = event.toolUseChunk;
			let tool = tools.get(chunk.toolUseId);
			if (!tool) {
				tool = { restorer: new StreamingJsonRestorer(engine), hint: chunk };
				tools.set(chunk.toolUseId, tool);
			}
			tool.hint = { ...tool.hint, ...chunk };
			let input = chunk.input;
			let finalInput = chunk.finalInput;
			if (typeof finalInput === "string") {
				const finalRestorer = new StreamingJsonRestorer(engine);
				finalInput = finalRestorer.push(finalInput) + finalRestorer.flush();
				input = undefined;
				tools.delete(chunk.toolUseId);
			} else {
				if (typeof input === "string") input = tool.restorer.push(input);
				if (chunk.stop) {
					input = (input ?? "") + tool.restorer.flush();
					tools.delete(chunk.toolUseId);
				}
			}
			next = { ...next, toolUseChunk: { ...chunk, input, finalInput } };
		}
		if (event.toolUses) {
			next = {
				...next,
				toolUses: event.toolUses.map((tool) => {
					tools.delete(tool.toolUseId);
					return { ...tool, input: engine.restoreValue(tool.input) };
				}),
			};
		}
		if (event.textCitations) {
			next = {
				...next,
				textCitations: event.textCitations.map((citation): ProviderTextCitation => {
					const lane = laneFor("text", {
						...(citation.outputIndex === undefined ? { blockId: event.textBlockId } : {}),
						outputIndex: citation.outputIndex ?? event.textOutputIndex,
					});
					return {
						...citation,
						...(citation.startIndex === undefined
							? {}
							: { startIndex: lane.restorer.mapOffset(citation.startIndex, "start") }),
						endIndex: lane.restorer.mapOffset(citation.endIndex),
						...(citation.url === undefined ? {} : { url: engine.restoreText(citation.url).text }),
						...(citation.title === undefined
							? {}
							: { title: engine.restoreText(citation.title).text }),
					};
				}),
			};
		}
		if (event.webSearch) next = { ...next, webSearch: engine.restoreValue(event.webSearch) };
		if (event.imageGeneration?.revisedPrompt) {
			next = {
				...next,
				imageGeneration: {
					...event.imageGeneration,
					revisedPrompt: engine.restoreText(event.imageGeneration.revisedPrompt).text,
				},
			};
		}
		if (boundary && boundary.phase !== "start") {
			const lane = laneFor(boundary.kind, boundary);
			if (boundary.phase === "complete") {
				const trailing = lane.restorer.flush();
				if (trailing) {
					next =
						lane.kind === "text"
							? {
									...next,
									text: (next.text ?? "") + trailing,
									textBlockId: lane.blockId,
									textOutputIndex: lane.outputIndex,
								}
							: {
									...next,
									reasoning: (next.reasoning ?? "") + trailing,
									reasoningBlockId: lane.blockId,
									reasoningOutputIndex: lane.outputIndex,
								};
				}
			}
			if (boundary.reasoningSummaryEnd !== undefined) {
				next = {
					...next,
					contentBoundary: {
						...boundary,
						reasoningSummaryEnd: lane.restorer.mapOffset(boundary.reasoningSummaryEnd),
					},
				};
			}
		}
		if (event.stopReason || event.silentDisconnect) {
			for (const lane of lanes) {
				const pending = flushLane(lane);
				if (!pending) continue;
				if (lane.kind === "text" && typeof next.text === "string" && latest.get("text") === lane) {
					next = { ...next, text: next.text + pending.text };
				} else if (
					lane.kind === "reasoning" &&
					typeof next.reasoning === "string" &&
					latest.get("reasoning") === lane
				) {
					next = { ...next, reasoning: next.reasoning + pending.reasoning };
				} else yield pending;
			}
			for (const [toolUseId, tool] of tools) {
				const input = tool.restorer.flush();
				if (input)
					yield {
						toolUseChunk: {
							toolUseId,
							name: tool.hint.name,
							outputIndex: tool.hint.outputIndex,
							input,
						},
					};
			}
		}
		yield next;
	}
	for (const lane of lanes) {
		const pending = flushLane(lane);
		if (pending) yield pending;
	}
	for (const [toolUseId, tool] of tools) {
		const input = tool.restorer.flush();
		if (input)
			yield {
				toolUseChunk: {
					toolUseId,
					name: tool.hint.name,
					outputIndex: tool.hint.outputIndex,
					input,
				},
			};
	}
}
