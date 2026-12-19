import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { describe, expect, it } from "vitest";
import { resolveConfig } from "../src/core/config.ts";
import { PisenRuntime } from "../src/core/runtime.ts";
import type { TraceEvent } from "../src/core/trace.ts";
import { scriptedModel, type ScriptedTurn } from "../src/testing/scripted-model.ts";
import { defaultFixtures, FakeGoogle } from "../src/testing/fake-google.ts";

async function openPisen(turns: ScriptedTurn[], sink?: (event: TraceEvent) => void | Promise<void>) {
	const google = new FakeGoogle(defaultFixtures());
	const scripted = scriptedModel(turns);
	const runtime = await PisenRuntime.open({
		config: resolveConfig({
			owner: { name: "Hexx", email: "owner@example.com" },
			model: { id: "scripted-turn" },
		}),
		models: scripted.models,
		storage: new MemoryStorage(),
		sources: [google],
		context: BACKGROUND_CONTEXT,
		...(sink ? { onTrace: sink } : {}),
	});
	return { google, scripted, runtime };
}

describe("structured traces", () => {
	it("records a normal run, its tools, and the unanswered-thread KPI", async () => {
		const events: TraceEvent[] = [];
		const { runtime } = await openPisen(
			[
				{ toolCalls: [{ name: "gmail__search_threads", arguments: { query: "in:inbox" } }] },
				{ text: "1件です。" },
			],
			(event) => {
				events.push(event);
			},
		);
		await runtime.run("digest").then((submission) => submission.wait(BACKGROUND_CONTEXT));

		expect(events.find((event) => event.kind === "run.submitted")).toMatchObject({
			kind: "run.submitted",
			inputKind: "app.motion.digest",
			motion: "digest",
		});
		expect(
			events.some(
				(event) =>
					event.kind === "tool.call" &&
					event.tool === "gmail__search_threads" &&
					event.nested === false,
			),
		).toBe(true);
		expect(
			events.some(
				(event) => event.kind === "tool.result" && event.tool === "gmail__search_threads" && !event.isError,
			),
		).toBe(true);
		expect(events.find((event) => event.kind === "kpi")).toMatchObject({
			kind: "kpi",
			metric: "unanswered_threads",
			value: 1,
		});
		await waitFor(async () =>
			events.some((event) => event.kind === "run.end" && event.reason === "answer")
				? true
				: undefined,
		);
		await runtime.close();
	});

	it("records task KPI counts and ids/statuses without task titles or detail text", async () => {
		const events: TraceEvent[] = [];
		const { runtime } = await openPisen(
			[
				{
					toolCalls: [
						{
							name: "create_task",
							arguments: { title: "TRACE-SECRET-TITLE", detail: "TRACE-SECRET-DETAIL" },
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
								progressNote: "TRACE-SECRET-NOTE",
							},
						},
					],
				},
				{ text: "進めました。" },
			],
			(event) => {
				events.push(event);
			},
		);
		await runtime
			.say("タスクを進めて", { steer: true })
			.then((submission) => submission.wait(BACKGROUND_CONTEXT));
		await waitFor(async () =>
			events.some((event) => event.kind === "run.end") ? true : undefined,
		);

		const openTaskEvents = events.filter(
			(event) => event.kind === "kpi" && event.metric === "open_tasks",
		);
		expect(openTaskEvents.map((event) => (event.kind === "kpi" ? event.value : -1))).toEqual([1, 0]);
		expect(
			events.some(
				(event) =>
					event.kind === "kpi" &&
					event.metric === "ready_for_review_tasks" &&
					event.value === 1 &&
					event.taskId === "task-1" &&
					event.status === "ready_for_review",
			),
		).toBe(true);
		expect(events.some((event) => event.kind === "kpi" && event.metric === "stale_tasks")).toBe(true);
		expect(events.some((event) => event.kind === "kpi" && event.metric === "unanswered_threads")).toBe(false);
		const serialized = JSON.stringify(events);
		expect(serialized).not.toContain("TRACE-SECRET-TITLE");
		expect(serialized).not.toContain("TRACE-SECRET-DETAIL");
		expect(serialized).not.toContain("TRACE-SECRET-NOTE");
		await runtime.close();
	});

	it("records an Approval request, the Owner's answer, and the decision", async () => {
		const events: TraceEvent[] = [];
		const { runtime, google } = await openPisen(
			[
				{ toolCalls: [{ name: "gmail__send_message", arguments: { draftId: "draft-1" } }] },
				{ text: "送りました。" },
			],
			(event) => {
				events.push(event);
			},
		);
		const submission = await runtime.say("送って", { steer: true });
		const approval = await waitFor(async () => (await runtime.pending())[0]);
		expect(events.some((event) => event.kind === "approval.requested")).toBe(true);

		await runtime.approve(approval.taskId, true, "ok");
		await submission.wait(BACKGROUND_CONTEXT);
		expect(google.sent).toHaveLength(1);
		expect(events.some((event) => event.kind === "approval.answer" && event.allow)).toBe(true);
		expect(
			events.some((event) => event.kind === "approval.decided" && event.allow && event.taskId === approval.taskId),
		).toBe(true);
		await runtime.close();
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
