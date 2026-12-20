import { DEFAULT_CONFIG, type PisenConfig } from "../config.ts";
import type { McpToolInfo } from "./contract.ts";

/**
 * Tools the model may call without an Approval. Each one is recoverable and
 * needed for the Goal: reading mail and calendar, drafting, labelling, and
 * putting a block on Pisen's own calendar.
 */
const MODEL_TOOLS = new Set([
	"gmail__search_threads",
	"gmail__get_thread",
	"gmail__get_message",
	"gmail__list_drafts",
	"gmail__get_draft",
	"gmail__create_draft",
	"gmail__update_draft",
	"gmail__list_labels",
	"gmail__label_thread",
	"gmail__unlabel_thread",
	"calendar__list_events",
	"calendar__get_event",
	"calendar__search_events",
	"calendar__suggest_time",
	"calendar__create_event",
	// Google Tasks are the Owner's external list, separate from Pisen Tasks.
	// Every offered operation is reversible, so writes stay ungated here.
	"tasks__list_task_lists",
	"tasks__list_tasks",
	"tasks__get_task",
	"tasks__create_task",
	"tasks__update_task",
	"tasks__move_task",
	"tasks__complete_task",
	"tasks__uncomplete_task",
]);

/**
 * Outbound or destructive tools the model may ask for, but only after the
 * Owner's Approval. Offering them directly lets one call reach the gate; a
 * wrapper tool would take a slot of its own and still call the real tool
 * behind it, charging the budget twice and hiding the real recipients from the
 * owner-only rule.
 */
const MODEL_APPROVAL_TOOLS = new Set([
	"gmail__send_message",
	"gmail__reply",
	"gmail__forward",
	"calendar__delete_event",
	"calendar__update_event",
	"calendar__respond_to_event",
]);

/**
 * Tools that leave the account or destroy something but are not part of the
 * Owner-facing surface. They stay callable from code (for example
 * `send_digest` calls `gmail__send_message`), never offered to the model.
 */
const HIDDEN_APPROVAL_TOOLS = new Set([
	"gmail__trash_thread",
	"gmail__trash_message",
	"gmail__mark_thread_spam",
	"gmail__mark_message_spam",
	"gmail__apply_sensitive_thread_label",
	"gmail__apply_sensitive_message_label",
]);

const APPROVAL_TOOLS = new Set([...MODEL_APPROVAL_TOOLS, ...HIDDEN_APPROVAL_TOOLS]);

/**
 * Tools Pisen itself guarantees are side-effect free. Replay safety comes from
 * this set alone: a server's `readOnlyHint` is a claim, and a mutating tool that
 * claims to be read-only must still never be replayed after a crash.
 */
const READ_ONLY_TOOLS = new Set([
	"gmail__search_threads",
	"gmail__get_thread",
	"gmail__get_message",
	"gmail__list_drafts",
	"gmail__get_draft",
	"gmail__list_labels",
	"calendar__list_events",
	"calendar__get_event",
	"calendar__search_events",
	"calendar__suggest_time",
	"tasks__list_task_lists",
	"tasks__list_tasks",
	"tasks__get_task",
]);

/**
 * Calendar writes that can reach other people. An event with attendees sends
 * invitations, and an RSVP tells the organizer. Pisen may put a block on its own
 * calendar unattended; telling someone else is an Approval.
 */
const CALENDAR_INVITES = new Set(["calendar__create_event", "calendar__update_event"]);

export function invitesOthers(call: {
	name: string;
	arguments: Record<string, unknown>;
}): boolean {
	if (!CALENDAR_INVITES.has(call.name)) return false;
	const value = call.arguments.attendeeEmails ?? call.arguments.attendees;
	if (typeof value === "string") return value.trim().length > 0;
	if (Array.isArray(value)) return value.length > 0;
	return false;
}

/**
 * Whether a task tool call moves a task to a terminal state (`done` or
 * `canceled`). The model may move a task among open/waiting/ready_for_review
 * on its own, but closing it needs the Owner's Approval so the KPI cannot be
 * driven to zero by self-report. Deleting tasks is not offered at all.
 */
export function closesTask(call: {
	name: string;
	arguments: Record<string, unknown>;
}): boolean {
	if (call.name === "close_task") return true;
	if (call.name !== "update_task") return false;
	const status = call.arguments.status;
	return status === "done" || status === "canceled";
}

const GOAL_LABEL_TOOLS = new Set(["gmail__label_thread", "gmail__unlabel_thread"]);

function argumentStrings(value: unknown, out: string[], depth = 0): void {
	if (depth > 4) return;
	if (typeof value === "string") {
		out.push(value);
		return;
	}
	if (Array.isArray(value)) {
		for (const item of value) argumentStrings(item, out, depth + 1);
		return;
	}
	if (value !== null && typeof value === "object") {
		for (const nested of Object.values(value as Record<string, unknown>)) {
			argumentStrings(nested, out, depth + 1);
		}
	}
}

/**
 * Whether a label change could game the Goal's KPI by making Unanswered
 * threads disappear from the count. Touching INBOX or a configured excluded
 * label is an Approval, since the number measures evidence, not labels.
 */
