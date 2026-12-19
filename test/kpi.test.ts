import { describe, expect, it } from "vitest";
import { resolveConfig } from "../src/core/config.ts";
import type { TaskItem } from "../src/core/documents.ts";
import { countUnansweredThreads, isGoalKpiQuery } from "../src/core/kpi.ts";
import { motionPrompt, unansweredQuery } from "../src/core/motions.ts";
import { computeTaskKpi, createTaskIn, parseTaskDueAt, trimTaskHistory, updateTaskIn } from "../src/core/tasks.ts";

const config = resolveConfig({ owner: { name: "Hexx", email: "owner@example.com" } });
const now = Date.UTC(2026, 11, 13, 0, 0, 0);

describe("the unanswered-thread KPI", () => {
	it("returns undefined instead of zero for an unrecognized MCP thread shape", () => {
		expect(
			countUnansweredThreads(
				[
					{ id: "thread-1", subject: "hello", snippet: "something" },
					{ id: "thread-2", messages: [{ id: "m1" }] },
				],
				config,
				now,
			),
		).toBeUndefined();
	});

	it("counts zero when the search explicitly returned no threads", () => {
		expect(countUnansweredThreads([], config, now)).toBe(0);
	});

	it("counts a recognizable unanswered thread and ignores excluded labels", () => {
		const threads = [
			{
				id: "thread-1",
				from: "aiko@example.com",
				labels: ["INBOX"],
				ageHours: 30,
				lastMessageFromMe: false,
			},
			{
				id: "thread-2",
				from: "news@example.com",
				labels: ["INBOX", "CATEGORY_PROMOTIONS"],
				ageHours: 50,
				lastMessageFromMe: false,
			},
		];
		expect(countUnansweredThreads(threads, config, now)).toBe(1);
	});

	it("still recognizes a thread with only labels as a judged zero, not an unknown shape", () => {
		expect(countUnansweredThreads([{ id: "thread-1", labels: ["CATEGORY_PROMOTIONS"] }], config, now)).toBe(0);
	});

	it("treats only the inbox-wide unanswered search as Goal KPI evidence", () => {
		expect(isGoalKpiQuery(unansweredQuery(config))).toBe(true);
		expect(isGoalKpiQuery("in:inbox")).toBe(true);
		expect(isGoalKpiQuery("from:aiko@example.com")).toBe(false);
		expect(isGoalKpiQuery("in:inbox from:aiko@example.com")).toBe(false);
		expect(isGoalKpiQuery("in:inbox {from:aiko@example.com}")).toBe(false);
		expect(isGoalKpiQuery("in:inbox (subject:foo)")).toBe(false);
	});
});

describe("Motion prompts", () => {
	it("searches threads without -from:me and tells the model to check the newest sender", () => {
		const query = unansweredQuery(config);
		expect(query).not.toContain("-from:me");
		expect(query).toContain("in:inbox");
		const digest = motionPrompt("digest", config, now);
		const sweep = motionPrompt("sweep", config, now);
		for (const prompt of [digest, sweep]) {
			expect(prompt).toContain("最新メッセージが相手からのものか");
			expect(query).not.toContain("-from:me");
		}
	});

	it("guides autonomous schedule_followup use and Goal-oriented Dreaming", () => {
		const digest = motionPrompt("digest", config, now);
		expect(digest).toContain("schedule_followup");
		expect(digest).toContain("開始30分前");
		expect(digest).toContain("briefing");
		expect(digest).toContain("重複");
		const sweeping = motionPrompt("sweep", config, now);
		expect(sweeping).toContain("schedule_followup");
		const dreaming = motionPrompt("dreaming", config, now);
		expect(dreaming).toContain("read_goal_state");
		expect(dreaming).toContain("mark_draft_reviewed");
		expect(dreaming).toContain("gmail__get_thread");
		expect(dreaming).toContain("gmail__get_draft");
		expect(dreaming).toContain("KPI");
	});
});

