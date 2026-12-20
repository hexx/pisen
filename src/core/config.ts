/** How much thinking Pisen may spend on a turn. */
export type ThinkingLevel = "minimal" | "low" | "medium" | "high";

/** Everything the Owner configured, in one place. Secrets live in the environment, never here. */
export type PisenConfig = {
	owner: { name: string; email: string };
	timezone: string;
	model: {
		/**
		 * Model id. The deployed Worker reads `PISEN_CONFIG` and uses Workers AI
		 * through the `AI` binding, so this must be a Workers AI model id (for
		 * example `@cf/...` or an AI Gateway catalog id). The local Eval CLI
		 * (`npm run eval`) reads `pisen.config.json` and calls OpenAI directly
		 * (ADR-0012), so there this is an OpenAI model id.
		 */
		id: string;
		thinkingLevel: ThinkingLevel;
	};
	mcp: { gmail: string; calendar: string; tasks: string };
	/** Local times, `HH:MM`, in `timezone`. */
	schedule: { digest: string; sweep: string; dreaming: string };
	limits: { draftsPerSweep: number; dailyToolCalls: number; followupsPerDay: number };
	/** What makes a thread count toward the secondary KPI. */
	unanswered: { ageHours: number; excludeLabels: string[]; ignoreSenders: string[] };
	/** Task Goal limits: active task cap and the no-progress threshold for stale tasks. */
	tasks: { maxOpen: number; staleHours: number };
	/** Prompt-driven web site and RSS/Atom watch settings. */
	watch: {
		enabled: boolean;
		maxWatches: number;
		minIntervalMinutes: number;
		maxBodyBytes: number;
		/** Hosts explicitly trusted for add_watch/update_watch without an Approval. */
		allowedHosts: string[];
	};
};

/**
 * Defaults shared by tests and the local Eval CLI. `gpt-5.4-mini` is an OpenAI
 * model id for `npm run eval`; the deployed Worker must override `model.id` in
 * `PISEN_CONFIG` with a Workers AI model id (for example `@cf/...`).
 */
export const DEFAULT_CONFIG: PisenConfig = {
	owner: { name: "Owner", email: "owner@example.com" },
	timezone: "Asia/Tokyo",
	// OpenAI id for local Evals; Worker deployment needs a Workers AI id.
	model: { id: "gpt-5.4-mini", thinkingLevel: "low" },
	mcp: {
		gmail: "https://gmailmcp.googleapis.com/mcp/v1",
		calendar: "https://calendarmcp.googleapis.com/mcp/v1",
		tasks: "https://tasksmcp.googleapis.com/mcp/v1",
	},
	schedule: { digest: "07:00", sweep: "17:00", dreaming: "23:30" },
	limits: { draftsPerSweep: 10, dailyToolCalls: 200, followupsPerDay: 8 },
	unanswered: {
		ageHours: 24,
		excludeLabels: ["CATEGORY_PROMOTIONS", "CATEGORY_UPDATES", "CATEGORY_SOCIAL", "CATEGORY_FORUMS"],
		ignoreSenders: [],
	},
	tasks: { maxOpen: 30, staleHours: 24 },
	watch: {
		enabled: true,
		maxWatches: 20,
		minIntervalMinutes: 30,
		maxBodyBytes: 512_000,
		allowedHosts: [],
	},
};

function merge<T extends Record<string, unknown>>(base: T, patch: unknown): T {
	if (patch === null || typeof patch !== "object") return base;
	const merged: Record<string, unknown> = { ...base };
	for (const [key, value] of Object.entries(patch as Record<string, unknown>)) {
		const current = (base as Record<string, unknown>)[key];
		merged[key] =
			value !== null &&
			typeof value === "object" &&
			!Array.isArray(value) &&
			current !== null &&
			typeof current === "object" &&
			!Array.isArray(current)
				? merge(current as Record<string, unknown>, value)
				: value;
	}
	return merged as T;
}

export class ConfigurationError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "ConfigurationError";
	}
}

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

/**
 * Reject a config that would fail later, at a confusing moment: a bad timezone
 * crashes the scheduler, and a bad limit silently disables the budget.
 */
function validate(config: PisenConfig): PisenConfig {
	const problems: string[] = [];
	try {
		new Intl.DateTimeFormat("en-CA", { timeZone: config.timezone }).format(new Date());
	} catch {
		problems.push(`timezone: 不明なタイムゾーンです（${String(config.timezone)}）`);
	}
	if (!config.owner.email.includes("@")) problems.push("owner.email: メールアドレスが必要です");
	for (const [key, value] of Object.entries(config.schedule)) {
		if (typeof value !== "string" || !HHMM.test(value)) {
			problems.push(`schedule.${key}: HH:MM 形式で指定してください（${String(value)}）`);
		}
	}
	for (const [key, value] of Object.entries(config.limits)) {
		if (!Number.isInteger(value) || value <= 0) {
			problems.push(`limits.${key}: 1以上の整数にしてください（${String(value)}）`);
		}
	}
	if (config.tasks === null || typeof config.tasks !== "object" || Array.isArray(config.tasks)) {
		problems.push("tasks: オブジェクトが必要です");
	} else {
		if (!Number.isInteger(config.tasks.maxOpen) || config.tasks.maxOpen <= 0) {
			problems.push(`tasks.maxOpen: 1以上の整数にしてください（${String(config.tasks.maxOpen)}）`);
		}
		if (
			typeof config.tasks.staleHours !== "number" ||
			!Number.isFinite(config.tasks.staleHours) ||
			config.tasks.staleHours <= 0
		) {
			problems.push(`tasks.staleHours: 0より大きい数値にしてください（${String(config.tasks.staleHours)}）`);
		}
	}
	for (const key of ["maxWatches", "minIntervalMinutes", "maxBodyBytes"] as const) {
		const value = config.watch[key];
		if (!Number.isInteger(value) || value <= 0) {
			problems.push(`watch.${key}: 1以上の整数にしてください（${String(value)}）`);
		}
	}
	if (typeof config.watch.enabled !== "boolean") {
		problems.push(`watch.enabled: true または false にしてください（${String(config.watch.enabled)}）`);
	}
	if (
		!Array.isArray(config.watch.allowedHosts) ||
		config.watch.allowedHosts.some((host) => typeof host !== "string" || !host.trim())
	) {
		problems.push("watch.allowedHosts: 空でない文字列の配列にしてください");
	}
	if (!config.model.id.trim()) {
		problems.push("model: id が必要です");
	}
	for (const [key, url] of Object.entries(config.mcp)) {
		try {
			const parsed = new URL(url);
			if (parsed.protocol !== "https:") problems.push(`mcp.${key}: https の URL が必要です`);
		} catch {
			problems.push(`mcp.${key}: URL として解釈できません（${String(url)}）`);
		}
	}
	if (problems.length > 0) {
		throw new ConfigurationError(`設定に問題があります:\n- ${problems.join("\n- ")}`);
	}
	return config;
}

/** Merge a partial config file over the defaults, then prove the result is usable. */
export function resolveConfig(patch: unknown): PisenConfig {
	const merged = merge(DEFAULT_CONFIG as unknown as Record<string, unknown>, patch) as unknown;
	return validate(merged as PisenConfig);
}

/** Today's date in the Owner's timezone, as `YYYY-MM-DD`. */
export function todayIn(timezone: string, now: number = Date.now()): string {
	return new Intl.DateTimeFormat("en-CA", {
		timeZone: timezone,
		year: "numeric",
		month: "2-digit",
		day: "2-digit",
	}).format(new Date(now));
}
