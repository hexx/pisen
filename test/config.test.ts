import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { DEFAULT_CONFIG, resolveConfig, todayIn } from "../src/core/config.ts";
import { motionsAt } from "../src/core/motions.ts";

describe("config", () => {
	it("merges a partial file over the defaults without dropping siblings", () => {
		const config = resolveConfig({
			owner: { email: "me@example.com" },
			schedule: { digest: "06:30" },
			limits: { dailyToolCalls: 5 },
		});

		expect(config.owner.email).toBe("me@example.com");
		expect(config.owner.name).toBe(DEFAULT_CONFIG.owner.name);
		expect(config.schedule.digest).toBe("06:30");
		expect(config.schedule.sweep).toBe(DEFAULT_CONFIG.schedule.sweep);
		expect(config.limits.dailyToolCalls).toBe(5);
		expect(config.limits.draftsPerSweep).toBe(DEFAULT_CONFIG.limits.draftsPerSweep);
	});

	it("refuses a config that would fail later", () => {
		expect(() => resolveConfig({ timezone: "Mars/Olympus" })).toThrow(/timezone/);
		expect(() => resolveConfig({ limits: { dailyToolCalls: 0 } })).toThrow(/limits\.dailyToolCalls/);
		expect(() => resolveConfig({ limits: { followupsPerDay: 0 } })).toThrow(/limits\.followupsPerDay/);
		expect(() => resolveConfig({ schedule: { digest: "7am" } })).toThrow(/schedule\.digest/);
		expect(() => resolveConfig({ owner: { email: "not-an-address" } })).toThrow(/owner\.email/);
		expect(() => resolveConfig({ mcp: { gmail: "http://gmailmcp.googleapis.com/x" } })).toThrow(/https/);
		expect(() => resolveConfig({ watch: { maxWatches: 0 } })).toThrow(/watch\.maxWatches/);
		expect(() => resolveConfig({ watch: { enabled: "false" } })).toThrow(/watch\.enabled/);
		expect(() => resolveConfig({ watch: { allowedHosts: [""] } })).toThrow(/watch\.allowedHosts/);
		expect(() => resolveConfig({ tasks: { maxOpen: 0 } })).toThrow(/tasks\.maxOpen/);
		expect(() => resolveConfig({ tasks: { staleHours: 0 } })).toThrow(/tasks\.staleHours/);
		expect(() => resolveConfig({ tasks: null })).toThrow(/tasks/);
		expect(() => resolveConfig({ tasks: { staleHours: "24" } })).toThrow(/tasks\.staleHours/);
	});

	it("defaults the Google Tasks MCP endpoint", () => {
		expect(DEFAULT_CONFIG.mcp.tasks).toBe("https://tasksmcp.googleapis.com/mcp/v1");
		expect(() => resolveConfig({ mcp: { tasks: "http://tasksmcp.googleapis.com/mcp/v1" } })).toThrow(/https/);
	});

	it("defaults and merges task limits", () => {
		expect(DEFAULT_CONFIG.tasks).toEqual({ maxOpen: 30, staleHours: 24 });
		const merged = resolveConfig({ tasks: { maxOpen: 5 } });
		expect(merged.tasks).toEqual({ maxOpen: 5, staleHours: 24 });
	});

	it("treats a missing patch as the defaults", () => {
		expect(resolveConfig(undefined)).toEqual(DEFAULT_CONFIG);
	});

	it("names today in the Owner's timezone", () => {
		const at = Date.UTC(2026, 11, 12, 20, 0); // 2026-12-13 05:00 in Tokyo
		expect(todayIn("Asia/Tokyo", at)).toBe("2026-12-13");
		expect(todayIn("UTC", at)).toBe("2026-12-12");
	});

});

describe("wrangler cron triggers", () => {
	it("match DEFAULT_CONFIG.schedule one-to-one for digest, sweep, and dreaming, plus the hourly watch sweep", () => {
		const raw = readFileSync(resolve(process.cwd(), "wrangler.jsonc"), "utf8");
		const withoutComments = raw
			.split("\n")
			.filter((line) => !line.trim().startsWith("//"))
			.join("\n");
		const parsed = JSON.parse(withoutComments) as { triggers?: { crons?: string[] } };
		const crons = parsed.triggers?.crons ?? [];
		expect(new Set(crons).size).toBe(4);
		expect(crons).toContain("0 * * * *");

		const expected: Record<string, "digest" | "sweep" | "dreaming"> = {
			"0 22 * * *": "digest",
			"0 8 * * *": "sweep",
			"30 14 * * *": "dreaming",
		};
		expect([...crons].sort()).toEqual([...Object.keys(expected), "0 * * * *"].sort());

		const triggered: string[] = [];
		for (const [cron, motion] of Object.entries(expected)) {
			expect(crons).toContain(cron);
			const [minute, hour] = cron.split(/\s+/).map(Number);
			const at = Date.UTC(2026, 0, 15, hour, minute);
			const motions = motionsAt(DEFAULT_CONFIG, at);
			expect(motions).toEqual([motion]);
			triggered.push(...motions);
		}
		expect(triggered.sort()).toEqual(["digest", "dreaming", "sweep"]);
	});
});
