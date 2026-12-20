import type { JsonObject } from "@earendil-works/pi-durable";
import type { PisenRuntime } from "./core/runtime.ts";
import type { Motion } from "./core/motions.ts";
import { TaskInputError, TaskLimitError, isTaskStatus, parseTaskDueAt } from "./core/tasks.ts";
import { totalTokens } from "./core/usage.ts";
import { projectTranscript } from "./core/view.ts";
import { DASHBOARD_HTML } from "./ui/dashboard.ts";

export type RouteOptions = {
	/** The bearer token every API route requires. */
	readonly token: string;
};

const MOTIONS = new Set<Motion>(["digest", "sweep", "briefing", "dreaming"]);

const EVENT_SOURCE_MAX = 100;
const EVENT_TYPE_MAX = 100;
const EVENT_SUMMARY_MAX = 2_000;
const EVENT_DATA_MAX_BYTES = 4_096;
const REQUEST_BODY_MAX_BYTES = 64 * 1024;

function json(value: unknown, status = 200): Response {
	return new Response(JSON.stringify(value), {
		status,
		headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
	});
}

const encoder = new TextEncoder();

async function sha256(value: string): Promise<Uint8Array> {
	const digest = await crypto.subtle.digest("SHA-256", encoder.encode(value));
	return new Uint8Array(digest);
}

function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
	let diff = a.length ^ b.length;
	const length = Math.max(a.length, b.length);
	for (let index = 0; index < length; index += 1) {
		diff |= (a[index] ?? 0) ^ (b[index] ?? 0);
	}
	return diff === 0;
}

/** Whether one request may use the API. Exported so a host can check before reading a body. */
export async function authorized(header: string | undefined, options: RouteOptions): Promise<boolean> {
	const presented = await sha256(header ?? "");
	const expected = await sha256(`Bearer ${options.token}`);
	return constantTimeEqual(presented, expected);
}

async function readJson(request: Request): Promise<{ ok: true; body: unknown } | { ok: false }> {
	try {
		const text = await request.text();
		if (encoder.encode(text).length > REQUEST_BODY_MAX_BYTES) return { ok: false };
		return { ok: true, body: JSON.parse(text) as unknown };
	} catch {
		return { ok: false };
	}
}

/** Like readJson, but an empty body is an empty object (options-only endpoints). */
async function readOptionalJson(
	request: Request,
): Promise<{ ok: true; body: unknown } | { ok: false }> {
	try {
		const text = await request.text();
		if (encoder.encode(text).length > REQUEST_BODY_MAX_BYTES) return { ok: false };
		if (!text.trim()) return { ok: true, body: {} };
		return { ok: true, body: JSON.parse(text) as unknown };
	} catch {
		return { ok: false };
	}
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return value !== null && typeof value === "object" ? (value as Record<string, unknown>) : undefined;
}

/**
 * The Owner's HTTP surface. There is one place where "who may halt Pisen" is
 * decided, and the Worker host always calls it with a configured token.
 */
