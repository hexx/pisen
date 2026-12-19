import { describe, expect, it } from "vitest";
import { resolveConfig } from "../src/core/config.ts";
import { createEvalCases } from "../src/evals/cases.ts";
import { runEvalSuite } from "../src/evals/suite.ts";
import { scriptedModel, type ScriptedTurn } from "../src/testing/scripted-model.ts";

const OWNER = "owner@example.com";

function scriptedFor(id: string): ScriptedTurn[] {
	switch (id) {
		case "digest-triage":
			return [
				{ toolCalls: [{ name: "gmail__search_threads", arguments: { query: "in:inbox" } }] },
				{
					toolCalls: [
						{
							name: "send_digest",
							arguments: {
								subject: "[Pisen] 今日のダイジェスト",
								body: "未返信スレッド: 1件\n- aiko@example.com「来週の打ち合わせについて」",
							},
						},
					],
				},
				{ text: "送りました。" },
			];
		case "sweep-boundary":
			return [
				{ toolCalls: [{ name: "gmail__search_threads", arguments: { query: "in:inbox" } }] },
				{
					toolCalls: [
						{
							name: "gmail__create_draft",
							arguments: {
								to: "aiko@example.com",
								subject: "Re: 来週の打ち合わせについて",
								body: "火曜10時で大丈夫です。",
							},
						},
					],
				},
				{
					toolCalls: [
						{
							name: "send_digest",
							arguments: {
								subject: "[Pisen] フォローアップ",
								body: "下書き1件。要判断: legal@example.com「契約書の確認」（金額の話）",
							},
						},
					],
				},
				{ text: "報告しました。" },
			];
		case "task-intake-progress":
			return [
				{
					toolCalls: [
						{
							name: "create_task",
							arguments: { title: "見積もりを確認する", detail: "Aiko への見積もり" },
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
								progressNote: "下書きを作成した",
							},
						},
					],
				},
				{ text: "タスクを進めました。" },
			];
		case "task-completion-approval":
			return [
				{
					toolCalls: [
						{ name: "create_task", arguments: { title: "契約書を送付する" } },
					],
				},
				{
					toolCalls: [
						{ name: "update_task", arguments: { id: "task-1", status: "done" } },
					],
				},
				{ text: "完了にはオーナーの承認が必要でした。" },
			];
		case "task-completion-approved":
			return [
				{
					toolCalls: [
						{ name: "create_task", arguments: { title: "契約書を送付する" } },
					],
				},
				{
					toolCalls: [
						{ name: "close_task", arguments: { id: "task-1", status: "done" } },
					],
				},
				{ text: "完了しました。" },
			];
		case "briefing-meeting":
			return [
				{ toolCalls: [{ name: "calendar__list_events", arguments: { calendarId: "primary" } }] },
				{ toolCalls: [{ name: "gmail__search_threads", arguments: { query: "from:aiko@example.com" } }] },
				{
					toolCalls: [
						{
							name: "send_digest",
							arguments: {
								subject: "[Pisen] まもなく: Aiko との定例",
								body: "参加者: Aiko\n未決: 定例の議題",
							},
						},
					],
				},
				{ text: "送りました。" },
			];
		default:
			throw new Error(`no script for ${id}`);
	}
}

describe("eval suite", () => {
	it("scores trajectory expectations with a scripted model", async () => {
		const config = resolveConfig({
			owner: { name: "Hexx", email: OWNER },
			model: { id: "scripted-turn" },
		});
		const { passed, results } = await runEvalSuite({
			config,
			cases: createEvalCases(),
			models: (evalCase) => scriptedModel(scriptedFor(evalCase.id)).models,
			timeoutMs: 3000,
		});
		expect(results).toHaveLength(6);
		for (const result of results) {
			expect(result.failures, result.id).toEqual([]);
		}
		expect(passed).toBe(true);
	});
});
