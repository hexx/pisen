import { todayIn, type PisenConfig } from "./config.ts";
import type { GoalKpiSample, GoalState, TaskItem, TaskSource, TaskStatus } from "./documents.ts";
import { emitTrace, type TraceSink } from "./trace.ts";

/** Newest KPI samples kept in GoalDoc. */
export const GOAL_KPI_KEEP = 30;
/** Terminal task history kept after completion or cancellation. */
export const TASK_HISTORY_KEEP = 30;
export const TASK_TITLE_MAX_CHARS = 200;
export const TASK_DETAIL_MAX_CHARS = 2_000;
export const TASK_PROGRESS_NOTE_MAX_CHARS = 500;

export const TASK_STATUSES: readonly TaskStatus[] = [
	"open",
	"waiting",
	"ready_for_review",
	"done",
	"canceled",
];

export type TaskKpi = {
	openTasks: number;
	staleTasks: number;
	readyForReviewTasks: number;
};

export class TaskInputError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "TaskInputError";
	}
}

export class TaskLimitError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "TaskLimitError";
	}
}

export function isTaskStatus(value: unknown): value is TaskStatus {
	return typeof value === "string" && (TASK_STATUSES as readonly string[]).includes(value);
}

export function isTerminalTaskStatus(status: TaskStatus): boolean {
	return status === "done" || status === "canceled";
}

/** `open_tasks` counts tasks still being worked on (open or waiting), not review-pending ones. */
export function isOpenTaskStatus(status: TaskStatus): boolean {
	return status === "open" || status === "waiting";
}

export function isActiveTaskStatus(status: TaskStatus): boolean {
	return !isTerminalTaskStatus(status);
}

function cap(value: string, max: number): string {
	return value.length > max ? value.slice(0, max) : value;
}

export function oneLineTaskText(value: string, max: number): string {
	const compact = value.replace(/\s+/g, " ").trim();
	return compact.length > max ? `${compact.slice(0, max)}…` : compact;
}

function validDueMs(value: number): boolean {
	return Number.isFinite(value) && Number.isFinite(new Date(value).getTime());
}

/** Parse a due date supplied as ISO text or epoch milliseconds. */
export function parseTaskDueAt(
	value: unknown,
): { ok: true; dueAt: number | undefined } | { ok: false } {
	if (value === undefined || value === null) return { ok: true, dueAt: undefined };
	if (typeof value === "number") {
		return validDueMs(value) ? { ok: true, dueAt: value } : { ok: false };
	}
	if (typeof value === "string") {
		const trimmed = value.trim();
		if (!trimmed) return { ok: true, dueAt: undefined };
		const asNumber = Number(trimmed);
		if (Number.isFinite(asNumber) && /^\d+(?:\.\d+)?$/.test(trimmed)) {
			return validDueMs(asNumber) ? { ok: true, dueAt: asNumber } : { ok: false };
		}
		const parsed = Date.parse(trimmed);
		return validDueMs(parsed) ? { ok: true, dueAt: parsed } : { ok: false };
	}
	return { ok: false };
}

export function normalizeTaskTitle(title: string): string {
	return title.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();
}

/**
 * The deterministic task KPI. `open_tasks` counts open/waiting tasks;
 * `ready_for_review_tasks` is separated so a ball in the Owner's court is not
 * hidden inside open work; `stale_tasks` counts open/waiting tasks past due or
 * with no update for `config.tasks.staleHours`.
 */
export function computeTaskKpi(
	items: readonly TaskItem[],
	config: PisenConfig,
	now: number,
): TaskKpi {
	const staleMs = config.tasks.staleHours * 3_600_000;
	let openTasks = 0;
	let staleTasks = 0;
	let readyForReviewTasks = 0;
	for (const item of items) {
		if (item.status === "ready_for_review") {
			readyForReviewTasks += 1;
			continue;
		}
		if (!isOpenTaskStatus(item.status)) continue;
		openTasks += 1;
		const overdue = item.dueAt !== undefined && item.dueAt < now;
		const noProgress = now - item.updatedAt >= staleMs;
		if (overdue || noProgress) staleTasks += 1;
	}
	return { openTasks, staleTasks, readyForReviewTasks };
}

/** Drop the oldest terminal tasks so completed/canceled history stays bounded. */
export function trimTaskHistory(items: TaskItem[], keep: number = TASK_HISTORY_KEEP): void {
	const terminal = items.filter((item) => isTerminalTaskStatus(item.status));
	if (terminal.length <= keep) return;
	const remove = new Set(
		[...terminal]
			.sort((a, b) => a.updatedAt - b.updatedAt)
			.slice(0, terminal.length - keep)
			.map((item) => item.id),
	);
	const kept = items.filter((item) => !remove.has(item.id));
	items.splice(0, items.length, ...kept);
}

/** Deterministic ids (`task-1`, `task-2`, ...) make scripted evals and tests readable. */
export function nextTaskId(items: readonly TaskItem[]): string {
	let max = 0;
	for (const item of items) {
		const match = /^task-(\d+)$/.exec(item.id);
		if (match) max = Math.max(max, Number(match[1]));
	}
	let next = max + 1;
	const existing = new Set(items.map((item) => item.id));
	while (existing.has(`task-${next}`)) next += 1;
	return `task-${next}`;
}

export type CreateTaskInput = {
	title: string;
	detail?: string;
	source?: TaskSource;
	dueAt?: number | string;
	relatedThreadId?: string;
	relatedDraftId?: string;
};

export type CreateTaskOutcome =
	| { kind: "created"; task: TaskItem }
	| { kind: "duplicate"; task: TaskItem }
	| { kind: "full" }
	| { kind: "invalid"; message: string };

export type CreateTaskDraft = Omit<CreateTaskInput, "dueAt"> & { dueAt?: number };

