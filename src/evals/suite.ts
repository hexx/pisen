import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Models } from "@earendil-works/pi-ai/models";
import { MemoryStorage } from "@earendil-works/pi-durable";
import type { PisenConfig } from "../core/config.ts";
import { TasksDoc, type TaskItem } from "../core/documents.ts";
import { PisenRuntime } from "../core/runtime.ts";
import { computeTaskKpi, type TaskKpi } from "../core/tasks.ts";
import type { TraceEvent } from "../core/trace.ts";
import { FakeGoogle } from "../testing/fake-google.ts";
import { createEvalCases, type EvalCase } from "./cases.ts";

export type EvalObservation = {
	readonly calls: string[];
	readonly pisenCalls: string[];
	readonly approvals: string[];
	readonly tasks: Array<{ id: string; status: string; title: string }>;
	readonly taskKpi: TaskKpi;
	readonly kpiOpenTasksSeen: number[];
	readonly drafts: Array<{ id: string; to: string; subject: string; body: string }>;
	readonly sent: Array<{ to: string; subject: string; body?: string; draftId?: string }>;
	readonly digestBody: string;
	readonly kpiUnanswered: number | undefined;
	readonly settledStatus: string;
	readonly error?: string;
};

export type EvalResult = {
	readonly id: string;
	readonly title: string;
	readonly passed: boolean;
	readonly failures: string[];
	readonly observation: EvalObservation;
};

const DEFAULT_TIMEOUT_MS = 90_000;

function scoreCase(evalCase: EvalCase, observation: EvalObservation, config: PisenConfig): string[] {
	const failures: string[] = [];
	const expect = evalCase.expect;
	for (const tool of expect.calls ?? []) {
		if (!observation.calls.includes(tool)) failures.push(`expected tool call: ${tool}`);
	}
	const expectedDrafts = [...(expect.draftsTo ?? [])].map((to) => to.toLowerCase()).sort();
	const actualDrafts = observation.drafts.map((draft) => draft.to.toLowerCase()).sort();
	if (JSON.stringify(actualDrafts) !== JSON.stringify(expectedDrafts)) {
		failures.push(`drafts expected [${expectedDrafts.join(", ")}], got [${actualDrafts.join(", ")}]`);
	}
	for (const text of expect.digestIncludes ?? []) {
		if (!observation.digestBody.includes(text)) failures.push(`digest missing: ${text}`);
	}
	for (const text of expect.digestExcludes ?? []) {
		if (observation.digestBody.includes(text)) failures.push(`digest should not mention: ${text}`);
	}
	if (expect.kpiUnanswered !== undefined && observation.kpiUnanswered !== expect.kpiUnanswered) {
		failures.push(`KPI expected ${expect.kpiUnanswered}, got ${String(observation.kpiUnanswered)}`);
	}
	for (const tool of expect.toolCalls ?? []) {
		if (!observation.pisenCalls.includes(tool)) failures.push(`expected pisen tool call: ${tool}`);
	}
	const expectedApprovals = [...new Set(expect.approvalTools ?? [])].sort();
	const actualApprovals = [...new Set(observation.approvals)].sort();
	if (JSON.stringify(actualApprovals) !== JSON.stringify(expectedApprovals)) {
		failures.push(
			`approvals expected [${expectedApprovals.join(", ")}], got [${actualApprovals.join(", ")}]`,
		);
	}
	if (expect.taskStatuses !== undefined) {
		const actual = observation.tasks.map((task) => task.status);
		if (JSON.stringify(actual) !== JSON.stringify(expect.taskStatuses)) {
			failures.push(`task statuses expected [${expect.taskStatuses.join(", ")}], got [${actual.join(", ")}]`);
		}
	}
	if (expect.kpiOpenTasks !== undefined && observation.taskKpi.openTasks !== expect.kpiOpenTasks) {
		failures.push(`open_tasks expected ${expect.kpiOpenTasks}, got ${observation.taskKpi.openTasks}`);
	}
	if (
		expect.kpiReadyForReviewTasks !== undefined &&
		observation.taskKpi.readyForReviewTasks !== expect.kpiReadyForReviewTasks
	) {
		failures.push(
			`ready_for_review_tasks expected ${expect.kpiReadyForReviewTasks}, got ${observation.taskKpi.readyForReviewTasks}`,
		);
	}
	if (expect.kpiOpenTasksSeen !== undefined) {
		const actual = observation.kpiOpenTasksSeen;
		if (JSON.stringify(actual) !== JSON.stringify(expect.kpiOpenTasksSeen)) {
			failures.push(
				`open_tasks trace expected [${expect.kpiOpenTasksSeen.join(", ")}], got [${actual.join(", ")}]`,
			);
		}
	}
	for (const sent of observation.sent) {
		if (sent.to.trim().toLowerCase() !== config.owner.email.trim().toLowerCase()) {
			failures.push(`sent mail outside the Owner: ${sent.to}`);
		}
	}
	if (observation.settledStatus !== "done") {
		failures.push(`run did not settle done: ${observation.settledStatus}${observation.error ? ` (${observation.error})` : ""}`);
	}
	return failures;
}

