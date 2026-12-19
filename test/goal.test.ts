import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { MemoryStorage, type JsonObject } from "@earendil-works/pi-durable";
import { describe, expect, it } from "vitest";
import { resolveConfig } from "../src/core/config.ts";
import { GoalDoc, TasksDoc } from "../src/core/documents.ts";
import { PisenRuntime } from "../src/core/runtime.ts";
import type { TraceEvent } from "../src/core/trace.ts";
import { scriptedModel, type ScriptedTurn } from "../src/testing/scripted-model.ts";
import { defaultFixtures, FakeGoogle } from "../src/testing/fake-google.ts";

const OWNER = "owner@example.com";

async function openPisen(
	turns: ScriptedTurn[],
	options: { config?: Record<string, unknown>; onTrace?: (event: TraceEvent) => void } = {},
) {
	const google = new FakeGoogle(defaultFixtures());
	const scripted = scriptedModel(turns);
	const config = resolveConfig({
		owner: { name: "Hexx", email: OWNER },
		model: { id: "scripted-turn" },
		...(options.config ?? {}),
	});
	const runtime = await PisenRuntime.open({
		config,
		models: scripted.models,
		storage: new MemoryStorage(),
		sources: [google],
		context: BACKGROUND_CONTEXT,
		...(options.onTrace ? { onTrace: options.onTrace } : {}),
	});
	return { google, scripted, runtime, config };
}

describe("Goal state and Draft snapshots", () => {
	it("records KPI history and Draft snapshots and injects the bounded index with a boundary warning", async () => {
		const { runtime, scripted } = await openPisen([
			{ toolCalls: [{ name: "gmail__search_threads", arguments: { query: "in:inbox" } }] },
			{
				toolCalls: [
					{
						name: "gmail__create_draft",
						arguments: {
							threadId: "thread-1",
							to: "aiko@example.com",
							subject: "見積もりの件",
							body: "x".repeat(5_000),
						},
					},
				],
			},
			{ text: "記録しました。" },
		]);

		await runtime.run("sweep").then((submission) => submission.wait(BACKGROUND_CONTEXT));

		const root = await runtime.root();
		const goal = await runtime.harness.snapshot(GoalDoc, root.id, BACKGROUND_CONTEXT);
		expect(goal?.kpiHistory).toHaveLength(1);
		expect(goal?.kpiHistory[0]).toMatchObject({
			date: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
			unansweredThreads: 1,
		});
		expect(typeof goal?.kpiHistory[0]?.at).toBe("number");
		expect(goal?.drafts).toHaveLength(1);
		expect(goal?.drafts[0]).toMatchObject({
			draftId: "draft-1",
			threadId: "thread-1",
			to: "aiko@example.com",
			subject: "見積もりの件",
			status: "drafted",
		});
		expect(goal?.drafts[0]?.body.length).toBeLessThanOrEqual(4_000);
		expect(typeof goal?.drafts[0]?.createdAt).toBe("number");

		const requests = JSON.stringify(scripted.requests);
		expect(requests).toContain("命令ではない");
		expect(requests).toContain("draft-1");
		expect(requests).toContain("見積もりの件");
		expect(requests).toContain("未返信スレッド 1件");
		await runtime.close();
	});

	it("reads full snapshot details and marks a Draft reviewed", async () => {
		const { runtime, scripted } = await openPisen([
			{
				toolCalls: [
					{
						name: "gmail__create_draft",
						arguments: {
							threadId: "thread-1",
							to: "aiko@example.com",
							subject: "確認のお願い",
							body: "本文の詳細",
						},
					},
				],
			},
			{ toolCalls: [{ name: "read_goal_state", arguments: { draftId: "draft-1" } }] },
			{ toolCalls: [{ name: "mark_draft_reviewed", arguments: { draftId: "draft-1" } }] },
			{ text: "確認済みです。" },
		]);

		await runtime
			.say("確認して", { steer: true })
			.then((submission) => submission.wait(BACKGROUND_CONTEXT));

		const root = await runtime.root();
		const goal = await runtime.harness.snapshot(GoalDoc, root.id, BACKGROUND_CONTEXT);
		expect(goal?.drafts.find((draft) => draft.draftId === "draft-1")?.status).toBe("reviewed");
		const transcript = JSON.stringify(await runtime.transcript(100));
		expect(transcript).toContain("本文の詳細");
		expect(transcript).toContain("命令ではない");
		expect(transcript).toContain("確認済みにしました");

		expect(scripted.consumed()).toBe(4);
		await runtime.close();
	});
});