export function createTaskIn(
	items: TaskItem[],
	input: CreateTaskDraft,
	config: PisenConfig,
	now: number,
): CreateTaskOutcome {
	const title = cap(input.title.replace(/\s+/g, " ").trim(), TASK_TITLE_MAX_CHARS);
	if (!title) return { kind: "invalid", message: "title が空です。" };
	const normalized = normalizeTaskTitle(title);
	const active = items.filter((item) => isActiveTaskStatus(item.status));
	const duplicate = active.find((item) => normalizeTaskTitle(item.title) === normalized);
	if (duplicate) return { kind: "duplicate", task: { ...duplicate } };
	if (active.length >= config.tasks.maxOpen) return { kind: "full" };
	const detail = cap((input.detail ?? "").trim(), TASK_DETAIL_MAX_CHARS);
	const task: TaskItem = {
		id: nextTaskId(items),
		title,
		detail,
		status: "open",
		source: input.source ?? "pisen",
		...(input.dueAt !== undefined ? { dueAt: input.dueAt } : {}),
		createdAt: now,
		updatedAt: now,
		...(input.relatedThreadId ? { relatedThreadId: cap(input.relatedThreadId.trim(), 200) } : {}),
		...(input.relatedDraftId ? { relatedDraftId: cap(input.relatedDraftId.trim(), 200) } : {}),
	};
	items.push(task);
	trimTaskHistory(items);
	return { kind: "created", task: { ...task } };
}

export type UpdateTaskPatch = {
	status?: TaskStatus;
	progressNote?: string;
	title?: string;
	detail?: string;
	dueAt?: number | null;
};

export type UpdateTaskOutcome =
	| { kind: "missing" }
	| { kind: "invalid"; message: string }
	| { kind: "updated"; task: TaskItem; previousStatus: TaskStatus; changed: boolean };

export function updateTaskIn(
	items: TaskItem[],
	id: string,
	patch: UpdateTaskPatch,
	now: number,
	maxOpen: number = Number.POSITIVE_INFINITY,
): UpdateTaskOutcome {
	const item = items.find((entry) => entry.id === id);
	if (!item) return { kind: "missing" };
	if (
		patch.status !== undefined &&
		patch.status !== item.status &&
		isTerminalTaskStatus(item.status) &&
		isActiveTaskStatus(patch.status)
	) {
		const activeCount = items.filter(
			(entry) => entry.id !== item.id && isActiveTaskStatus(entry.status),
		).length;
		if (activeCount >= maxOpen) {
			return {
				kind: "invalid",
				message: `未完了タスクが上限（${maxOpen}件）です。`,
			};
		}
	}
	let changed = false;
	const previousStatus = item.status;
	if (patch.title !== undefined) {
		const title = cap(patch.title.replace(/\s+/g, " ").trim(), TASK_TITLE_MAX_CHARS);
		if (!title) return { kind: "invalid", message: "title が空です。" };
		if (title !== item.title) {
			item.title = title;
			changed = true;
		}
	}
	if (patch.detail !== undefined) {
		const detail = cap(patch.detail.trim(), TASK_DETAIL_MAX_CHARS);
		if (detail !== item.detail) {
			item.detail = detail;
			changed = true;
		}
	}
	if (patch.status !== undefined && patch.status !== item.status) {
		item.status = patch.status;
		changed = true;
	}
	if (patch.progressNote !== undefined) {
		const note = cap(patch.progressNote.trim(), TASK_PROGRESS_NOTE_MAX_CHARS);
		if (note) {
			if (item.lastProgressNote !== note) {
				item.lastProgressNote = note;
				changed = true;
			}
		} else if (item.lastProgressNote !== undefined) {
			delete item.lastProgressNote;
			changed = true;
		}
	}
	if (patch.dueAt !== undefined) {
		const next = patch.dueAt === null ? undefined : patch.dueAt;
		if (next !== item.dueAt) {
			if (next === undefined) delete item.dueAt;
			else item.dueAt = next;
			changed = true;
		}
	}
	if (changed) item.updatedAt = now;
	if (isTerminalTaskStatus(item.status)) trimTaskHistory(items);
	return { kind: "updated", task: { ...item }, previousStatus, changed };
}

/** Append one task KPI sample to GoalDoc's bounded history, preserving the latest mail KPI. */
export function appendTaskKpiSample(
	goal: GoalState,
	kpi: TaskKpi,
	config: PisenConfig,
	at: number,
): GoalKpiSample {
	const latestUnanswered = [...goal.kpiHistory]
		.reverse()
		.find((sample) => typeof sample.unansweredThreads === "number")?.unansweredThreads;
	const sample: GoalKpiSample = {
		date: todayIn(config.timezone, at),
		at,
		...kpi,
		...(latestUnanswered !== undefined ? { unansweredThreads: latestUnanswered } : {}),
	};
	goal.kpiHistory.push(sample);
	while (goal.kpiHistory.length > GOAL_KPI_KEEP) goal.kpiHistory.shift();
	return sample;
}

/** Trace only counts, task ids, and statuses — never task titles or detail text. */
export async function emitTaskKpiTrace(
	sink: TraceSink | undefined,
	at: number,
	kpi: TaskKpi,
	tool: string,
	task?: { id: string; status: TaskStatus },
): Promise<void> {
	if (!sink) return;
	const metrics = [
		["open_tasks", kpi.openTasks],
		["stale_tasks", kpi.staleTasks],
		["ready_for_review_tasks", kpi.readyForReviewTasks],
	] as const;
	for (const [metric, value] of metrics) {
		await emitTrace(sink, {
			at,
			kind: "kpi",
			metric,
			value,
			tool,
			...(task ? { taskId: task.id, status: task.status } : {}),
		});
	}
}