describe("the task KPI", () => {
	const base = (
		id: string,
		status: TaskItem["status"],
		overrides: Partial<TaskItem> = {},
	): TaskItem => ({
		id,
		title: `task ${id}`,
		detail: "",
		status,
		source: "owner",
		createdAt: now,
		updatedAt: now,
		...overrides,
	});

	it("counts open/waiting tasks, separates ready_for_review, and ignores terminal tasks", () => {
		const items = [
			base("task-1", "open"),
			base("task-2", "waiting"),
			base("task-3", "ready_for_review"),
			base("task-4", "done"),
			base("task-5", "canceled"),
		];
		expect(computeTaskKpi(items, config, now)).toEqual({
			openTasks: 2,
			staleTasks: 0,
			readyForReviewTasks: 1,
		});
	});

	it("counts stale tasks deterministically by dueAt and by config.tasks.staleHours without progress", () => {
		const staleHours = config.tasks.staleHours;
		const items = [
			base("task-1", "open", { dueAt: now - 1 }),
			base("task-2", "waiting", { updatedAt: now - staleHours * 3_600_000 }),
			base("task-3", "open", {
				updatedAt: now - (staleHours + 1) * 3_600_000,
				dueAt: now + 10_000,
			}),
			base("task-4", "open", { updatedAt: now - (staleHours - 1) * 3_600_000 }),
			base("task-5", "ready_for_review", { dueAt: now - 100_000_000 }),
			base("task-6", "done", { updatedAt: now - 100_000_000 }),
		];
		expect(computeTaskKpi(items, config, now)).toEqual({
			openTasks: 4,
			staleTasks: 3,
			readyForReviewTasks: 1,
		});
	});

	it("rejects duplicate active tasks and enforces maxOpen, while pruning old terminal history", () => {
		const small = resolveConfig({ tasks: { maxOpen: 1 } });
		const items: TaskItem[] = [];
		expect(createTaskIn(items, { title: "見積もり", source: "owner" }, small, now).kind).toBe("created");
		expect(createTaskIn(items, { title: "  見積もり  ", source: "owner" }, small, now).kind).toBe("duplicate");
		expect(createTaskIn(items, { title: "別件", source: "owner" }, small, now).kind).toBe("full");

		const done = updateTaskIn(items, items[0]!.id, { status: "done" }, now + 1);
		expect(done.kind).toBe("updated");
		expect(createTaskIn(items, { title: "別件", source: "owner" }, small, now + 2).kind).toBe("created");
		const closed = items.find((item) => item.title === "別件")!;
		// Reopening must also respect maxOpen instead of bypassing the active cap.
		expect(updateTaskIn(items, closed.id, { status: "done" }, now + 3, small.tasks.maxOpen).kind).toBe("updated");
		expect(createTaskIn(items, { title: "三件目", source: "owner" }, small, now + 4).kind).toBe("created");
		const reopenBlocked = updateTaskIn(items, closed.id, { status: "open" }, now + 5, small.tasks.maxOpen);
		expect(reopenBlocked.kind).toBe("invalid");
		expect(parseTaskDueAt(1e20).ok).toBe(false);
		expect(parseTaskDueAt("1e20").ok).toBe(false);

		const history: TaskItem[] = Array.from({ length: 35 }, (_, index) =>
			base(`task-${index + 1}`, "done", { updatedAt: index }),
		);
		trimTaskHistory(history);
		expect(history).toHaveLength(30);
		expect(history.some((item) => item.id === "task-1")).toBe(false);
		expect(history.some((item) => item.id === "task-35")).toBe(true);
	});
});

describe("task-oriented Motion prompts", () => {
	it("tells digest, sweep, briefing, and dreaming about unfinished tasks", () => {
		const digest = motionPrompt("digest", config, now);
		expect(digest).toContain("未完了");
		expect(digest).toContain("滞留");
		expect(digest).toContain("ready_for_review");
		const sweep = motionPrompt("sweep", config, now);
		expect(sweep).toContain("update_task");
		expect(sweep).toContain(String(config.limits.dailyToolCalls));
		expect(sweep).toContain("schedule_followup");
		const briefing = motionPrompt("briefing", config, now);
		expect(briefing).toContain("未完了");
		const dreaming = motionPrompt("dreaming", config, now);
		expect(dreaming).toContain("滞留タスク");
		expect(dreaming).toContain("差し戻され");
		expect(dreaming).toContain("app.human.say");
	});
});