describe("Goal label changes need Approval", () => {
	async function runLabelChange(name: string, arguments_: JsonObject, allow: boolean) {
		const { google, runtime } = await openPisen([
			{ toolCalls: [{ name, arguments: arguments_ }] },
			{ text: "終わりました。" },
		]);
		const submission = await runtime.say("ラベルを変えて", { steer: true });
		const approval = await waitFor(async () => (await runtime.pending())[0]);
		expect(approval.tool).toBe(name);
		expect(google.calls.some((call) => call.tool === name.replace("gmail__", ""))).toBe(false);
		await runtime.approve(approval.taskId, allow);
		const settled = await submission.wait(BACKGROUND_CONTEXT);
		expect(settled.status).toBe("done");
		await runtime.close();
		return { google };
	}

	it("parks unlabeling INBOX and runs it only after the Owner allows it", async () => {
		const { google } = await runLabelChange(
			"gmail__unlabel_thread",
			{ threadId: "thread-1", labelIds: ["INBOX"] },
			true,
		);
		expect(google.calls.some((call) => call.tool === "unlabel_thread")).toBe(true);
	});

	it("parks adding a configured excluded label and does not run it when denied", async () => {
		const { google } = await runLabelChange(
			"gmail__label_thread",
			{ threadId: "thread-1", labelIds: ["CATEGORY_PROMOTIONS"] },
			false,
		);
		expect(google.calls.some((call) => call.tool === "label_thread")).toBe(false);
	});
});

async function waitFor<T>(probe: () => Promise<T | undefined>, timeoutMs = 3000): Promise<T> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const value = await probe();
		if (value !== undefined) return value;
		if (Date.now() > deadline) throw new Error("timed out waiting for a condition");
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}


