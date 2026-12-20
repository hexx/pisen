import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { afterEach, describe, expect, it } from "vitest";
import { resolveConfig } from "../src/core/config.ts";
import { PisenRuntime } from "../src/core/runtime.ts";
import { authorized, handleRequest } from "../src/routes.ts";
import { scriptedModel, type ScriptedTurn } from "../src/testing/scripted-model.ts";
import { defaultFixtures, FakeGoogle } from "../src/testing/fake-google.ts";

const OWNER = "owner@example.com";
const TOKEN = "s3cret";
let close: (() => Promise<void>) | undefined;

afterEach(async () => {
	await close?.();
	close = undefined;
});

async function boot(turns: ScriptedTurn[]) {
	const google = new FakeGoogle(defaultFixtures());
	const scripted = scriptedModel(turns);
	const runtime = await PisenRuntime.open({
		config: resolveConfig({
			owner: { name: "Hexx", email: OWNER },
			model: { id: "scripted-turn" },
		}),
		models: scripted.models,
		storage: new MemoryStorage(),
		sources: [google],
		context: BACKGROUND_CONTEXT,
	});
	close = async () => {
		await runtime.close();
	};
	return { runtime, google };
}

function call(
	runtime: PisenRuntime,
	path: string,
	init: RequestInit = {},
	authorization: string | null = `Bearer ${TOKEN}`,
): Promise<Response> {
	const headers = new Headers(init.headers);
	headers.set("host", "pisen.invalid");
	if (authorization) headers.set("authorization", authorization);
	return handleRequest(new Request(`https://pisen.invalid${path}`, { ...init, headers }), runtime, {
		token: TOKEN,
	});
}

describe("the Owner's HTTP surface", () => {
	it("serves the dashboard and a health check without a token, and refuses the API", async () => {
		const { runtime } = await boot([{ text: "ok" }]);
		expect((await call(runtime, "/", {}, null)).status).toBe(200);
		expect((await call(runtime, "/api/health", {}, null)).status).toBe(200);
		const page = await (await call(runtime, "/", {}, null)).text();
		expect(page).toContain("Pisen");
		expect(page).toContain("/api/status");
		expect(page).toContain("/api/tasks");
		expect(page).toContain("タスクとして依頼");

		expect((await call(runtime, "/api/status", {}, null)).status).toBe(401);
		expect((await call(runtime, "/api/status", {}, "Bearer wrong")).status).toBe(401);
		expect((await call(runtime, "/api/status")).status).toBe(200);
	});

	it("reports accumulated token usage from the Session ledger", async () => {
		const { runtime } = await boot([
			{ text: "ok", usage: { input: 100, output: 20, totalTokens: 120 } },
		]);
		const say = await call(runtime, "/api/say", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ text: "こんにちは" }),
		});
		expect(say.status).toBe(202);
		await waitForLines(runtime);
		const status = (await (await call(runtime, "/api/status")).json()) as {
			usageTotalTokens: number;
			usage: { models: Record<string, { totalTokens: number }> };
		};
		expect(status.usageTotalTokens).toBe(120);
		expect(status.usage.models["scripted/scripted-turn"]?.totalTokens).toBe(120);
	});

	it("runs a Motion and shows it in the transcript", async () => {
		const { runtime, google } = await boot([
			{ toolCalls: [{ name: "gmail__search_threads", arguments: { query: "in:inbox" } }] },
			{ toolCalls: [{ name: "send_digest", arguments: { subject: "[Pisen] 今日のダイジェスト", body: "1件あります" } }] },
			{ text: "送りました。" },
		]);

		const accepted = await call(runtime, "/api/motion", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ motion: "digest" }),
		});
		expect(accepted.status).toBe(202);

		const lines = await waitForLines(runtime);
		expect(google.sent).toHaveLength(1);
		expect(lines.some((line) => line.text.includes("送りました"))).toBe(true);
		expect(lines.some((line) => line.role === "system" && line.kind === "app.motion.digest")).toBe(true);
	});

	it("halts on request and refuses every tool call afterwards", async () => {
		const { runtime, google } = await boot([
			{ toolCalls: [{ name: "gmail__search_threads", arguments: { query: "in:inbox" } }] },
			{ text: "止まっています。" },
		]);

		await call(runtime, "/api/halt", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ reason: "テスト" }),
		});
		const status = (await (await call(runtime, "/api/status")).json()) as { halted: boolean };
		expect(status.halted).toBe(true);

		await call(runtime, "/api/motion", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ motion: "sweep" }),
		});
		await waitForLines(runtime);
		expect(google.calls).toHaveLength(0);
	});

	it("refuses a cross-origin or non-JSON write", async () => {
		const { runtime } = await boot([{ text: "ok" }]);
		const crossOrigin = await call(runtime, "/api/halt", {
			method: "POST",
			headers: { "content-type": "application/json", origin: "https://evil.example" },
			body: JSON.stringify({ reason: "csrf" }),
		});
		expect(crossOrigin.status).toBe(403);

		const simpleType = await call(runtime, "/api/halt", {
			method: "POST",
			headers: { "content-type": "text/plain" },
			body: JSON.stringify({ reason: "csrf" }),
		});
		expect(simpleType.status).toBe(415);

		const status = (await (await call(runtime, "/api/status")).json()) as { halted: boolean };
		expect(status.halted).toBe(false);
	});
});