export function mutatesGoalLabels(
	call: { name: string; arguments: Record<string, unknown> },
	config: PisenConfig = DEFAULT_CONFIG,
): boolean {
	if (!GOAL_LABEL_TOOLS.has(call.name)) return false;
	const protectedLabels = new Set(
		["inbox", ...config.unanswered.excludeLabels].map((label) => label.trim().toLowerCase()),
	);
	const values: string[] = [];
	argumentStrings(call.arguments, values);
	return values.some((value) => {
		const normalized = value.trim().toLowerCase();
		if (protectedLabels.has(normalized)) return true;
		return normalized
			.split(/[,;]+/)
			.map((part) => part.trim())
			.some((part) => protectedLabels.has(part));
	});
}

function allowedWatchHost(url: string, config: PisenConfig): boolean {
	if (!Array.isArray(config.watch.allowedHosts) || config.watch.allowedHosts.length === 0) {
		return false;
	}
	let host: string;
	try {
		host = new URL(url).hostname.toLowerCase();
	} catch {
		return false;
	}
	if (host.startsWith("[") && host.endsWith("]")) host = host.slice(1, -1);
	while (host.endsWith(".")) host = host.slice(0, -1);
	return config.watch.allowedHosts.some((allowed) => {
		let value = String(allowed).trim().toLowerCase();
		if (value.startsWith("[") && value.endsWith("]")) value = value.slice(1, -1);
		while (value.endsWith(".")) value = value.slice(0, -1);
		return value.length > 0 && value === host;
	});
}

/**
 * Whether a watch tool call introduces or changes an external URL. Adding a
 * watch or changing its URL is an Approval unless the target host is explicitly
 * trusted in `config.watch.allowedHosts`; interval/condition/enable/remove edits
 * stay ungated. Invalid or missing URLs fail closed.
 */
export function mutatesWatchUrl(
	call: { name: string; arguments: Record<string, unknown> },
	config: PisenConfig = DEFAULT_CONFIG,
): boolean {
	if (call.name === "add_watch") {
		const url = call.arguments.url;
		if (typeof url !== "string" || !url.trim()) return true;
		return !allowedWatchHost(url, config);
	}
	if (call.name === "update_watch") {
		if (!Object.prototype.hasOwnProperty.call(call.arguments, "url")) return false;
		const url = call.arguments.url;
		if (typeof url !== "string" || !url.trim()) return true;
		return !allowedWatchHost(url, config);
	}
	return false;
}

/**
 * Whether a tool call must pass an Approval. Fail closed for MCP tools: only a
 * name we explicitly classified as safe-for-model is exempt, so an unclassified
 * tool cannot be reached from code without the gate. Pisen's own tools have no
 * `__` and carry their own semantics.
 */
export function requiresApproval(qualifiedName: string): boolean {
	if (!qualifiedName.includes("__")) return false;
	return !MODEL_TOOLS.has(qualifiedName);
}

/** The full gate decision for a concrete call: static classification plus arguments. */
export function needsApproval(
	call: {
		name: string;
		arguments: Record<string, unknown>;
	},
	config: PisenConfig = DEFAULT_CONFIG,
): boolean {
	return (
		requiresApproval(call.name) ||
		invitesOthers(call) ||
		mutatesGoalLabels(call, config) ||
		mutatesWatchUrl(call, config) ||
		closesTask(call)
	);
}

export type Exposure = {
	readonly qualifiedName: string;
	readonly offeredToModel: boolean;
	readonly requiresApproval: boolean;
	readonly replay: "safe" | "unsafe";
};

const QUALIFIED = /^[a-z][a-z0-9_-]*$/;

/** How one server tool is registered with pi. Unknown tools are not registered at all. */
export function exposureFor(tool: McpToolInfo): Exposure {
	const qualifiedName = `${tool.server}__${tool.name}`;
	const known = MODEL_TOOLS.has(qualifiedName) || APPROVAL_TOOLS.has(qualifiedName);
	return {
		qualifiedName,
		offeredToModel: MODEL_TOOLS.has(qualifiedName) || MODEL_APPROVAL_TOOLS.has(qualifiedName),
		// A tool nobody classified is assumed dangerous: hiding it from the model
		// must not leave a code path that reaches it without an Approval.
		requiresApproval: requiresApproval(qualifiedName) || !known,
		replay: READ_ONLY_TOOLS.has(qualifiedName) ? "safe" : "unsafe",
	};
}

/**
 * Only classified tools are registered. An MCP server can add tools at any
 * time; a tool we have never classified is not reachable at all rather than
 * reachable from code behind a deferred flag nobody can load.
 */
export function isRegistrableTool(tool: McpToolInfo, exposure: Exposure): boolean {
	if (!QUALIFIED.test(exposure.qualifiedName)) return false;
	const qualifiedName = `${tool.server}__${tool.name}`;
	return MODEL_TOOLS.has(qualifiedName) || APPROVAL_TOOLS.has(qualifiedName);
}

/** Addresses Pisen may mail without an Approval: the Owner, and nobody else. */
export function isOwnerOnly(call: { name: string; arguments: Record<string, unknown> }, config: PisenConfig): boolean {
	if (!/^(gmail__send_message|gmail__reply|gmail__forward)$/.test(call.name)) return false;
	const owner = config.owner.email.trim().toLowerCase();
	const addresses: string[] = [];
	for (const key of ["to", "cc", "bcc"] as const) {
		const value = call.arguments[key];
		if (typeof value === "string") addresses.push(...value.split(","));
		else if (Array.isArray(value)) addresses.push(...value.filter((v): v is string => typeof v === "string"));
	}
	const recipients = addresses.map((address) => address.trim().toLowerCase()).filter(Boolean);
	return recipients.length > 0 && recipients.every((address) => address === owner);
}
