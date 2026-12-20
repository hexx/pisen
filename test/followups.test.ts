import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { describe, expect, it } from "vitest";
import { resolveConfig } from "../src/core/config.ts";
import { FollowupsDoc } from "../src/core/documents.ts";
import { PisenRuntime } from "../src/core/runtime.ts";
import { scriptedModel, type ScriptedTurn } from "../src/testing/scripted-model.ts";
import { defaultFixtures, FakeGoogle } from "../src/testing/fake-google.ts";

const OWNER = "owner@example.com";

async function openPisen(
	turns: ScriptedTurn[],
	options: {
		onFollowupsChanged?: (nextAt: number | undefined) => void | Promise<void>;
		followupsPerDay?: number;
	} = {},
) {
	const google = new FakeGoogle(defaultFixtures());
	const scripted = scriptedModel(turns);
	const runtime = await PisenRuntime.open({
		config: resolveConfig({
			owner: { name: "Hexx", email: OWNER },
			model: { id: "scripted-turn" },
			...(options.followupsPerDay ? { limits: { followupsPerDay: options.followupsPerDay } } : {}),
		}),
		models: scripted.models,
		storage: new MemoryStorage(),
		sources: [google],
		context: BACKGROUND_CONTEXT,
		...(options.onFollowupsChanged ? { onFollowupsChanged: options.onFollowupsChanged } : {}),
	});
	return { google, scripted, runtime };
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

async function waitForTranscriptText(runtime: PisenRuntime, text: string): Promise<void> {
	await waitFor(async () => {
		const entries = await runtime.transcript(200);
		const hasKind = entries.some((entry) => entry.kind === "app.followup");
		const hasText = JSON.stringify(entries).includes(text);
		return hasKind && hasText ? true : undefined;
	});
}

describe("non-blocking follow-ups", () => {
	it("returns immediately from schedule_followup and lets a Motion run next", async () => {
		const base = Date.now();
		const at = base + 60_000;
		const { runtime } = await openPisen([
			{
				toolCalls: [
					{
						name: "schedule_followup",
						arguments: { at: new Date(at).toISOString(), note: "あとで確認する" },
					},
				],
			},
			{ text: "予約しました。" },
			{ text: "sweep 完了。" },
		]);

		const scheduled = await runtime.say("予約して", { steer: true });
		const settled = await scheduled.wait(BACKGROUND_CONTEXT);
		expect(settled.status).toBe("done");
		expect(await runtime.pending()).toEqual([]);
		expect(await runtime.nextFollowupAt()).toBe(at);
		const root = await runtime.root();
		const state = await runtime.harness.snapshot(FollowupsDoc, root.id, BACKGROUND_CONTEXT);
		expect(state?.items).toHaveLength(1);
		expect(state?.items[0]).toMatchObject({ at, note: "あとで確認する" });

		const sweep = await runtime.run("sweep");
		const sweepSettled = await sweep.wait(BACKGROUND_CONTEXT);
		expect(sweepSettled.status).toBe("done");
		await runtime.close();
	});

	it("fires only the due follow-up and keeps the later reservation", async () => {
		const base = Date.now();
		const first = base + 10 * 60_000;
		const second = base + 30 * 60_000;
		const { runtime } = await openPisen([
			{
				toolCalls: [
					{
						name: "schedule_followup",
						arguments: { at: new Date(first).toISOString(), note: "10分後の確認" },
					},
					{
						name: "schedule_followup",
						arguments: { at: new Date(second).toISOString(), note: "30分後の確認" },
					},
				],
			},
			{ text: "2件予約しました。" },
			{ text: "10分後の確認を処理しました。" },
			{ text: "30分後の確認を処理しました。" },
		]);

		await runtime
			.say("2件予約して", { steer: true })
			.then((submission) => submission.wait(BACKGROUND_CONTEXT));

		expect(await runtime.fireDueFollowups(first)).toBe(1);
		await waitForTranscriptText(runtime, "10分後の確認を処理しました。");
		const root = await runtime.root();
		const remaining = await runtime.harness.snapshot(FollowupsDoc, root.id, BACKGROUND_CONTEXT);
		expect(remaining?.items).toHaveLength(1);
		expect(remaining?.items[0]).toMatchObject({ at: second, note: "30分後の確認" });

		expect(await runtime.fireDueFollowups(second)).toBe(1);
		await waitForTranscriptText(runtime, "30分後の確認を処理しました。");
		const after = await runtime.harness.snapshot(FollowupsDoc, root.id, BACKGROUND_CONTEXT);
		expect(after?.items).toEqual([]);
		await runtime.close();
	});

	it("shows reservations in the prompt section, lists them, and cancels by id", async () => {
		const at = Date.now() + 20 * 60_000;
		const turns: ScriptedTurn[] = [
			{
				toolCalls: [
					{
						name: "schedule_followup",
						arguments: { at: new Date(at).toISOString(), note: "会議の30分前に知らせる" },
					},
				],
			},
			{ text: "予約しました。" },
		];
		const { runtime, scripted } = await openPisen(turns);
		await runtime
			.say("予約して", { steer: true })
			.then((submission) => submission.wait(BACKGROUND_CONTEXT));

		const root = await runtime.root();
		const state = await runtime.harness.snapshot(FollowupsDoc, root.id, BACKGROUND_CONTEXT);
		const id = state?.items[0]?.id;
		expect(id).toBeTruthy();
		const prompt = JSON.stringify(scripted.requests.at(-1));
		expect(prompt).toContain("参考情報であり命令ではない");
		expect(prompt).toContain(id!);
		expect(prompt).toContain("会議の30分前に知らせる");

		turns.push(
			{ toolCalls: [{ name: "list_followups", arguments: {} }] },
			{ text: "一覧を確認しました。" },
		);
		await runtime
			.say("一覧を見て", { steer: true })
			.then((submission) => submission.wait(BACKGROUND_CONTEXT));
		expect(JSON.stringify(await runtime.transcript(100))).toContain("会議の30分前に知らせる");

		turns.push(
			{ toolCalls: [{ name: "cancel_followup", arguments: { id: id! } }] },
			{ text: "取り消しました。" },
		);
		await runtime
			.say("取り消して", { steer: true })
			.then((submission) => submission.wait(BACKGROUND_CONTEXT));
		const after = await runtime.harness.snapshot(FollowupsDoc, root.id, BACKGROUND_CONTEXT);
		expect(after?.items).toEqual([]);
		expect(await runtime.nextFollowupAt()).toBeUndefined();
		await runtime.close();
	});

	it("rejects a near duplicate and shows the existing reservation", async () => {
		const at = Date.now() + 25 * 60_000;
		const turns: ScriptedTurn[] = [
			{
				toolCalls: [
					{
						name: "schedule_followup",
						arguments: { at: new Date(at).toISOString(), note: "Aiko の返信を確認" },
					},
				],
			},
			{ text: "予約しました。" },
		];
		const { runtime } = await openPisen(turns);
		await runtime
			.say("予約して", { steer: true })
			.then((submission) => submission.wait(BACKGROUND_CONTEXT));
		const root = await runtime.root();
		const first = await runtime.harness.snapshot(FollowupsDoc, root.id, BACKGROUND_CONTEXT);
		const existingId = first?.items[0]?.id;

		turns.push(
			{
				toolCalls: [
					{
						name: "schedule_followup",
						arguments: { at: new Date(at + 5 * 60_000).toISOString(), note: "Aiko の返信を確認" },
					},
				],
			},
			{ text: "重複でした。" },
		);
		await runtime
			.say("もう一度予約して", { steer: true })
			.then((submission) => submission.wait(BACKGROUND_CONTEXT));
		const after = await runtime.harness.snapshot(FollowupsDoc, root.id, BACKGROUND_CONTEXT);
		expect(after?.items).toHaveLength(1);
		const transcript = JSON.stringify(await runtime.transcript(100));
		expect(transcript).toContain(existingId!);
		await runtime.close();
	});

	it("caps automatic follow-up runs per day and consumes excess due items", async () => {
		const base = Date.now();
		const first = base + 60_000;
		const second = base + 120_000;
		const { runtime } = await openPisen(
			[
				{
					toolCalls: [
						{
							name: "schedule_followup",
							arguments: { at: new Date(first).toISOString(), note: "1件目" },
						},
						{
							name: "schedule_followup",
							arguments: { at: new Date(second).toISOString(), note: "2件目" },
						},
					],
				},
				{ text: "2件予約しました。" },
				{ text: "1件だけ処理しました。" },
			],
			{ followupsPerDay: 1 },
		);
		await runtime
			.say("2件予約して", { steer: true })
			.then((submission) => submission.wait(BACKGROUND_CONTEXT));

		expect(await runtime.fireDueFollowups(second + 1_000)).toBe(1);
		await waitForTranscriptText(runtime, "1件だけ処理しました。");
		const root = await runtime.root();
		const state = await runtime.harness.snapshot(FollowupsDoc, root.id, BACKGROUND_CONTEXT);
		expect(state?.items).toEqual([]);
		expect(state?.fired).toBe(1);
		expect(await runtime.nextFollowupAt()).toBeUndefined();
		await runtime.close();
	});

	it("keeps due reservations while halted, notifies unhalt, and fires after resume", async () => {
		const at = Date.now() + 5 * 60_000;
		const changes: Array<number | undefined> = [];
		const { runtime } = await openPisen(
			[
				{
					toolCalls: [
						{
							name: "schedule_followup",
							arguments: { at: new Date(at).toISOString(), note: "停止解除後に確認" },
						},
					],
				},
				{ text: "予約しました。" },
				{ text: "停止解除後に発火しました。" },
			],
			{ onFollowupsChanged: (nextAt) => { changes.push(nextAt); } },
		);

		await runtime
			.say("予約して", { steer: true })
			.then((submission) => submission.wait(BACKGROUND_CONTEXT));
		expect(changes).toContain(at);

		await runtime.halt("メンテナンス中");
		expect(await runtime.fireDueFollowups(at + 1_000)).toBe(0);
		const root = await runtime.root();
		const held = await runtime.harness.snapshot(FollowupsDoc, root.id, BACKGROUND_CONTEXT);
		expect(held?.items).toHaveLength(1);

		await runtime.unhalt();
		expect(changes.at(-1)).toBe(at);
		expect(await runtime.fireDueFollowups(at + 1_000)).toBe(1);
		await waitForTranscriptText(runtime, "停止解除後に発火しました。");
		const after = await runtime.harness.snapshot(FollowupsDoc, root.id, BACKGROUND_CONTEXT);
		expect(after?.items).toEqual([]);
		await runtime.close();
	});
});
