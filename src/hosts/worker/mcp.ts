import type { Context } from "@earendil-works/chord/context";
import type { JsonObject } from "@earendil-works/pi-durable";
import type { MCPClientManager } from "agents/mcp/client";
import type { McpCallResult, McpContent, McpToolInfo, ToolSource } from "../../core/mcp/contract.ts";

/**
 * `MCPClientManager` as a `ToolSource`. The manager owns the connection, the
 * OAuth flow, and the persisted server list; Pisen only sees tools.
 */
export class WorkerToolSource implements ToolSource {
	readonly id: string;
	readonly #mcp: MCPClientManager;

	constructor(mcp: MCPClientManager, serverId: string) {
		this.#mcp = mcp;
		this.id = serverId;
	}

	async list(): Promise<McpToolInfo[]> {
		const tools = this.#mcp.listTools({ serverId: this.id }) as Array<{
			name: string;
			description?: string;
			inputSchema?: JsonObject;
			annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
		}>;
		return tools.map((tool) => ({
			server: this.id,
			name: tool.name,
			description: tool.description ?? "",
			inputSchema: tool.inputSchema ?? { type: "object", properties: {} },
			readOnly: tool.annotations?.readOnlyHint === true,
			destructive: tool.annotations?.destructiveHint === true,
		}));
	}

	async call(tool: string, args: JsonObject, _context: Context): Promise<McpCallResult> {
		const result = (await this.#mcp.callTool({
			name: tool,
			arguments: args,
			serverId: this.id,
		})) as { content?: McpContent[]; isError?: boolean };
		return { content: result.content ?? [], isError: result.isError === true };
	}
}

/**
 * Wait for restored connections before the harness reads the tool list. A
 * required server with no tools is not silently skipped: throwing makes the
 * harness factory fail, and pi retries it on the next operation, so a slow
 * connection does not leave the registry permanently missing Gmail. Optional
 * servers (Google Tasks, which needs an extra OAuth scope) are omitted until a
 * later wake connects them, so they cannot take down Gmail and Calendar.
 */
export async function settledSources(
	mcp: MCPClientManager,
	servers: readonly string[],
	options: { optional?: readonly string[] } = {},
): Promise<WorkerToolSource[]> {
	await mcp.waitForConnections({ timeout: 10_000 }).catch(() => undefined);
	const optional = new Set(options.optional ?? []);
	const sources: WorkerToolSource[] = [];
	for (const server of servers) {
		const source = new WorkerToolSource(mcp, server);
		if ((await source.list()).length > 0) {
			sources.push(source);
			continue;
		}
		if (optional.has(server)) {
			console.error(`[pisen] optional MCP server ${server} is not ready; continuing without it`);
			continue;
		}
		throw new Error(`${source.id} の MCP ツールがまだ読めません。次回の操作で再試行します。`);
	}
	return sources;
}