export async function handleRequest(
	request: Request,
	runtime: PisenRuntime,
	options: RouteOptions,
): Promise<Response> {
	const url = new URL(request.url);

	if (url.pathname === "/" && request.method === "GET") {
		return new Response(DASHBOARD_HTML, {
			headers: { "content-type": "text/html; charset=utf-8" },
		});
	}

	if (url.pathname === "/api/health") return json({ ok: true });

	// A hostile page can POST to a loopback server without a preflight if it uses
	// a "simple" content type, and request.json() parses the body anyway. Require
	// JSON (which forces a preflight) and refuse a foreign Origin, so opening a
	// web page cannot halt Pisen or approve a send.
	if (request.method !== "GET" && request.method !== "HEAD") {
		const origin = request.headers.get("origin");
		const host = request.headers.get("host");
		if (origin && host) {
			let sameOrigin = false;
			try {
				sameOrigin = new URL(origin).host === host;
			} catch {
				sameOrigin = false;
			}
			if (!sameOrigin) return json({ error: "cross-origin request refused" }, 403);
		}
		if (!(request.headers.get("content-type") ?? "").startsWith("application/json")) {
			return json({ error: "content-type must be application/json" }, 415);
		}
	}

	if (!(await authorized(request.headers.get("authorization") ?? undefined, options))) {
		return json({ error: "unauthorized" }, 401);
	}

	if (url.pathname === "/api/status" && request.method === "GET") {
		const usage = await runtime.usage();
		return json({ ...(await runtime.status()), usage, usageTotalTokens: totalTokens(usage) });
	}

	if (url.pathname === "/api/transcript" && request.method === "GET") {
		const requested = Number(url.searchParams.get("limit") ?? 80);
		const limit = Number.isFinite(requested) ? Math.min(Math.max(Math.trunc(requested), 1), 400) : 80;
		const entries = await runtime.transcript(limit);
		return json({ lines: projectTranscript(entries) });
	}

	if (url.pathname === "/api/pending" && request.method === "GET") {
		return json({ pending: await runtime.pending() });
	}

	if (url.pathname === "/api/watches" && request.method === "GET") {
		return json({ watches: await runtime.listWatches() });
	}

	if (url.pathname === "/api/tasks" && request.method === "GET") {
		const tasks = await runtime.listTasks();
		const kpi = await runtime.taskKpi();
		return json({ tasks, kpi, kpiHistory: await runtime.kpiHistory() });
	}

	if (url.pathname === "/api/tasks" && request.method === "POST") {
		const parsed = await readJson(request);
		if (!parsed.ok) return json({ error: "invalid JSON" }, 400);
		const body = asRecord(parsed.body);
		if (!body) return json({ error: "body must be an object" }, 400);
		const title = typeof body.title === "string" ? body.title.trim() : "";
		if (!title) return json({ error: "title is required" }, 400);
		if (body.detail !== undefined && typeof body.detail !== "string") {
			return json({ error: "detail must be a string" }, 400);
		}
		if (
			body.source !== undefined &&
			body.source !== "owner" &&
			body.source !== "pisen"
		) {
			return json({ error: "source must be owner or pisen" }, 400);
		}
		for (const key of ["relatedThreadId", "relatedDraftId"] as const) {
			if (body[key] !== undefined && typeof body[key] !== "string") {
				return json({ error: `${key} must be a string` }, 400);
			}
		}
		let dueAt: number | undefined;
		if (body.dueAt !== undefined) {
			const parsedDue = parseTaskDueAt(body.dueAt);
			if (!parsedDue.ok) return json({ error: "dueAt must be an ISO date or epoch ms" }, 400);
			dueAt = parsedDue.dueAt;
		}
		const outcome = await runtime.addTask(
			{
				title,
				...(typeof body.detail === "string" ? { detail: body.detail } : {}),
				source: typeof body.source === "string" ? body.source : "owner",
				...(dueAt !== undefined ? { dueAt } : {}),
				...(typeof body.relatedThreadId === "string"
					? { relatedThreadId: body.relatedThreadId }
					: {}),
				...(typeof body.relatedDraftId === "string"
					? { relatedDraftId: body.relatedDraftId }
					: {}),
			},
			"api.tasks",
		);
		if (outcome.kind === "invalid") return json({ error: outcome.message }, 400);
		if (outcome.kind === "duplicate") {
			return json({ error: "duplicate task", task: outcome.task }, 409);
		}
		if (outcome.kind === "full") {
			return json({ error: "open task limit reached" }, 409);
		}
		const kpi = await runtime.taskKpi();
		return json({ id: outcome.task.id, task: outcome.task, kpi });
	}

	if (url.pathname === "/api/tasks/status" && request.method === "POST") {
		const parsed = await readJson(request);
		if (!parsed.ok) return json({ error: "invalid JSON" }, 400);
		const body = asRecord(parsed.body);
		let taskId = "";
		if (typeof body?.taskId === "string") taskId = body.taskId.trim();
		else if (typeof body?.id === "string") taskId = body.id.trim();
		if (!taskId) return json({ error: "taskId is required" }, 400);
		if (!isTaskStatus(body?.status)) {
			return json({ error: "status must be open, waiting, ready_for_review, done, or canceled" }, 400);
		}
		if (body?.note !== undefined && typeof body.note !== "string") {
			return json({ error: "note must be a string" }, 400);
		}
		const result = await runtime.setTaskStatus(
			taskId,
			body.status,
			typeof body.note === "string" ? body.note : undefined,
		);
		if (!result) return json({ error: "task not found" }, 404);
		if (result.kind === "invalid") return json({ error: result.message }, 409);
		return json({ task: result.task, kpi: result.kpi });
	}

	if (url.pathname === "/api/watches/check" && request.method === "POST") {
		const parsed = await readOptionalJson(request);
		if (!parsed.ok) return json({ error: "invalid JSON" }, 400);
		if (parsed.body === null || typeof parsed.body !== "object" || Array.isArray(parsed.body)) {
			return json({ error: "body must be an object" }, 400);
		}
		const body = parsed.body as Record<string, unknown>;
		if (body?.watchId !== undefined && typeof body.watchId !== "string") {
			return json({ error: "watchId must be a string" }, 400);
		}
		if (body?.force !== undefined && typeof body.force !== "boolean") {
			return json({ error: "force must be a boolean" }, 400);
		}
		const watchId = typeof body?.watchId === "string" ? body.watchId.trim() : "";
		const result = await runtime.checkDueWatches({
			...(watchId ? { watchId } : {}),
			...(body?.force === true ? { force: true } : {}),
		});
		return json(result);
	}

	if (url.pathname === "/api/say" && request.method === "POST") {
		const parsed = await readJson(request);
		if (!parsed.ok) return json({ error: "invalid JSON" }, 400);
		const body = asRecord(parsed.body);
		const text = typeof body?.text === "string" ? body.text.trim() : "";
		if (!text) return json({ error: "text is required" }, 400);
		if (body?.asTask !== undefined && typeof body.asTask !== "boolean") {
			return json({ error: "asTask must be a boolean" }, 400);
		}
		try {
			const submission = await runtime.say(text, {
				steer: body?.steer === true,
				...(body?.asTask === true ? { asTask: true } : {}),
			});
			return json({ id: String(submission.id), accepted: true }, 202);
		} catch (error) {
			if (error instanceof TaskLimitError) return json({ error: error.message }, 409);
			if (error instanceof TaskInputError) return json({ error: error.message }, 400);
			return json({ error: "failed to submit request" }, 500);
		}
	}

	if (url.pathname === "/api/motion" && request.method === "POST") {
		const parsed = await readJson(request);
		if (!parsed.ok) return json({ error: "invalid JSON" }, 400);
		const motion = asRecord(parsed.body)?.motion;
		if (typeof motion !== "string" || !MOTIONS.has(motion as Motion)) {
			return json({ error: "unknown motion" }, 400);
		}
		const submission = await runtime.run(motion as Motion);
		return json({ id: String(submission.id), accepted: true }, 202);
	}

	if (url.pathname === "/api/event" && request.method === "POST") {
		const parsed = await readJson(request);
		if (!parsed.ok) return json({ error: "invalid JSON" }, 400);
		const body = asRecord(parsed.body);
		const source = typeof body?.source === "string" ? body.source.trim() : "";
		const type = typeof body?.type === "string" ? body.type.trim() : "";
		const summary = typeof body?.summary === "string" ? body.summary.trim() : "";
		if (!source || !type || !summary) {
			return json({ error: "source, type, and summary are required" }, 400);
		}
		if (
			source.length > EVENT_SOURCE_MAX ||
			type.length > EVENT_TYPE_MAX ||
			summary.length > EVENT_SUMMARY_MAX
		) {
			return json({ error: "event field too large" }, 400);
		}
		const rawData = body?.data;
		if (rawData !== undefined) {
			if (rawData === null || typeof rawData !== "object" || Array.isArray(rawData)) {
				return json({ error: "data must be a JSON object" }, 400);
			}
		}
		const data = rawData as Record<string, unknown> | undefined;
		if (data !== undefined) {
			let encoded: number;
			try {
				encoded = encoder.encode(JSON.stringify(data)).length;
			} catch {
				return json({ error: "data must be JSON-serializable" }, 400);
			}
			if (encoded > EVENT_DATA_MAX_BYTES) {
				return json({ error: "data too large" }, 400);
			}
		}
		if (body?.steer !== undefined && typeof body.steer !== "boolean") {
			return json({ error: "steer must be a boolean" }, 400);
		}
		const submission = await runtime.triggerEvent({
			source,
			type,
			summary,
			...(data !== undefined ? { data: data as unknown as JsonObject } : {}),
			...(body?.steer === true ? { steer: true } : {}),
		});
		return json({ id: String(submission.id), accepted: true }, 202);
	}

	if (url.pathname === "/api/approve" && request.method === "POST") {
		const parsed = await readJson(request);
		if (!parsed.ok) return json({ error: "invalid JSON" }, 400);
		const body = asRecord(parsed.body);
		if (typeof body?.taskId !== "string" || typeof body.allow !== "boolean") {
			return json({ error: "taskId and allow are required" }, 400);
		}
		const result = await runtime.approve(
			body.taskId,
			body.allow,
			typeof body.note === "string" ? body.note : undefined,
		);
		return json({ result });
	}

	if (url.pathname === "/api/compact" && request.method === "POST") {
		const parsed = await readJson(request);
		if (!parsed.ok) return json({ error: "invalid JSON" }, 400);
		const instructions = asRecord(parsed.body)?.instructions;
		const result = await runtime.compact(
			typeof instructions === "string" && instructions.trim() ? instructions : undefined,
		);
		return json(result);
	}

	if (url.pathname === "/api/handoff" && request.method === "POST") {
		const parsed = await readJson(request);
		if (!parsed.ok) return json({ error: "invalid JSON" }, 400);
		const note = asRecord(parsed.body)?.note;
		if (typeof note !== "string" || !note.trim()) {
			return json({ error: "note is required" }, 400);
		}
		await runtime.handoff(note.trim());
		return json({ reset: true });
	}

	if (url.pathname === "/api/halt" && request.method === "POST") {
		const parsed = await readJson(request);
		const reason = parsed.ok ? asRecord(parsed.body)?.reason : undefined;
		await runtime.halt(typeof reason === "string" ? reason : undefined);
		return json({ halted: true });
	}

	if (url.pathname === "/api/resume" && request.method === "POST") {
		await runtime.unhalt();
		return json({ halted: false });
	}

	return json({ error: "not found" }, 404);
}
