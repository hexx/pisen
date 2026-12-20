import { DurableObject } from "cloudflare:workers";
import { createModels } from "@earendil-works/pi-ai/models";
import { Harness } from "@earendil-works/pi-durable";
import { PiHarness } from "agents/harness/pi";
import { Lifecycle } from "agents/lifecycle";
import { MCPClientManager, type MCPServerSettlement } from "agents/mcp/client";
import { createAI } from "agents/models/pi-ai";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { resolveConfig, type PisenConfig } from "../../core/config.ts";
import { assertGoogleMcpUrl } from "../../core/mcp/origins.ts";
import { motionsAt } from "../../core/motions.ts";
import { createPisenRegistry } from "../../core/registry.ts";
import { PisenRuntime, pisenHarnessSettings } from "../../core/runtime.ts";
import { emitTrace, traceReportEvent } from "../../core/trace.ts";
import { handleRequest } from "../../routes.ts";
import { GoogleOAuthProvider, tokenFingerprint } from "./google-provider.ts";
import { settledSources } from "./mcp.ts";
import { FollowupWake } from "./followups.ts";
import { DurableTrace } from "./trace.ts";

/** Minimum spacing between reconnect attempts for an optional Google MCP server (Tasks). */
export const OPTIONAL_MCP_RETRY_MS = 60 * 60 * 1000;

export interface Env {
	AI: Ai;
	Pisen: DurableObjectNamespace<Pisen>;
	/** `PisenConfig` as JSON. Secrets are separate bindings, never here. */
	PISEN_CONFIG?: string;
	/** Required: without it every API route refuses to serve. */
	PISEN_TOKEN?: string;
	/** The Worker's public origin, used to build the OAuth callback URL. */
	PISEN_CALLBACK?: string;
	GOOGLE_CLIENT_ID: string;
	GOOGLE_CLIENT_SECRET: string;
	GOOGLE_REFRESH_TOKEN: string;
}

/**
 * Pisen on Cloudflare: `PiHarness` owns the durable session in this object's
 * SQLite, `MCPClientManager` owns the Google connections and their OAuth, and
 * `Lifecycle` wakes the object for pi's sleeps and timers.
 */