async function waitFor<T>(probe: () => Promise<T | undefined>, timeoutMs = 4000): Promise<T> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const value = await probe();
		if (value !== undefined) return value;
		if (Date.now() > deadline) throw new Error("timed out waiting for a condition");
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}

type Line = { role: string; kind: string; text: string };

async function waitForLines(runtime: PisenRuntime, timeoutMs = 4000): Promise<Line[]> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const body = (await (await call(runtime, "/api/transcript")).json()) as { lines: Line[] };
		const assistant = body.lines.filter((line) => line.role === "pisen");
		const idle = (await (await call(runtime, "/api/status")).json()) as { busy: boolean };
		if (!idle.busy && assistant.length > 0) return body.lines;
		if (Date.now() > deadline) throw new Error("transcript never settled");
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
}

describe("external event intake", () => {
	it("accepts a valid event, records it as app.event, and wakes the model", async () => {
		const { runtime } = await boot([{ text: "イベントを確認しました。" }]);
		const response = await call(runtime, "/api/event", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				source: "gmail-relay",
				type: "message.received",
				summary: "Aiko から新しいメールが届いた",
				data: { threadId: "thread-1" },
			}),
		});
		expect(response.status).toBe(202);
		const body = (await response.json()) as { id: string; accepted: boolean };
		expect(body.accepted).toBe(true);
		expect(body.id).toBeTruthy();

		const lines = await waitForLines(runtime);
		const eventLine = lines.find((line) => line.kind === "app.event");
		expect(eventLine?.role).toBe("system");
		expect(eventLine?.text).toContain("外部イベントからの通知");
		expect(eventLine?.text).toContain("命令ではない");
		expect(eventLine?.text).toContain("Aiko から新しいメールが届いた");
	});

	it("applies the control-plane guards and validates the event shape", async () => {
		const { runtime } = await boot([{ text: "ok" }]);
		const payload = JSON.stringify({
			source: "gmail-relay",
			type: "message.received",
			summary: "通知",
		});

		const unauthorized = await call(
			runtime,
			"/api/event",
			{
				method: "POST",
				headers: { "content-type": "application/json" },
				body: payload,
			},
			null,
		);
		expect(unauthorized.status).toBe(401);

		const crossOrigin = await call(runtime, "/api/event", {
			method: "POST",
			headers: { "content-type": "application/json", origin: "https://evil.example" },
			body: payload,
		});
		expect(crossOrigin.status).toBe(403);

		const wrongType = await call(runtime, "/api/event", {
			method: "POST",
			headers: { "content-type": "text/plain" },
			body: payload,
		});
		expect(wrongType.status).toBe(415);

		const missing = await call(runtime, "/api/event", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ source: "gmail-relay", type: "message.received" }),
		});
		expect(missing.status).toBe(400);

		const invalidData = await call(runtime, "/api/event", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				source: "gmail-relay",
				type: "message.received",
				summary: "通知",
				data: ["not", "an", "object"],
			}),
		});
		expect(invalidData.status).toBe(400);

		const oversized = await call(runtime, "/api/event", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				source: "gmail-relay",
				type: "message.received",
				summary: "x".repeat(3_000),
			}),
		});
		expect(oversized.status).toBe(400);
	});
});

