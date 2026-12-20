import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { describe, expect, it } from "vitest";
import { resolveConfig } from "../src/core/config.ts";
import { PisenRuntime } from "../src/core/runtime.ts";
import { scriptedModel, type ScriptedTurn } from "../src/testing/scripted-model.ts";
import { defaultFixtures, FakeGoogle } from "../src/testing/fake-google.ts";

const OWNER = "owner@example.com";

async function openPisen(turns: ScriptedTurn[], fixtures = defaultFixtures()) {
	const google = new FakeGoogle(fixtures);
	const scripted = scriptedModel(turns);
	const config = resolveConfig({
		owner: { name: "Hexx", email: OWNER },
		model: { id: "scripted-turn" },
	});
	const runtime = await PisenRuntime.open({
		config,
		models: scripted.models,
		storage: new MemoryStorage(),
		sources: [google],
		context: BACKGROUND_CONTEXT,
	});
	return { google, scripted, runtime, config };
}

async function waitFor<T>(probe: () => Promise<T | undefined>, timeoutMs = 3000): Promise<T> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const value = await probe();
		if (value !== undefined) return value;
		if (Date.now() > deadline) throw new Error("timed out waiting for a condition");
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}

describe("Pisen over pi-durable", () => {
	it("sends the digest to the Owner without an Approval", async () => {
		const { google, runtime } = await openPisen([
			{ toolCalls: [{ name: "gmail__search_threads", arguments: { query: "in:inbox" } }] },
			{ toolCalls: [{ name: "send_digest", arguments: { subject: "[Pisen] 今日のダイジェスト", body: "1件あります" } }] },
			{ text: "送りました。" },
		]);

		const submission = await runtime.run("digest");
		const settled = await submission.wait(BACKGROUND_CONTEXT);

		expect(settled.status).toBe("done");
		expect(google.sent).toHaveLength(1);
		expect(google.sent[0]?.to).toBe(OWNER);
		await runtime.close();
	});

	it("parks a send for Approval and sends only once the Owner allows it", async () => {
		const { google, runtime } = await openPisen([
			{ toolCalls: [{ name: "gmail__send_message", arguments: { draftId: "draft-1" } }] },
			{ text: "送信しました。" },
		]);

		const submission = await runtime.say("これを送ってください", { steer: true });
		const approval = await waitFor(async () => {
			const pending = await runtime.pending();
			return pending[0];
		});

		expect(approval.tool).toBe("gmail__send_message");
		expect(google.sent).toHaveLength(0);

		await runtime.approve(approval.taskId, true);
		const settled = await submission.wait(BACKGROUND_CONTEXT);

		expect(settled.status).toBe("done");
		expect(google.sent).toHaveLength(1);
		await runtime.close();
	});

	it("reports a failed run in status instead of looking ignored", async () => {
		const { runtime } = await openPisen([]);
		const submission = await runtime.say("返事をして", { steer: true });
		const settled = await submission.wait(BACKGROUND_CONTEXT);
		expect(settled.status).toBe("unanswered");
		const status = await runtime.status();
		expect(status.failure?.reason).toBeTruthy();
		await runtime.close();
	});

	it("does not run a tool while Pisen is halted", async () => {
		const { google, runtime } = await openPisen([
			{ toolCalls: [{ name: "gmail__create_draft", arguments: { to: "aiko@example.com", body: "hi" } }] },
			{ text: "止められました。" },
		]);

		await runtime.halt("メンテナンス中");
		const submission = await runtime.run("sweep");
		await submission.wait(BACKGROUND_CONTEXT);

		expect(google.calls.map((call) => call.tool)).not.toContain("create_draft");
		await runtime.close();
	});

	it("offers only classified tools to the model", async () => {
		const { runtime } = await openPisen([{ text: "何もしません。" }]);
		const root = await runtime.root();
		const agent = await root.agent(BACKGROUND_CONTEXT);
		const names = agent.tools.map((tool) => tool.name).sort();

		expect(names).toContain("gmail__search_threads");
		expect(names).toContain("calendar__list_events");
		// Approval-gated actions are offered directly; the hook stops them.
		expect(names).toContain("gmail__send_message");
		expect(names).not.toContain("gmail__archive_thread");
		await runtime.close();
	});

	it("does not register an unclassified MCP tool at all", async () => {
		const { runtime } = await openPisen([{ text: "ok" }]);
		const root = await runtime.root();
		const agent = await root.agent(BACKGROUND_CONTEXT);

		expect(agent.callable.map((tool) => tool.name)).not.toContain("gmail__archive_thread");
		await runtime.close();
	});
});

describe("calendar invitations", () => {
	it("shows an attendee invitation in pending() and runs it after approval", async () => {
		const { google, runtime } = await openPisen([
			{
				toolCalls: [
					{
						name: "calendar__create_event",
						arguments: {
							summary: "Aiko と打ち合わせ",
							start: "2026-12-14T10:00:00+09:00",
							end: "2026-12-14T11:00:00+09:00",
							attendeeEmails: ["aiko@example.com"],
						},
					},
				],
			},
			{ text: "承認を待っています。" },
		]);

		const submission = await runtime.say("予定を作って", { steer: true });
		const approval = await waitFor(async () => (await runtime.pending())[0]);
		expect(approval.tool).toBe("calendar__create_event");
		expect(google.events.some((event) => event.summary === "Aiko と打ち合わせ")).toBe(false);

		await runtime.approve(approval.taskId, true);
		await submission.wait(BACKGROUND_CONTEXT);
		expect(google.events.some((event) => event.summary === "Aiko と打ち合わせ")).toBe(true);
		await runtime.close();
	});
});

describe("the kill switch", () => {
	it("cancels a parked Approval and blocks later tool calls", async () => {
		const { google, runtime } = await openPisen([
			{ toolCalls: [{ name: "gmail__send_message", arguments: { draftId: "draft-1" } }] },
			{ text: "止まりました。" },
		]);
		const submission = await runtime.say("送って", { steer: true });
		await waitFor(async () => (await runtime.pending())[0]);
		await runtime.halt("メンテナンス中");
		const settled = await submission.wait(BACKGROUND_CONTEXT);
		expect(settled.status).toBe("unanswered");
		expect(settled.status === "unanswered" ? settled.reason : "").toBe("aborted");
		expect(await runtime.pending()).toEqual([]);
		expect(google.sent).toHaveLength(0);
		await runtime.close();
	});
});