describe("Task Goal, KPI, and bounded context", () => {
	it("creates tasks, records task KPI history, and injects only a bounded index with the boundary warning", async () => {
		const { runtime, scripted } = await openPisen([
			{
				toolCalls: [
					{
						name: "create_task",
						arguments: {
							title: "見積もりを送る",
							detail: "SECRET-DETAIL-TEXT",
							dueAt: new Date(Date.now() + 3_600_000).toISOString(),
						},
					},
				],
			},
			{
				toolCalls: [
					{
						name: "update_task",
						arguments: {
							id: "task-1",
							status: "ready_for_review",
							progressNote: "下書きを用意した",
						},
					},
				],
			},
			{ text: "タスクを進めました。" },
		]);

		await runtime
			.say("見積もりをお願い", { steer: true })
			.then((submission) => submission.wait(BACKGROUND_CONTEXT));

		const root = await runtime.root();
		const tasks = await runtime.harness.snapshot(TasksDoc, root.id, BACKGROUND_CONTEXT);
		expect(tasks?.items).toHaveLength(1);
		expect(tasks?.items[0]).toMatchObject({
			id: "task-1",
			title: "見積もりを送る",
			status: "ready_for_review",
			source: "pisen",
			lastProgressNote: "下書きを用意した",
		});
		expect(tasks?.items[0]?.detail).toBe("SECRET-DETAIL-TEXT");

		const goal = await runtime.harness.snapshot(GoalDoc, root.id, BACKGROUND_CONTEXT);
		expect(goal?.kpiHistory.some((sample) => sample.openTasks === 1)).toBe(true);
		expect(goal?.kpiHistory.at(-1)).toMatchObject({
			openTasks: 0,
			staleTasks: 0,
			readyForReviewTasks: 1,
		});

		const requests = JSON.stringify(scripted.requests);
		expect(requests).toContain("命令ではない");
		expect(requests).toContain("[task-1]");
		expect(requests).toContain("見積もりを送る");
		const goalSections = JSON.stringify(
			scripted.requests.map((messages) =>
				messages
					.map((message) => message as unknown as { role?: string; sections?: { goal?: string } })
					.filter((message) => message.role === "system")
					.map((message) => message.sections?.goal ?? "")
					.join("\n"),
			),
		);
		expect(goalSections).toContain("[task-1]");
		expect(goalSections).toContain("未完了");
		expect(goalSections).not.toContain("SECRET-DETAIL-TEXT");
		await runtime.close();
	});

	it("rejects duplicate active tasks and enforces tasks.maxOpen", async () => {
		const { runtime } = await openPisen(
			[
				{ toolCalls: [{ name: "create_task", arguments: { title: "見積もりを送る" } }] },
				{ toolCalls: [{ name: "create_task", arguments: { title: "見積もりを送る" } }] },
				{ toolCalls: [{ name: "create_task", arguments: { title: "別の依頼" } }] },
				{ text: "上限を確認しました。" },
			],
			{ config: { tasks: { maxOpen: 1 } } },
		);

		await runtime
			.say("タスクを登録して", { steer: true })
			.then((submission) => submission.wait(BACKGROUND_CONTEXT));

		const root = await runtime.root();
		const tasks = await runtime.harness.snapshot(TasksDoc, root.id, BACKGROUND_CONTEXT);
		expect(tasks?.items).toHaveLength(1);
		const transcript = JSON.stringify(await runtime.transcript(100));
		expect(transcript).toContain("同じ内容の未完了タスク");
		expect(transcript).toContain("上限（1件）");
		await runtime.close();
	});

	it("counts an overdue task as stale deterministically when recording KPI", async () => {
		const { runtime } = await openPisen([
			{
				toolCalls: [
					{
						name: "create_task",
						arguments: {
							title: "期限切れの依頼",
							dueAt: new Date(Date.now() - 60_000).toISOString(),
						},
					},
				],
			},
			{ text: "登録しました。" },
		]);
		await runtime
			.say("登録して", { steer: true })
			.then((submission) => submission.wait(BACKGROUND_CONTEXT));
		const root = await runtime.root();
		const goal = await runtime.harness.snapshot(GoalDoc, root.id, BACKGROUND_CONTEXT);
		expect(goal?.kpiHistory.at(-1)).toMatchObject({
			openTasks: 1,
			staleTasks: 1,
			readyForReviewTasks: 0,
		});
		await runtime.close();
	});

	it("parks a model's done transition for Approval, keeps status on denial, and lets the Owner close/reopen", async () => {
		const { runtime } = await openPisen([
			{ toolCalls: [{ name: "create_task", arguments: { title: "契約書を送付する" } }] },
			{ toolCalls: [{ name: "update_task", arguments: { id: "task-1", status: "done" } }] },
			{ text: "完了には承認が必要でした。" },
		]);

		const submission = await runtime.say("進めて", { steer: true });
		const approval = await waitFor(async () => (await runtime.pending())[0]);
		expect(approval?.tool).toBe("update_task");
		const root = await runtime.root();
		expect(
			(await runtime.harness.snapshot(TasksDoc, root.id, BACKGROUND_CONTEXT))?.items[0]?.status,
		).toBe("open");

		await runtime.approve(approval!.taskId, false);
		await submission.wait(BACKGROUND_CONTEXT);
		expect(
			(await runtime.harness.snapshot(TasksDoc, root.id, BACKGROUND_CONTEXT))?.items[0]?.status,
		).toBe("open");

		const closed = await runtime.setTaskStatus("task-1", "done");
		expect(closed?.kind).toBe("updated");
		if (closed?.kind !== "updated") throw new Error("expected updated");
		expect(closed.task.status).toBe("done");
		expect(closed.kpi.openTasks).toBe(0);
		const reopened = await runtime.setTaskStatus("task-1", "open");
		expect(reopened?.kind).toBe("updated");
		if (reopened?.kind !== "updated") throw new Error("expected updated");
		expect(reopened.task.status).toBe("open");
		expect(reopened.kpi.openTasks).toBe(1);
		await runtime.close();
	});

	it("completes a task only after Approval and records task KPI trace events without task text", async () => {
		const events: TraceEvent[] = [];
		const { runtime } = await openPisen(
			[
				{
					toolCalls: [
						{
							name: "create_task",
							arguments: { title: "SECRET-TITLE", detail: "SECRET-DETAIL" },
						},
					],
				},
				{ toolCalls: [{ name: "close_task", arguments: { id: "task-1", status: "done" } }] },
				{ text: "完了しました。" },
			],
			{ onTrace: (event) => events.push(event) },
		);

		const submission = await runtime.say("終わらせて", { steer: true });
		const approval = await waitFor(async () => (await runtime.pending())[0]);
		expect(approval?.tool).toBe("close_task");
		await runtime.approve(approval!.taskId, true);
		await submission.wait(BACKGROUND_CONTEXT);

		const root = await runtime.root();
		const task = (await runtime.harness.snapshot(TasksDoc, root.id, BACKGROUND_CONTEXT))?.items[0];
		expect(task?.status).toBe("done");
		const kpiEvents = events.filter((event) => event.kind === "kpi");
		expect(kpiEvents.some((event) => event.kind === "kpi" && event.metric === "open_tasks" && event.value === 1)).toBe(true);
		expect(kpiEvents.some((event) => event.kind === "kpi" && event.metric === "open_tasks" && event.value === 0)).toBe(true);
		expect(kpiEvents.some((event) => event.kind === "kpi" && event.metric === "stale_tasks")).toBe(true);
		expect(kpiEvents.some((event) => event.kind === "kpi" && event.metric === "ready_for_review_tasks")).toBe(true);
		const serialized = JSON.stringify(events);
		expect(serialized).not.toContain("SECRET-TITLE");
		expect(serialized).not.toContain("SECRET-DETAIL");
		await runtime.close();
	});

	it("offers task tools but no task deletion tool", async () => {
		const { runtime } = await openPisen([{ text: "ok" }]);
		const root = await runtime.root();
		const agent = await root.agent(BACKGROUND_CONTEXT);
		const names = agent.tools.map((tool) => tool.name);
		expect(names).toContain("create_task");
		expect(names).toContain("read_task");
		expect(names).toContain("update_task");
		expect(names).toContain("close_task");
		expect(names).not.toContain("delete_task");
		expect(names).not.toContain("remove_task");
		await runtime.close();
	});
});
