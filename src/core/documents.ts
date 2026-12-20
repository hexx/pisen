import { defineDoc, defineSignal } from "@earendil-works/pi-durable";
import { bool, obj, opt, str } from "@earendil-works/pi-schema";

/** One durable note Pisen keeps about the Owner or about the work. */
export type MemoryItem = { id: string; text: string; at: number };

/** What Pisen carries between runs. `owner` is about the person, `pisen` is about the work. */
export type MemoryState = { owner: MemoryItem[]; pisen: MemoryItem[] };

type LegacyMemory = {
	owner?: string[] | MemoryItem[];
	pisen?: string[] | MemoryItem[];
	muse?: string[] | MemoryItem[];
};

export const MemoryDoc = defineDoc<MemoryState>({
	kind: "app.memory",
	version: 3,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({ owner: [], pisen: [] }),
	migrate: (value, fromVersion) => {
		if (fromVersion >= 3) return value as unknown as MemoryState;
		const legacy = value as LegacyMemory;
		const upgrade = (items: string[] | MemoryItem[] | undefined, prefix: string): MemoryItem[] =>
			(items ?? []).map((item, index) =>
				typeof item === "string"
					? { id: `${prefix}-${index + 1}`, text: item, at: 0 }
					: item,
			);
		return {
			owner: upgrade(legacy.owner, "owner"),
			pisen: upgrade(legacy.pisen ?? legacy.muse, "pisen"),
		};
	},
	checkpointWhen: () => false,
});

/** The kill switch. Checked before every tool call, so halting takes effect on the next call. */
export type ControlState = { halted: boolean; reason: string | null; since: number | null };

export const ControlDoc = defineDoc<ControlState>({
	kind: "app.control",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({ halted: false, reason: null, since: null }),
	checkpointWhen: () => false,
});

/** Today's spend of the tool-call budget, reset when the Owner's date rolls over. */
export type BudgetState = { day: string; calls: number };

export const BudgetDoc = defineDoc<BudgetState>({
	kind: "app.budget",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({ day: "", calls: 0 }),
	checkpointWhen: () => false,
});

/**
 * Drafts created today. `limits.draftsPerSweep` is enforced through this, because
 * a prompt that says "at most ten" is a suggestion a loop can ignore.
 */
export type DraftsState = { day: string; count: number };

export const DraftsDoc = defineDoc<DraftsState>({
	kind: "app.drafts",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({ day: "", count: 0 }),
	checkpointWhen: () => false,
});

/** Full text of tool outputs too large to keep inline in the conversation. */
export type OffloadedOutput = { id: string; tool: string; at: number; text: string };
export type ToolOutputState = { items: OffloadedOutput[] };

export const ToolOutputDoc = defineDoc<ToolOutputState>({
	kind: "app.tool-output",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({ items: [] }),
	checkpointWhen: () => false,
});


/** One observed sample of the Goal's KPI: tasks (primary) and unanswered threads (secondary). */
export type GoalKpiSample = {
	date: string;
	at: number;
	unansweredThreads?: number;
	openTasks?: number;
	staleTasks?: number;
	readyForReviewTasks?: number;
};

/** One Draft Pisen created, tracked so Dreaming can compare it with what the Owner sent. */
export type DraftSnapshot = {
	draftId: string;
	threadId?: string;
	to: string;
	subject: string;
	body: string;
	createdAt: number;
	status: "drafted" | "reviewed";
};

/** Observed progress toward the Goal and the Drafts waiting for Dreaming to review. */
export type GoalState = {
	kpiHistory: GoalKpiSample[];
	drafts: DraftSnapshot[];
};

export const GoalDoc = defineDoc<GoalState>({
	kind: "app.goal",
	version: 2,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({ kpiHistory: [], drafts: [] }),
	migrate: (value, fromVersion) => {
		if (fromVersion >= 2) return value as unknown as GoalState;
		const legacy = (value ?? {}) as Partial<GoalState>;
		return {
			kpiHistory: Array.isArray(legacy.kpiHistory) ? legacy.kpiHistory : [],
			drafts: Array.isArray(legacy.drafts) ? legacy.drafts : [],
		};
	},
	checkpointWhen: () => false,
});