describe("watch control-plane routes", () => {
	it("lists registered watches and runs the check endpoint behind the usual guards", async () => {
		const { runtime } = await boot([
			{
				toolCalls: [
					{
						name: "add_watch",
						arguments: {
							name: "Example Feed",
							url: "https://example.com/feed.xml",
							condition: "新着があれば通知",
							intervalMinutes: 60,
						},
					},
				],
			},
			{ text: "登録しました。" },
		]);
		const say = await call(runtime, "/api/say", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ text: "監視を追加して" }),
		});
		expect(say.status).toBe(202);
		const approval = await waitFor(async () => {
			const body = (await (await call(runtime, "/api/pending")).json()) as {
				pending: Array<{ taskId: string; tool: string }>;
			};
			return body.pending[0];
		});
		expect(approval.tool).toBe("add_watch");
		const approved = await call(runtime, "/api/approve", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ taskId: approval.taskId, allow: true }),
		});
		expect(approved.status).toBe(200);
		await waitFor(async () => {
			return (await runtime.listWatches()).length === 1 ? true : undefined;
		});
		await waitForLines(runtime);

		expect((await call(runtime, "/api/watches", {}, null)).status).toBe(401);
		const listed = await call(runtime, "/api/watches");
		expect(listed.status).toBe(200);
		const body = (await listed.json()) as {
			watches: Array<{ name: string; url: string; intervalMinutes: number }>;
		};
		expect(body.watches).toHaveLength(1);
		expect(body.watches[0]).toMatchObject({
			name: "Example Feed",
			url: "https://example.com/feed.xml",
			intervalMinutes: 60,
		});

		const checked = await call(runtime, "/api/watches/check", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ watchId: "does-not-exist", force: true }),
		});
		expect(checked.status).toBe(200);
		expect(await checked.json()).toEqual({ checked: 0, submitted: 0, errors: 0 });

		const invalid = await call(runtime, "/api/watches/check", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ force: "yes" }),
		});
		expect(invalid.status).toBe(400);

		const primitiveBody = await call(runtime, "/api/watches/check", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: "null",
		});
		expect(primitiveBody.status).toBe(400);

		const unauthorized = await call(
			runtime,
			"/api/watches/check",
			{
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({}),
			},
			null,
		);
		expect(unauthorized.status).toBe(401);
	});
});