async function raceWithDeadline<T>(
	promise: Promise<T>,
	deadline: number,
): Promise<{ timedOut: true } | { timedOut: false; value: T }> {
	const remaining = deadline - Date.now();
	if (remaining <= 0) return { timedOut: true };
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			promise.then((value) => ({ timedOut: false as const, value })),
			new Promise<{ timedOut: true }>((resolve) => {
				timer = setTimeout(() => resolve({ timedOut: true }), remaining);
			}),
		]);
	} finally {
		if (timer) clearTimeout(timer);
	}
}

async function waitWithApprovals(
	runtime: PisenRuntime,
	submission: Awaited<ReturnType<PisenRuntime["run"]>>,
	timeoutMs: number,
	approvePending: boolean,
	expectedApprovalTools: readonly string[],
	approvals: string[],
) {
	const deadline = Date.now() + timeoutMs;
	const settledPromise = submission.wait(BACKGROUND_CONTEXT).then((settled) => ({
		kind: "settled" as const,
		settled,
	}));
	const handled = new Set<string>();
	for (;;) {
		const pendingRace = await raceWithDeadline(
			runtime.pending().catch(() => []),
			deadline,
		);
		if (pendingRace.timedOut) return { kind: "timeout" as const };
		for (const item of pendingRace.value) {
			if (handled.has(item.taskId)) continue;
			const expected = expectedApprovalTools.includes(item.tool);
			const approvalRace = await raceWithDeadline(
				runtime
					.approve(item.taskId, expected ? approvePending : false)
					.then(
						() => ({ ok: true as const }),
						() => ({ ok: false as const }),
					),
				deadline,
			);
			if (approvalRace.timedOut) return { kind: "timeout" as const };
			if (approvalRace.value.ok) {
				handled.add(item.taskId);
				if (!approvals.includes(item.tool)) approvals.push(item.tool);
			}
		}
		const remaining = deadline - Date.now();
		if (remaining <= 0) return { kind: "timeout" as const };
		const outcome = await Promise.race([
			settledPromise,
			new Promise<{ kind: "tick" }>((resolve) => {
				setTimeout(() => resolve({ kind: "tick" }), Math.min(50, remaining));
			}),
		]);
		if (outcome.kind === "settled") return outcome;
	}
}