export class Pisen extends DurableObject<Env> {
	readonly #config: PisenConfig;
	readonly #modelProvider: string;
	readonly #ai: ReturnType<typeof createAI>;
	readonly #mcp: MCPClientManager;
	readonly #harness: PiHarness;
	readonly #followupWake: FollowupWake;
	readonly #callbackUrl: string;
	readonly #refreshToken: string;
	readonly #trace: DurableTrace;
	#followupSync: Promise<void> = Promise.resolve();
	readonly lifecycle: Lifecycle;

	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env);
		this.#ai = createAI({ binding: env.AI });
		const configured = resolveConfig(
			this.env.PISEN_CONFIG ? (JSON.parse(this.env.PISEN_CONFIG) as unknown) : {},
		);
		// Workers AI is the only provider here. Keep the model id this binding
		// actually produced so `root()` asks for a model the harness has.
		const defaultModel = this.#ai(configured.model.id);
		this.#config = {
			...configured,
			model: { ...configured.model, id: defaultModel.id },
		};
		this.#modelProvider = defaultModel.provider;
		this.#callbackUrl = `${(env.PISEN_CALLBACK ?? "https://pisen.invalid").replace(/\/$/, "")}/oauth/callback`;
		this.#refreshToken = env.GOOGLE_REFRESH_TOKEN;
		this.#trace = new DurableTrace(this.ctx.storage);

		this.#mcp = new MCPClientManager("pisen", "0.1.0", {
			createAuthProvider: () =>
				new GoogleOAuthProvider({
					clientId: env.GOOGLE_CLIENT_ID,
					clientSecret: env.GOOGLE_CLIENT_SECRET,
					refreshToken: env.GOOGLE_REFRESH_TOKEN,
					callbackUrl: this.#callbackUrl,
					read: (key) => this.ctx.storage.get(`pisen:${key}`),
					write: (key, value) => this.ctx.storage.put(`pisen:${key}`, value),
				}),
		});

		this.#followupWake = new FollowupWake(async () => this.#runtime());

		this.#harness = new PiHarness({
			harness: async ({ storage, context, instrument }) => {
				const models = createModels();
				models.setProvider(this.#ai.provider);
				const google = await this.#connectGoogle();
				const sources = await settledSources(
					this.#mcp,
					[...google.required, ...google.optional],
					{ optional: google.optional },
				).catch((error) => {
					console.error("[pisen] Google MCP source not ready; the next wake will retry", error);
					throw error;
				});
				const registry = await createPisenRegistry(this.#config, sources, [], {
					onTrace: (event) => this.#trace.emit(event),
					onFollowupsChanged: () => this.#syncFollowupWake(),
				});
				return Harness.open(
					storage,
					instrument({
						models,
						registry,
						settings: pisenHarnessSettings(),
						onReport: (report) => {
							void emitTrace((event) => this.#trace.emit(event), traceReportEvent(report));
						},
					}),
					context,
				);
			},
			defaults: {
				model: defaultModel,
				thinkingLevel: this.#config.model.thinkingLevel,
			},
		});

		this.lifecycle = Lifecycle.install(this)
			.use(this.#mcp)
			.use(this.#harness)
			.use(this.#followupWake);
	}

	/** Arm the follow-up wake from durable state when the object starts. */
	async onStart(): Promise<void> {
		try {
			await this.#syncFollowupWake();
		} catch (error) {
			// A failed startup leaves any queued follow-up job due, so Lifecycle's
			// fallback wake retries it instead of losing the reminder forever.
			console.error("[pisen] failed to arm follow-up wake on start", error);
		}
	}

	/**
	 * Serialize re-reads of the reservation document before arming the job, so
	 * two concurrent schedule/cancel calls cannot install an older wake time
	 * after a newer one.
	 */
	#syncFollowupWake(): Promise<void> {
		const run = this.#followupSync.catch(() => undefined).then(async () => {
			const runtime = await this.#runtime();
			await this.#followupWake.arm(await runtime.nextFollowupAt());
		});
		this.#followupSync = run;
		return run;
	}

	async #runtime(): Promise<PisenRuntime> {
		return PisenRuntime.attach(
			await this.#harness.pi(),
			this.#config,
			BACKGROUND_CONTEXT,
			{
				onTrace: (event) => this.#trace.emit(event),
				modelProvider: this.#modelProvider,
				onFollowupsChanged: () => this.#syncFollowupWake(),
			},
		);
	}

	/**
	 * Register and connect each Google server on first open. `MCPClientManager`
	 * persists the registrations, so a restored object skips this and only waits
	 * for its connections. Gmail and Calendar are required; Tasks needs an extra
	 * OAuth scope, so its failure is isolated and retried on a later wake.
	 */
	async #connectGoogle(): Promise<{ required: string[]; optional: string[] }> {
		const required: Array<[string, string]> = [
			["gmail", this.#config.mcp.gmail],
			["calendar", this.#config.mcp.calendar],
		];
		const optional: Array<[string, string]> = [["tasks", this.#config.mcp.tasks]];
		for (const [, url] of required) {
			// Never hand the Google token to a host the config names but Google
			// does not own.
			assertGoogleMcpUrl(url);
		}
		const known = new Set(this.#mcp.listServers().map((server) => server.id));
		for (const [id, url] of required) {
			await this.#connectGoogleServer(id, url, known);
		}
		for (const [id, url] of optional) {
			if (this.#mcp.listTools({ serverId: id }).length > 0) continue;
			const key = `pisen:mcp-attempt:${id}:${await tokenFingerprint(this.#refreshToken)}`;
			const last = await this.ctx.storage.get<number>(key);
			const now = Date.now();
			if (last !== undefined && now - last < OPTIONAL_MCP_RETRY_MS) {
				// A missing Tasks scope must not retry (and spend Google API calls)
				// on every wake; the next hourly-or-later wake tries again.
				continue;
			}
			await this.ctx.storage.put(key, now);
			try {
				assertGoogleMcpUrl(url);
				const settlement = await this.#connectGoogleServer(id, url, known, true);
				if (settlement?.state === "failed") {
					console.error(
						`[pisen] optional Google MCP server ${id} failed to connect (${settlement.phase}): ${settlement.error.slice(0, 300)}`,
					);
				} else if (settlement?.state === "authenticating") {
					console.error(
						`[pisen] optional Google MCP server ${id} requires authorization`,
					);
				}
			} catch (error) {
				console.error(
					`[pisen] optional Google MCP server ${id} is not ready; continuing without it`,
					error,
				);
			}
		}
		return {
			required: required.map(([id]) => id),
			optional: optional.map(([id]) => id),
		};
	}

	async #connectGoogleServer(
		id: string,
		url: string,
		known: Set<string>,
		optional = false,
	): Promise<MCPServerSettlement | undefined> {
		if (!known.has(id)) {
			await this.#mcp.registerServer(id, {
				url,
				name: id,
				callbackUrl: this.#callbackUrl,
				...(optional ? { retry: { maxAttempts: 1, baseDelayMs: 500, maxDelayMs: 1_000 } } : {}),
			});
		}
		// A server that was registered but never discovered (its first attempt
		// failed) is retried here rather than staying tool-less forever.
		if (this.#mcp.listTools({ serverId: id }).length === 0) {
			return await this.#mcp.connectAndDiscover(id);
		}
		return undefined;
	}

	async fetch(request: Request): Promise<Response> {
		const { pathname } = new URL(request.url);
		// Answer liveness before touching the harness: opening it connects to
		// Google, and a slow dependency must not make health look down.
		if (pathname === "/api/health") {
			return new Response(JSON.stringify({ ok: true }), {
				headers: { "content-type": "application/json" },
			});
		}
		// Fail closed. A public host without a token must not expose the kill
		// switch, the transcript, or `/api/approve`.
		const token = this.env.PISEN_TOKEN;
		if (!token) {
			return new Response(
				JSON.stringify({ error: "PISEN_TOKEN is not configured on this Worker" }),
				{ status: 503, headers: { "content-type": "application/json" } },
			);
		}

		return handleRequest(request, await this.#runtime(), { token });
	}
}

export default {
	async fetch(request: Request, env: Env): Promise<Response> {
		return env.Pisen.getByName("owner").fetch(request);
	},

	/** Match the scheduled wall clock to configured Motions and the shared hourly watch sweep. */
	async scheduled(controller: ScheduledController, env: Env): Promise<void> {
		const config = resolveConfig(
			env.PISEN_CONFIG ? (JSON.parse(env.PISEN_CONFIG) as unknown) : {},
		);
		const motions = motionsAt(config, controller.scheduledTime);
		// An empty match is normal for the hourly watch cron; do not log it as an error.
		if (!env.PISEN_TOKEN) {
			if (motions.length > 0 || config.watch.enabled) {
				console.error(
					`[pisen] PISEN_TOKEN が未設定のため${motions.length > 0 ? ` ${motions.join(", ")} の起動` : "監視チェック"}を実行できません。`,
				);
			}
			return;
		}
		for (const motion of motions) {
			try {
				const response = await env.Pisen.getByName("owner").fetch(
					new Request("https://pisen.invalid/api/motion", {
						method: "POST",
						headers: {
							"content-type": "application/json",
							authorization: `Bearer ${env.PISEN_TOKEN}`,
						},
						body: JSON.stringify({ motion }),
					}),
				);
				if (!response.ok) {
					console.error(`[pisen] ${motion} を起動できませんでした: ${response.status}`);
				}
			} catch (error) {
				console.error(`[pisen] ${motion} の起動に失敗しました`, error);
			}
		}
		// Watch checks are isolated from scheduled Motions: a failing site or
		// transport must not prevent digest/sweep/dreaming from starting.
		if (config.watch.enabled) {
			try {
				const response = await env.Pisen.getByName("owner").fetch(
					new Request("https://pisen.invalid/api/watches/check", {
						method: "POST",
						headers: {
							"content-type": "application/json",
							authorization: `Bearer ${env.PISEN_TOKEN}`,
						},
						body: JSON.stringify({}),
					}),
				);
				if (!response.ok) {
					console.error(`[pisen] 監視チェックに失敗しました: ${response.status}`);
				}
			} catch (error) {
				console.error("[pisen] 監視チェックの実行に失敗しました", error);
			}
		}
	},
};
