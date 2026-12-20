import type { Context } from "@earendil-works/chord/context";
import {
	defineExtension,
	GenerationTask,
	hook,
	ToolTask,
	type Extension,
	type HookApi,
} from "@earendil-works/pi-durable";
import type { Report } from "@earendil-works/pi-durable";
import type { PisenConfig } from "./config.ts";
import type { InputKind, TaskStatus } from "./documents.ts";
import { countUnansweredThreads, isGoalKpiQuery, parseThreadsOutput } from "./kpi.ts";
import type { Motion } from "./motions.ts";

export type TraceEvent =
	| {
			at: number;
			kind: "run.submitted";
			inputKind: InputKind;
			submissionId: string;
			motion?: Motion;
			textChars?: number;
	  }
	| {
			at: number;
			kind: "followup.suppressed";
			count: number;
			limit: number;
	  }
	| {
			at: number;
			kind: "run.end";
			reason: "answer" | "terminate";
			first: string;
			answer: string;
	  }
	| {
			at: number;
			kind: "model.response";
			stopReason: string;
			provider: string;
			model: string;
			textChars: number;
			toolCalls: string[];
			usage?: Record<string, unknown>;
	  }
	| {
			at: number;
			kind: "tool.call";
			taskId: string;
			tool: string;
			nested: boolean;
			argumentKeys: string[];
	  }
	| {
			at: number;
			kind: "tool.result";
			taskId: string;
			tool: string;
			nested: boolean;
			isError: boolean;
			diagnostics: string[];
			outputChars: number;
	  }
	| {
			at: number;
			kind: "approval.requested";
			taskId: string;
			tool: string;
			argumentKeys: string[];
	  }
	| {
			at: number;
			kind: "approval.decided";
			taskId: string;
			tool: string;
			allow: boolean;
			hasNote: boolean;
	  }
	| {
			at: number;
			kind: "approval.answer";
			taskId: string;
			allow: boolean;
			hasNote: boolean;
			result: string;
	  }
	| {
			at: number;
			kind: "kpi";
			metric:
				| "unanswered_threads"
				| "open_tasks"
				| "stale_tasks"
				| "ready_for_review_tasks";
			value: number;
			tool: string;
			taskId?: string;
			status?: TaskStatus;
	  }
	| {
			at: number;
			kind: "report";
			reportKind: string;
			error: string;
			taskKind?: string;
			extension?: string;
	  };

export type TraceSink = (event: TraceEvent) => void | Promise<void>;

function errorText(error: unknown): string {
	const text = error instanceof Error ? error.message : String(error);
	return text.length > 300 ? `${text.slice(0, 300)}…` : text;
}

export function traceReportEvent(report: Report, at: number = Date.now()): TraceEvent {
	return {
		at,
		kind: "report",
		reportKind: report.kind,
		error: errorText(report.error),
		...("task" in report && report.task ? { taskKind: report.task.kind } : {}),
		...("extension" in report && report.extension ? { extension: report.extension } : {}),
	};
}

export async function emitTrace(sink: TraceSink | undefined, event: TraceEvent): Promise<void> {
	if (!sink) return;
	try {
		await sink(event);
	} catch {
		// A trace file is observability, never a reason for the agent to fail.
	}
}

function outputLength(output: unknown): number {
	if (!Array.isArray(output)) return 0;
	let length = 0;
	for (const block of output) {
		if (block && typeof block === "object" && "text" in block) {
			length += String((block as { text: unknown }).text).length;
		}
	}
	return length;
}

/** The hooks that turn a normal run, its tools, approvals, and KPI into TraceEvents. */
export function traceExtension(config: PisenConfig, sink: TraceSink): Extension {
	return defineExtension({
		name: "pisen.trace",
		hooks: [
			hook(ToolTask, {
				beforeTool: async (call, api: HookApi, context: Context) => {
					const seen = await api.memo<boolean>("trace.call", context);
					if (seen !== true) {
						await api.memo("trace.call", true, context);
						await emitTrace(sink, {
							at: api.now(),
							kind: "tool.call",
							taskId: String(api.taskId),
							tool: call.name,
							nested: call.parent !== undefined,
							argumentKeys: Object.keys(call.arguments).sort(),
						});
					}
					return undefined;
				},
				afterTool: async (call, result, api: HookApi, context: Context) => {
					await emitTrace(sink, {
						at: api.now(),
						kind: "tool.result",
						taskId: String(api.taskId),
						tool: call.name,
						nested: call.parent !== undefined,
						isError: result.isError === true,
						diagnostics: (result.diagnostics ?? []).map(
							(diagnostic) => `${diagnostic.code ?? diagnostic.severity}: ${diagnostic.message}`,
						),
						outputChars: outputLength(result.output),
					});
					if (
						call.name === "gmail__search_threads" &&
						result.isError !== true &&
						isGoalKpiQuery(call.arguments.query)
					) {
						const threads = parseThreadsOutput(result.output);
						if (threads !== undefined) {
							const value = countUnansweredThreads(threads, config, api.now());
							if (value !== undefined) {
								await emitTrace(sink, {
									at: api.now(),
									kind: "kpi",
									metric: "unanswered_threads",
									value,
									tool: call.name,
								});
							}
						}
					}
					return undefined;
				},
			}),
			hook(GenerationTask, {
				afterResponse: async (message, api: HookApi) => {
					const blocks = Array.isArray(message.content) ? message.content : [];
					const text = blocks
						.map((block) => (block.type === "text" ? block.text : ""))
						.join("");
					const toolCalls = blocks
						.filter((block): block is Extract<(typeof blocks)[number], { type: "toolCall" }> => block.type === "toolCall")
						.map((block) => block.name);
					await emitTrace(sink, {
						at: api.now(),
						kind: "model.response",
						stopReason: message.stopReason,
						provider: message.provider,
						model: message.model,
						textChars: text.length,
						toolCalls,
						...(message.usage
							? { usage: message.usage as unknown as Record<string, unknown> }
							: {}),
					});
				},
				afterRun: async (run, api: HookApi) => {
					await emitTrace(sink, {
						at: api.now(),
						kind: "run.end",
						reason: run.reason,
						first: String(run.first),
						answer: String(run.answer),
					});
					return undefined;
				},
			}),
		],
	});
}