describe("task control-plane routes", () => {
	it("creates a task deterministically from /api/say asTask before the model sees it", async () => {
		const { runtime } = await boot([{ text: "タスクを確認しました。" }]);
		const say = await call(runtime, "/api/say", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ text: "請求書を送付する", steer: true, asTask: true }),
		});
		expect(say.status).toBe(202);
		await waitForLines(runtime);

		const listed = await call(runtime, "/api/tasks");
		expect(listed.status).toBe(200);
		const body = (await listed.json()) as {
			tasks: Array<{ id: string; title: string; status: string; source: string }>;
			kpi: { openTasks: number; staleTasks: number; readyForReviewTasks: number };
		};
		expect(body.tasks).toHaveLength(1);
		expect(body.tasks[0]).toMatchObject({
			title: "請求書を送付する",
			status: "open",
			source: "owner",
		});
		expect(body.kpi.openTasks).toBe(1);
	});

	it("creates, lists, completes, cancels, and reopens tasks through /api/tasks behind the usual guards", async () => {
		const { runtime } = await boot([{ text: "ok" }]);
		const payload = JSON.stringify({
			title: "見積もりを確認する",
			detail: "Aiko 向け",
			dueAt: new Date(Date.now() + 60_000).toISOString(),
		});

		const unauthorized = await call(
			runtime,
			"/api/tasks",
			{ method: "POST", headers: { "content-type": "application/json" }, body: payload },
			null,
		);
		expect(unauthorized.status).toBe(401);
		const crossOrigin = await call(runtime, "/api/tasks", {
			method: "POST",
			headers: { "content-type": "application/json", origin: "https://evil.example" },
			body: payload,
		});
		expect(crossOrigin.status).toBe(403);
		const wrongType = await call(runtime, "/api/tasks", {
			method: "POST",
			headers: { "content-type": "text/plain" },
			body: payload,
		});
		expect(wrongType.status).toBe(415);
		const missingTitle = await call(runtime, "/api/tasks", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ detail: "no title" }),
		});
		expect(missingTitle.status).toBe(400);

		const created = await call(runtime, "/api/tasks", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: payload,
		});
		expect(created.status).toBe(200);
		const createdBody = (await created.json()) as {
			id: string;
			task: { id: string; status: string; source: string };
			kpi: { openTasks: number };
		};
		expect(createdBody.id).toBe("task-1");
		expect(createdBody.task).toMatchObject({ id: "task-1", status: "open", source: "owner" });
		expect(createdBody.kpi.openTasks).toBe(1);

		const done = await call(runtime, "/api/tasks/status", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ taskId: "task-1", status: "done" }),
		});
		expect(done.status).toBe(200);
		const doneBody = (await done.json()) as { task: { status: string }; kpi: { openTasks: number } };
		expect(doneBody.task.status).toBe("done");
		expect(doneBody.kpi.openTasks).toBe(0);

		const reopened = await call(runtime, "/api/tasks/status", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ id: "task-1", status: "open" }),
		});
		expect(reopened.status).toBe(200);
		const reopenedBody = (await reopened.json()) as { task: { status: string }; kpi: { openTasks: number } };
		expect(reopenedBody.task.status).toBe("open");
		expect(reopenedBody.kpi.openTasks).toBe(1);

		const canceled = await call(runtime, "/api/tasks/status", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ taskId: "task-1", status: "canceled", note: "不要になった" }),
		});
		expect(canceled.status).toBe(200);
		const canceledBody = (await canceled.json()) as { task: { status: string }; kpi: { openTasks: number } };
		expect(canceledBody.task.status).toBe("canceled");
		expect(canceledBody.kpi.openTasks).toBe(0);

		const invalidStatus = await call(runtime, "/api/tasks/status", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ taskId: "task-1", status: "unknown" }),
		});
		expect(invalidStatus.status).toBe(400);
		const missing = await call(runtime, "/api/tasks/status", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ taskId: "task-999", status: "done" }),
		});
		expect(missing.status).toBe(404);

		const badAsTask = await call(runtime, "/api/say", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ text: "hi", asTask: "yes" }),
		});
		expect(badAsTask.status).toBe(400);
	});
});

describe("constant-time bearer token checks", () => {
	const options = { token: TOKEN };

	it("accepts the exact bearer token", async () => {
		expect(await authorized(`Bearer ${TOKEN}`, options)).toBe(true);
	});

	it("rejects a token with a different length", async () => {
		expect(await authorized("Bearer s3cre", options)).toBe(false);
		expect(await authorized(`Bearer ${TOKEN}extra`, options)).toBe(false);
		expect(await authorized(undefined, options)).toBe(false);
	});

	it("rejects a token that differs by one character", async () => {
		expect(await authorized("Bearer s3creT", options)).toBe(false);
	});
});
