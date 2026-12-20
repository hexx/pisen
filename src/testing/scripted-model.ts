import type {
	AssistantMessage,
	JsonObject,
	AssistantMessageEvent,
	Model,
	Provider,
	Usage,
} from "@earendil-works/pi-ai";
import { createModels, type Models } from "@earendil-works/pi-ai/models";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";

/** One scripted model response: text, tool calls, or both. */
export interface ScriptedTurn {
	text?: string;
	toolCalls?: Array<{ name: string; arguments: JsonObject }>;
	/** Force the stop reason; defaults to `toolUse` when the turn has tool calls, else `stop`. */
	stopReason?: AssistantMessage["stopReason"];
	/** Usage reported on the assistant message; omitted counters stay 0. */
	usage?: Partial<Usage> & { cost?: Partial<Usage["cost"]> };
}

export interface ScriptedModel {
	readonly models: Models;
	readonly model: Model<"openai-completions">;
	/** Every request the harness made, oldest first. */
	readonly requests: AssistantMessage[][];
	/** How many turns were consumed. */
	readonly consumed: () => number;
}

const FREE: Usage = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function usageFor(partial: ScriptedTurn["usage"]): Usage {
	return {
		...FREE,
		...partial,
		cost: { ...FREE.cost, ...(partial?.cost ?? {}) },
	};
}

function messageFor(
	model: Model<"openai-completions">,
	turn: ScriptedTurn,
	index: number,
): AssistantMessage {
	const content: AssistantMessage["content"] = [];
	if (turn.text) content.push({ type: "text", text: turn.text });
	for (const [callIndex, call] of (turn.toolCalls ?? []).entries()) {
		content.push({
			type: "toolCall",
			id: `call-${index}-${callIndex}`,
			name: call.name,
			arguments: call.arguments,
		});
	}
	const stopReason =
		turn.stopReason ?? (turn.toolCalls?.length ? "toolUse" : "stop");
	return {
		role: "assistant",
		content,
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: usageFor(turn.usage),
		stopReason,
		timestamp: Date.now(),
	};
}

function eventsFor(message: AssistantMessage): AssistantMessageEvent[] {
	const events: AssistantMessageEvent[] = [{ type: "start", partial: message }];
	for (const [index, block] of message.content.entries()) {
		if (block.type === "text") {
			events.push({ type: "text_start", contentIndex: index, partial: message });
			events.push({
				type: "text_delta",
				contentIndex: index,
				delta: block.text,
				partial: message,
			});
			events.push({
				type: "text_end",
				contentIndex: index,
				content: block.text,
				partial: message,
			});
		} else if (block.type === "toolCall") {
			events.push({ type: "toolcall_start", contentIndex: index, partial: message });
			events.push({
				type: "toolcall_end",
				contentIndex: index,
				toolCall: block,
				partial: message,
			});
		}
	}
	events.push({
		type: "done",
		reason: message.stopReason as "stop" | "length" | "toolUse" | "deferred",
		message,
	});
	return events;
}

/**
 * A provider that answers from a fixed script, so a test can drive the harness
 * through tool rounds and crashes without a network. Each request consumes one
 * turn; running past the end is an error rather than a silent success.
 */
export function scriptedModel(turns: ScriptedTurn[]): ScriptedModel {
	const requests: AssistantMessage[][] = [];
	let consumed = 0;
	let model: Model<"openai-completions">;

	const nextTurn = (): ScriptedTurn => {
		const turn = turns[consumed];
		if (!turn) {
			throw new Error(
				`scripted model ran out of turns: ${consumed} request(s) made, ${turns.length} scripted`,
			);
		}
		consumed += 1;
		return turn;
	};

	const provider: Provider = {
		id: "scripted",
		name: "Scripted",
		auth: {
			apiKey: {
				name: "Scripted",
				resolve: async () => ({ auth: { apiKey: "scripted" }, source: "scripted" }),
			},
		},
		getModels: () => [model],
		stream: (requested, context) => {
			requests.push(context.messages as AssistantMessage[]);
			const stream = createAssistantMessageEventStream();
			queueMicrotask(() => {
				try {
					const message = messageFor(model, nextTurn(), consumed);
					for (const event of eventsFor(message)) stream.push(event);
					stream.end(message);
				} catch (error) {
					const failure: AssistantMessage = {
						...messageFor(model, {}, consumed),
						stopReason: "error",
						errorMessage: error instanceof Error ? error.message : String(error),
					};
					stream.push({ type: "error", reason: "error", error: failure });
					stream.end(failure);
				}
			});
			return stream;
		},
		streamSimple: (requested, context, options) =>
			provider.stream(requested, context, options),
	};

	model = {
		id: "scripted-turn",
		name: "Scripted",
		api: "openai-completions",
		provider: "scripted",
		baseUrl: "http://scripted.invalid",
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		reasoning: false,
		contextWindow: 128_000,
		maxTokens: 8_192,
	};

	const models = createModels();
	models.setProvider(provider);

	return { models, model, requests, consumed: () => consumed };
}
