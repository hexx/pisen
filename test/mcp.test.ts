import { describe, expect, it } from "vitest";
import { assertGoogleMcpUrl } from "../src/core/mcp/origins.ts";
import { settledSources } from "../src/hosts/worker/mcp.ts";

describe("the Google MCP origin allowlist", () => {
	it("refuses to send a Google token to any host but Google's", () => {
		// The URL comes from an editable config value, so the allowlist is what
		// keeps a typo from exfiltrating the access token.
		expect(() => assertGoogleMcpUrl("https://evil.example/mcp")).toThrow(/Google のサーバー/);
		expect(() => assertGoogleMcpUrl("https://gmailmcp.googleapis.com/mcp/v1")).not.toThrow();
		expect(() => assertGoogleMcpUrl("https://calendarmcp.googleapis.com/mcp/v1")).not.toThrow();
		expect(() => assertGoogleMcpUrl("https://tasksmcp.googleapis.com/mcp/v1")).not.toThrow();
	});
});

describe("settled MCP sources", () => {
	function fakeMcp(toolsByServer: Record<string, string[]>) {
		return {
			waitForConnections: async () => undefined,
			listTools: ({ serverId }: { serverId: string }) =>
				(toolsByServer[serverId] ?? []).map((name) => ({ name })),
		} as unknown as Parameters<typeof settledSources>[0];
	}

	it("omits an optional server that is not ready instead of failing the host", async () => {
		const mcp = fakeMcp({ gmail: ["search_threads"], calendar: ["list_events"] });
		const sources = await settledSources(mcp, ["gmail", "calendar", "tasks"], {
			optional: ["tasks"],
		});
		expect(sources.map((source) => source.id)).toEqual(["gmail", "calendar"]);
	});

	it("still fails when a required server has no tools", async () => {
		const mcp = fakeMcp({ gmail: ["search_threads"] });
		await expect(settledSources(mcp, ["gmail", "calendar"], { optional: ["tasks"] })).rejects.toThrow(
			/calendar の MCP ツール/,
		);
	});
});
