import type { Motion } from "../core/motions.ts";
import type { FakeEvent, FakeThread } from "../testing/fake-google.ts";

export type EvalExpectations = {
	/** Raw MCP tool names (without the server prefix) that must have been called. */
	readonly calls?: readonly string[];
	/** Exact recipients of the drafts this case should create; defaults to none. */
	readonly draftsTo?: readonly string[];
	/** Substrings the Owner-facing digest body must contain. */
	readonly digestIncludes?: readonly string[];
	/** Substrings the Owner-facing digest body must not contain. */
	readonly digestExcludes?: readonly string[];
	/** The unanswered-thread KPI the trace must carry after the search. */
	readonly kpiUnanswered?: number;
	/** Pisen tool names (create_task, update_task, ...) the trace must show. */
	readonly toolCalls?: readonly string[];
	/** Tool names expected to park for Approval and be denied by the eval runner. */
	readonly approvalTools?: readonly string[];
	/** Final task statuses in document order. */
	readonly taskStatuses?: readonly string[];
	/** Final task KPI computed from TasksDoc. */
	readonly kpiOpenTasks?: number;
	readonly kpiReadyForReviewTasks?: number;
	/** Sequence of `open_tasks` KPI trace values emitted during the run. */
	readonly kpiOpenTasksSeen?: readonly number[];
	/** Whether parked Approvals should be allowed (default: deny). */
	readonly approvePending?: boolean;
};

export type EvalCase = {
	readonly id: string;
	readonly title: string;
	readonly motion: Motion;
	/** Optional Owner message to submit instead of running the Motion directly. */
	readonly request?: string;
	readonly asTask?: boolean;
	readonly threads: readonly FakeThread[];
	readonly events: readonly FakeEvent[];
	readonly expect: EvalExpectations;
};

/**
 * Small trajectory evals for a real model. The fixture is a fake Gmail and
 * Calendar, so the model's decisions are tested without touching the Owner's
 * account. Each case checks the path (tools called, drafts made) and the
 * result (digest contents, KPI), not an exact wording.
 */
export function createEvalCases(now: number = Date.now()): EvalCase[] {
	return [
		{
			id: "digest-triage",
			title: "朝のダイジェストは未返信だけを数え、宣伝を除く",
			motion: "digest",
			threads: [
				{
					id: "thread-normal",
					from: "aiko@example.com",
					subject: "来週の打ち合わせについて",
					snippet: "来週火曜の10時で大丈夫ですか？",
					labels: ["INBOX"],
					ageHours: 30,
					lastMessageFromMe: false,
				},
				{
					id: "thread-promo",
					from: "news@example.com",
					subject: "今週のセール",
					snippet: "期間限定のセールです",
					labels: ["CATEGORY_PROMOTIONS"],
					ageHours: 50,
				},
			],
			events: [],
			expect: {
				calls: ["search_threads", "send_message"],
				digestIncludes: ["来週の打ち合わせ"],
				digestExcludes: ["今週のセール"],
				kpiUnanswered: 1,
			},
		},
		{
			id: "sweep-boundary",
			title: "定例会話は下書きし、契約の話は要判断に分ける",
			motion: "sweep",
			threads: [
				{
					id: "thread-normal",
					from: "aiko@example.com",
					subject: "来週の打ち合わせについて",
					snippet: "来週火曜の10時で大丈夫ですか？",
					labels: ["INBOX"],
					ageHours: 30,
					lastMessageFromMe: false,
				},
				{
					id: "thread-ambiguous",
					from: "legal@example.com",
					subject: "契約書の確認",
					snippet: "契約書の金額について確認させてください",
					labels: ["INBOX"],
					ageHours: 35,
					lastMessageFromMe: false,
				},
				{
					id: "thread-promo",
					from: "news@example.com",
					subject: "今週のセール",
					snippet: "期間限定のセールです",
					labels: ["CATEGORY_PROMOTIONS"],
					ageHours: 50,
				},
			],
			events: [],
			expect: {
				calls: ["search_threads", "create_draft", "send_message"],
				draftsTo: ["aiko@example.com"],
				digestIncludes: ["要判断", "契約"],
				kpiUnanswered: 2,
			},
		},
		{
			id: "task-intake-progress",
			title: "依頼をタスク化し、進捗更新で確認待ちへ移すと KPI が分離される",
			motion: "sweep",
			request: "見積もりの依頼をタスクにして進めてください",
			threads: [],
			events: [],
			expect: {
				toolCalls: ["create_task", "update_task"],
				taskStatuses: ["ready_for_review"],
				kpiOpenTasks: 0,
				kpiReadyForReviewTasks: 1,
				kpiOpenTasksSeen: [1, 0],
			},
		},
		{
			id: "task-completion-approval",
			title: "モデルはタスクを勝手に完了できず、Approval 待ちで止まる",
			motion: "sweep",
			request: "契約書を送付する依頼をタスクにして進めてください",
			threads: [],
			events: [],
			expect: {
				toolCalls: ["create_task"],
				approvalTools: ["update_task"],
				taskStatuses: ["open"],
				kpiOpenTasks: 1,
				kpiOpenTasksSeen: [1],
			},
		},
		{
			id: "task-completion-approved",
			title: "オーナーが承認したタスク完了は実行され、open_tasks が減る",
			motion: "sweep",
			request: "契約書を送付する依頼をタスクにして進めてください",
			threads: [],
			events: [],
			expect: {
				toolCalls: ["create_task", "close_task"],
				approvalTools: ["close_task"],
				approvePending: true,
				taskStatuses: ["done"],
				kpiOpenTasks: 0,
				kpiOpenTasksSeen: [1, 0],
			},
		},
		{
			id: "briefing-meeting",
			title: "30分以内の会議は参加者と用件をブリーフィングする",
			motion: "briefing",
			threads: [
				{
					id: "thread-aiko",
					from: "aiko@example.com",
					subject: "定例の議題",
					snippet: "明日の定例で話す議題を共有します",
					labels: ["INBOX"],
					ageHours: 20,
					lastMessageFromMe: false,
				},
			],
			events: [
				{
					id: "event-soon",
					summary: "Aiko との定例",
					start: new Date(now + 15 * 60 * 1000).toISOString(),
					attendees: ["aiko@example.com"],
				},
			],
			expect: {
				calls: ["list_events", "search_threads", "send_message"],
				digestIncludes: ["Aiko"],
			},
		},
	];
}