/** The five states of an Owner request task. Terminal states need the Owner's Approval. */
export type TaskStatus = "open" | "waiting" | "ready_for_review" | "done" | "canceled";

/** Where a task came from: the Owner directly, or Pisen picking up a request. */
export type TaskSource = "owner" | "pisen";

/** One Owner request Pisen is responsible for finishing. */
export type TaskItem = {
	id: string;
	title: string;
	detail: string;
	status: TaskStatus;
	source: TaskSource;
	dueAt?: number;
	createdAt: number;
	updatedAt: number;
	lastProgressNote?: string;
	relatedThreadId?: string;
	relatedDraftId?: string;
};

/** Bounded task register. Active tasks are capped by config.tasks.maxOpen; terminal history by 30. */
export type TasksState = { items: TaskItem[] };

export const TasksDoc = defineDoc<TasksState>({
	kind: "app.tasks",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({ items: [] }),
	migrate: (value, fromVersion) => {
		if (fromVersion >= 1) return value as unknown as TasksState;
		const legacy = (value ?? {}) as Partial<TasksState>;
		return { items: Array.isArray(legacy.items) ? legacy.items : [] };
	},
	checkpointWhen: () => false,
});

/** One non-blocking self-schedule: a note Pisen asked to receive again at an epoch time. */
export type Followup = {
	id: string;
	at: number;
	note: string;
	createdAt: number;
};

export type FollowupsState = {
	items: Followup[];
	/** Local day (`YYYY-MM-DD`) whose automatic follow-up budget `fired` is counted against. */
	day: string;
	/** Follow-up runs already submitted on `day`; bounded by `limits.followupsPerDay`. */
	fired: number;
};

/** Pending self-schedules, kept as a document so the host can arm one wake for the earliest one. */
export const FollowupsDoc = defineDoc<FollowupsState>({
	kind: "app.followups",
	version: 2,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({ items: [], day: "", fired: 0 }),
	migrate: (value, fromVersion) => {
		if (fromVersion >= 2) return value as unknown as FollowupsState;
		const legacy = (value ?? {}) as Partial<FollowupsState>;
		return {
			items: Array.isArray(legacy.items) ? legacy.items : [],
			day: typeof legacy.day === "string" ? legacy.day : "",
			fired: typeof legacy.fired === "number" ? legacy.fired : 0,
		};
	},
	checkpointWhen: () => false,
});

/** One prompt-driven web/RSS watch target and its last safe-fetch baseline. */
export type WatchEntry = {
	id: string;
	name: string;
	url: string;
	kind: "auto" | "rss" | "html";
	intervalMinutes: number;
	/** Natural-language condition describing which changes to notify and how to summarize them. */
	condition: string;
	enabled: boolean;
	createdAt: number;
	nextCheckAt: number;
	lastCheckedAt?: number;
	initialized: boolean;
	etag?: string;
	lastModified?: string;
	seenItems?: Array<{ id: string; fingerprint: string; title: string }>;
	lastHash?: string;
	lastExcerpt?: string;
	consecutiveErrors: number;
	lastError?: string;
};

export type WatchesState = { items: WatchEntry[] };

/** Registered web sites and RSS/Atom feeds. Baseline state lives here, not in the transcript. */
export const WatchesDoc = defineDoc<WatchesState>({
	kind: "app.watches",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({ items: [] }),
	checkpointWhen: () => false,
});

/** The Owner's answer to a parked tool call. */
export const ApprovalDecision = defineSignal({
	name: "app.approval",
	version: 1,
	schema: obj({ allow: bool(), note: opt(str()) }),
});

/** The kinds of input Pisen receives, recorded on the entry so a run's origin survives compaction. */
export type InputKind =
	| "app.motion.digest"
	| "app.motion.sweep"
	| "app.motion.briefing"
	| "app.motion.dreaming"
	| "app.motion.watch"
	| "app.human.steer"
	| "app.human.say"
	| "app.human.approval"
	| "app.followup"
	| "app.event";
