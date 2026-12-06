/** Protocol exemptions are enabled only by trusted request callers, never by a business key. */
type Context = "data" | "request" | "message" | "block" | "media" | "toolCall" | "function";
const ROLES = new Set(["system", "developer", "assistant", "model", "user", "tool", "function"]);
const BLOCKS = new Set([
	"text",
	"input_text",
	"output_text",
	"thinking",
	"reasoning",
	"redacted_thinking",
	"tool_use",
	"tool_result",
	"function_call",
	"function_call_output",
	"image",
	"image_url",
	"input_image",
	"document",
	"input_audio",
	"audio",
	"video",
]);
const BUSINESS_KEYS = new Set(["input", "arguments", "args", "output", "result", "parameters"]);

/** Arbitrary values use data mode. Only the host's { content, history } envelope uses protocol mode. */
export function mapRedactionValue<T>(
	value: T,
	transform: (text: string) => string,
	protocol = false,
): T {
	const ancestors = new Set<object>();
	const walk = (node: unknown, context: Context, depth: number): unknown => {
		if (depth > 128) throw new Error("Redaction input nesting exceeds its limit");
		if (typeof node === "string") return transform(node);
		if (
			!node ||
			typeof node !== "object" ||
			ArrayBuffer.isView(node) ||
			node instanceof ArrayBuffer
		)
			return node;
		if (ancestors.has(node)) throw new Error("Redaction input must not contain cycles");
		ancestors.add(node);
		try {
			if (Array.isArray(node)) {
				let changed = false;
				const next = node.map((item) => {
					const mapped = walk(item, context, depth + 1);
					if (mapped !== item) changed = true;
					return mapped;
				});
				return changed ? next : node;
			}
			const object = node as Record<string, unknown>;
			let kind = context;
			if (kind === "message" && !(typeof object.role === "string" && ROLES.has(object.role))) {
				kind = typeof object.type === "string" && BLOCKS.has(object.type) ? "block" : "data";
			}
			if (kind === "block" && !(typeof object.type === "string" && BLOCKS.has(object.type))) {
				// Gemini parts have no type discriminator, but only arrive in a trusted parts array.
				kind =
					"inlineData" in object ||
					"functionCall" in object ||
					"functionResponse" in object ||
					"thoughtSignature" in object ||
					"text" in object
						? "block"
						: "data";
			}
			const next: Record<string, unknown> = Object.create(null);
			let changed = false;
			for (const [key, item] of Object.entries(object)) {
				let child: Context = "data";
				let preserve = false;
				if (kind === "request") {
					if (key === "history") child = "message";
				} else if (kind === "message") {
					preserve = ["role", "id", "name", "tool_call_id"].includes(key);
					if (key === "content" || key === "parts") child = "block";
					if (key === "tool_calls" || key === "function_call") child = "toolCall";
				} else if (kind === "block" || kind === "toolCall") {
					preserve = [
						"type",
						"id",
						"name",
						"call_id",
						"tool_use_id",
						"toolUseId",
						"role",
						"thoughtSignature",
						"signature",
						"signatureSource",
					].includes(key);
					if (
						object.type === "reasoning" &&
						["encrypted_content", "reasoningEncryptedContent"].includes(key)
					)
						preserve = true;
					if (object.type === "redacted_thinking" && key === "data") preserve = true;
					if (
						key === "source" &&
						["image", "document", "audio", "video"].includes(String(object.type))
					)
						child = "media";
					if (key === "inlineData" || key === "input_audio" || key === "fileData") child = "media";
					if (key === "function" || key === "functionCall") child = "function";
					if (key === "functionResponse") child = "data";
					if (key === "content" && object.type === "tool_result") child = "block";
				} else if (kind === "media") {
					preserve = ["type", "data", "media_type", "mimeType", "format"].includes(key);
				} else if (kind === "function") {
					preserve = key === "name";
				}
				if (BUSINESS_KEYS.has(key)) {
					child = "data";
					preserve = false;
				}
				const mapped = preserve ? item : walk(item, child, depth + 1);
				if (mapped !== item) changed = true;
				next[key] = mapped;
			}
			return changed ? next : node;
		} finally {
			ancestors.delete(node);
		}
	};
	return walk(value, protocol ? "request" : "data", 0) as T;
}
