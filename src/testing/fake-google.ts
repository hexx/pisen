import type { Context } from "@earendil-works/chord/context";
import type { JsonObject } from "@earendil-works/pi-durable";
import type { McpCallResult, McpToolInfo, ToolSource } from "../core/mcp/contract.ts";

export type FakeThread = {
	id: string;
	from: string;
	subject: string;
	snippet: string;
	labels: string[];
	ageHours: number;
	/** Whether the newest message is from the Owner; omitted means unknown. */
	lastMessageFromMe?: boolean;
};

export type FakeEvent = { id: string; summary: string; start: string; end?: string; attendees: string[] };

export type FakeTaskList = { id: string; title: string };
export type FakeTask = {
	id: string;
	taskListId: string;
	title: string;
	notes?: string;
	status: "needsAction" | "completed";
	due?: string;
};

export type FakeCall = { tool: string; arguments: JsonObject };

/**
 * An in-memory stand-in for Google's Gmail and Calendar MCP servers: the same
 * qualified names, the same argument shapes, the same content blocks. It is
 * what makes the bridge, the exposure policy, and the approval gate testable
 * without an account.
 */
export class FakeGoogle implements ToolSource {
	readonly id = "fake-google";
	readonly calls: FakeCall[] = [];
	threads: FakeThread[] = [];
	events: FakeEvent[] = [];
	taskLists: FakeTaskList[] = [{ id: "~default", title: "My Tasks" }];
	tasks: FakeTask[] = [];
	drafts = new Map<string, { to: string; subject: string; body: string; threadId?: string }>();
	sent: Array<{ to: string; subject: string; body?: string; draftId?: string }> = [];

	constructor(
		fixtures: {
			threads?: FakeThread[];
			events?: FakeEvent[];
			taskLists?: FakeTaskList[];
			tasks?: FakeTask[];
		} = {},
	) {
		this.threads = fixtures.threads ?? [];
		this.events = fixtures.events ?? [];
		if (fixtures.taskLists) this.taskLists = fixtures.taskLists;
		this.tasks = fixtures.tasks ?? [];
	}

	async list(): Promise<McpToolInfo[]> {
		return [
			tool("gmail", "search_threads", true, {
				type: "object",
				properties: { query: { type: "string" }, pageSize: { type: "number" } },
			}),
			tool("gmail", "get_thread", true, {
				type: "object",
				properties: { threadId: { type: "string" } },
				required: ["threadId"],
			}),
			tool("gmail", "get_draft", true, {
				type: "object",
				properties: { draftId: { type: "string" } },
				required: ["draftId"],
			}),
			tool("gmail", "label_thread", false, {
				type: "object",
				properties: {
					threadId: { type: "string" },
					labelIds: { type: "array", items: { type: "string" } },
					labels: { type: "array", items: { type: "string" } },
					label: { type: "string" },
				},
				required: ["threadId"],
			}),
			tool("gmail", "unlabel_thread", false, {
				type: "object",
				properties: {
					threadId: { type: "string" },
					labelIds: { type: "array", items: { type: "string" } },
					labels: { type: "array", items: { type: "string" } },
					label: { type: "string" },
				},
				required: ["threadId"],
			}),
			tool("gmail", "create_draft", false, {
				type: "object",
				properties: {
					to: { type: "string" },
					subject: { type: "string" },
					body: { type: "string" },
					threadId: { type: "string" },
					replyToMessageId: { type: "string" },
				},
			}),
			tool("gmail", "send_message", false, {
				type: "object",
				properties: {
					to: { type: "string" },
					subject: { type: "string" },
					body: { type: "string" },
					draftId: { type: "string" },
				},
			}),
			tool("gmail", "reply", false, {
				type: "object",
				properties: { messageId: { type: "string" }, body: { type: "string" } },
				required: ["messageId"],
			}),
			tool("calendar", "list_events", true, {
				type: "object",
				properties: { calendarId: { type: "string" }, startTime: { type: "string" } },
			}),
			tool("calendar", "create_event", false, {
				type: "object",
				properties: {
					summary: { type: "string" },
					start: { type: "string" },
					end: { type: "string" },
					attendeeEmails: { type: "array", items: { type: "string" } },
				},
			}),
			tool("calendar", "delete_event", false, {
				type: "object",
				properties: { eventId: { type: "string" } },
				required: ["eventId"],
			}),
			// Deliberately unclassified: the exposure policy must hide it from the model.
			tool("gmail", "archive_thread", false, {
				type: "object",
				properties: { threadId: { type: "string" } },
			}),
			tool("tasks", "list_task_lists", true, {
				type: "object",
				properties: { pageSize: { type: "number" } },
			}),
			tool("tasks", "list_tasks", true, {
				type: "object",
				properties: { taskListId: { type: "string" }, status: { type: "string" } },
			}),
			tool("tasks", "get_task", true, {
				type: "object",
				properties: { taskListId: { type: "string" }, taskId: { type: "string" } },
				required: ["taskId"],
			}),
			tool("tasks", "create_task", false, {
				type: "object",
				properties: {
					taskListId: { type: "string" },
					title: { type: "string" },
					notes: { type: "string" },
					due: { type: "string" },
				},
				required: ["title"],
			}),
			tool("tasks", "update_task", false, {
				type: "object",
				properties: {
					taskListId: { type: "string" },
					taskId: { type: "string" },
					title: { type: "string" },
					notes: { type: "string" },
					due: { type: "string" },
					status: { type: "string" },
				},
				required: ["taskId"],
			}),
			tool("tasks", "move_task", false, {
				type: "object",
				properties: { taskId: { type: "string" } },
				required: ["taskId"],
			}),
			tool("tasks", "complete_task", false, {
				type: "object",
				properties: { taskListId: { type: "string" }, taskId: { type: "string" } },
				required: ["taskId"],
			}),
			tool("tasks", "uncomplete_task", false, {
				type: "object",
				properties: { taskListId: { type: "string" }, taskId: { type: "string" } },
				required: ["taskId"],
			}),
			// Deliberately not exposed: deletion and list management stay unclassified.
			tool("tasks", "delete_task", false, {
				type: "object",
				properties: { taskId: { type: "string" } },
			}),
			tool("tasks", "undelete_task", false, {
				type: "object",
				properties: { taskId: { type: "string" } },
			}),
			tool("tasks", "create_task_list", false, {
				type: "object",
				properties: { title: { type: "string" } },
			}),
			tool("tasks", "update_task_list", false, {
				type: "object",
				properties: { taskListId: { type: "string" }, title: { type: "string" } },
			}),
		];
	}