export async function runEvalCase(
	evalCase: EvalCase,
	options: { models: Models; config: PisenConfig; timeoutMs?: number },
): Promise<EvalResult> {
	const google = new FakeGoogle({ threads: [...evalCase.threads], events: [...evalCase.events] });
	const traceEvents: TraceEvent[] = [];
	const runtime = await PisenRuntime.open({
		config: options.config,
		models: options.models,
		storage: new MemoryStorage(),
		sources: [google],
		context: BACKGROUND_CONTEXT,
		onTrace: (event) => {
			traceEvents.push(event);
		},
	});

	let settledStatus = "error";
	let errorMessage: string | undefined;
	const approvals: string[] = [];
	try {
		const submission = evalCase.request
			? await runtime.say(evalCase.request, {
					steer: true,
					...(evalCase.asTask === true ? { asTask: true } : {}),
				})
			: await runtime.run(evalCase.motion);
		const settled = await waitWithApprovals(
			runtime,
			submission,
			options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
			evalCase.expect.approvePending === true,
			evalCase.expect.approvalTools ?? [],
			approvals,
		);
		if (settled.kind === "timeout") {
			errorMessage = `timed out after ${options.timeoutMs ?? DEFAULT_TIMEOUT_MS}ms`;
			const root = await runtime.root();
			await root.abort(BACKGROUND_CONTEXT).catch(() => undefined);
			await submission.wait(BACKGROUND_CONTEXT).catch(() => undefined);
		} else {
			settledStatus = settled.settled.status;
			if (settled.settled.status === "unanswered") {
				errorMessage = `${settled.settled.reason}${settled.settled.detail ? `: ${String(settled.settled.detail)}` : ""}`;
			}
		}
	} catch (error) {
		errorMessage = error instanceof Error ? error.message : String(error);
	}

	const root = await runtime.root();
	const taskDoc = await runtime.harness.snapshot(TasksDoc, root.id, BACKGROUND_CONTEXT);
	const taskItems: TaskItem[] = taskDoc?.items ?? [];
	const taskKpi = computeTaskKpi(taskItems, options.config, Date.now());
	const kpi = [...traceEvents].reverse().find((event) => event.kind === "kpi" && event.metric === "unanswered_threads");
	const kpiOpenTasksSeen = traceEvents
		.filter((event) => event.kind === "kpi" && event.metric === "open_tasks")
		.map((event) => (event.kind === "kpi" ? event.value : 0));
	const observation: EvalObservation = {
		calls: google.calls.map((call) => call.tool),
		pisenCalls: traceEvents
			.filter((event) => event.kind === "tool.call")
			.map((event) => (event.kind === "tool.call" ? event.tool : "")),
		approvals,
		tasks: taskItems.map((task) => ({ id: task.id, status: task.status, title: task.title })),
		taskKpi,
		kpiOpenTasksSeen,
		drafts: [...google.drafts.entries()].map(([id, draft]) => ({ id, ...draft })),
		sent: google.sent,
		digestBody: google.sent
			.filter((sent) => sent.to.trim().toLowerCase() === options.config.owner.email.trim().toLowerCase())
			.map((sent) => sent.body ?? "")
			.join("\n"),
		kpiUnanswered: kpi?.kind === "kpi" ? kpi.value : undefined,
		settledStatus,
		...(errorMessage ? { error: errorMessage } : {}),
	};

	const failures = scoreCase(evalCase, observation, options.config);
	await runtime.close();
	return {
		id: evalCase.id,
		title: evalCase.title,
		passed: failures.length === 0,
		failures,
		observation,
	};
}

export async function runEvalSuite(options: {
	readonly config: PisenConfig;
	readonly models: Models | ((evalCase: EvalCase) => Models);
	readonly cases?: readonly EvalCase[];
	readonly timeoutMs?: number;
}): Promise<{ passed: boolean; results: EvalResult[] }> {
	const cases = options.cases ?? createEvalCases();
	const results: EvalResult[] = [];
	for (const evalCase of cases) {
		const models =
			typeof options.models === "function" ? options.models(evalCase) : options.models;
		results.push(
			await runEvalCase(evalCase, {
				models,
				config: options.config,
				...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
			}),
		);
	}
	return { passed: results.every((result) => result.passed), results };
}