	async call(name: string, args: JsonObject, _context: Context): Promise<McpCallResult> {
		this.calls.push({ tool: name, arguments: args });
		const text = (value: unknown): McpCallResult => ({
			content: [{ type: "text", text: JSON.stringify(value) }],
			isError: false,
		});

		switch (name) {
			case "search_threads":
				return text({ threads: this.threads });
			case "get_thread":
				return text({ thread: this.threads.find((thread) => thread.id === args.threadId) ?? null });
			case "get_draft":
				return text({ draft: this.drafts.get(String(args.draftId)) ?? null });
			case "create_draft": {
				const draftId = `draft-${this.drafts.size + 1}`;
				const threadId = typeof args.threadId === "string" ? args.threadId : undefined;
				this.drafts.set(draftId, {
					to: String(args.to ?? ""),
					subject: String(args.subject ?? ""),
					body: String(args.body ?? ""),
					...(threadId ? { threadId } : {}),
				});
				return text({ draftId, ...(threadId ? { threadId } : {}) });
			}
			case "label_thread":
			case "unlabel_thread": {
				const thread = this.threads.find((item) => item.id === args.threadId);
				let labels: string[] = [];
				if (Array.isArray(args.labelIds)) {
					labels = args.labelIds.filter((label): label is string => typeof label === "string");
				} else if (Array.isArray(args.labels)) {
					labels = args.labels.filter((label): label is string => typeof label === "string");
				} else if (typeof args.label === "string") {
					labels = [args.label];
				}
				if (thread) {
					for (const label of labels) {
						if (name === "label_thread") {
							if (!thread.labels.some((item) => item.toLowerCase() === label.toLowerCase())) {
								thread.labels.push(label);
							}
						} else {
							thread.labels = thread.labels.filter((item) => item.toLowerCase() !== label.toLowerCase());
						}
					}
				}
				return text({ ok: true });
			}
			case "send_message": {
				if (typeof args.draftId === "string") {
					const draft = this.drafts.get(args.draftId);
					this.sent.push({ to: draft?.to ?? "", subject: draft?.subject ?? "", draftId: args.draftId });
					return text({ id: `msg-${this.sent.length}` });
				}
				this.sent.push({
					to: String(args.to ?? ""),
					subject: String(args.subject ?? ""),
					body: String(args.body ?? ""),
				});
				return text({ id: `msg-${this.sent.length}` });
			}
			case "reply": {
				this.sent.push({ to: String(args.messageId ?? ""), subject: "re", body: String(args.body ?? "") });
				return text({ id: `msg-${this.sent.length}` });
			}
			case "list_events":
				return text({ events: this.events });
			case "create_event": {
				let id = `event-${crypto.randomUUID()}`;
				while (this.events.some((event) => event.id === id)) id = `event-${crypto.randomUUID()}`;
				let attendees: string[] = [];
				if (Array.isArray(args.attendeeEmails)) attendees = args.attendeeEmails.map(String);
				else if (Array.isArray(args.attendees)) attendees = args.attendees.map(String);
				this.events.push({
					id,
					summary: String(args.summary ?? ""),
					start: String(args.start ?? ""),
					...(typeof args.end === "string" ? { end: args.end } : {}),
					attendees,
				});
				return text({ eventId: id });
			}
			case "delete_event":
				this.events = this.events.filter((event) => event.id !== args.eventId);
				return text({ deleted: true });
			case "list_task_lists":
				return text({ taskLists: this.taskLists });
			case "list_tasks": {
				const taskListId = typeof args.taskListId === "string" && args.taskListId ? args.taskListId : "~default";
				return text({
					tasks: this.tasks.filter(
						(task) =>
							task.taskListId === taskListId &&
							(typeof args.status !== "string" ||
								args.status === "all" ||
								task.status === args.status),
					),
				});
			}
			case "get_task": {
				const taskListId = typeof args.taskListId === "string" && args.taskListId ? args.taskListId : "~default";
				return text({ task: this.tasks.find((task) => task.taskListId === taskListId && task.id === args.taskId) ?? null });
			}
			case "create_task": {
				const taskListId = typeof args.taskListId === "string" && args.taskListId ? args.taskListId : "~default";
				const task: FakeTask = {
					id: `gtask-${this.tasks.length + 1}`,
					taskListId,
					title: String(args.title ?? ""),
					...(typeof args.notes === "string" ? { notes: args.notes } : {}),
					status: "needsAction",
					...(typeof args.due === "string" ? { due: args.due } : {}),
				};
				this.tasks.push(task);
				return text(task);
			}
			case "update_task": {
				const taskListId = typeof args.taskListId === "string" && args.taskListId ? args.taskListId : "~default";
				const task = this.tasks.find((item) => item.taskListId === taskListId && item.id === args.taskId);
				if (!task) return text({ error: "task not found" });
				if (typeof args.title === "string") task.title = args.title;
				if (typeof args.notes === "string") task.notes = args.notes;
				if (typeof args.due === "string") task.due = args.due;
				if (args.status === "completed" || args.status === "needsAction") task.status = args.status;
				return text(task);
			}
			case "move_task":
				return text({ ok: true });
			case "complete_task": {
				const taskListId = typeof args.taskListId === "string" && args.taskListId ? args.taskListId : "~default";
				const task = this.tasks.find((item) => item.taskListId === taskListId && item.id === args.taskId);
				if (task) task.status = "completed";
				return text(task ?? { error: "task not found" });
			}
			case "uncomplete_task": {
				const taskListId = typeof args.taskListId === "string" && args.taskListId ? args.taskListId : "~default";
				const task = this.tasks.find((item) => item.taskListId === taskListId && item.id === args.taskId);
				if (task) task.status = "needsAction";
				return text(task ?? { error: "task not found" });
			}
			default:
				return {
					content: [{ type: "text", text: `unknown tool: ${name}` }],
					isError: true,
				};
		}
	}
}

function tool(
	server: string,
	name: string,
	readOnly: boolean,
	inputSchema: Record<string, unknown>,
): McpToolInfo {
	return {
		server,
		name,
		description: `${server} ${name}`,
		inputSchema: inputSchema as JsonObject,
		readOnly,
		destructive: false,
	};
}

/** A fixture of one unanswered thread and one meeting later today. */
export function defaultFixtures(now = Date.now()): { threads: FakeThread[]; events: FakeEvent[] } {
	return {
		threads: [
			{
				id: "thread-1",
				from: "aiko@example.com",
				subject: "見積もりの確認",
				snippet: "先日の見積もり、今週中に回答いただけますか",
				labels: ["INBOX"],
				ageHours: 30,
				lastMessageFromMe: false,
			},
			{
				id: "thread-2",
				from: "news@example.com",
				subject: "今週のセール",
				snippet: "期間限定",
				labels: ["CATEGORY_PROMOTIONS"],
				ageHours: 50,
			},
		],
		events: [
			{
				id: "event-1",
				summary: "Aiko との定例",
				start: new Date(now + 15 * 60 * 1000).toISOString(),
				attendees: ["aiko@example.com"],
			},
		],
	};
}
