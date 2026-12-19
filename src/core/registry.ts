import {
	createRegistry,
	type Extension,
	type Registry,
} from "@earendil-works/pi-durable";
import { budgeted } from "./budget.ts";
import type { PisenConfig } from "./config.ts";
import { followupsExtension } from "./extensions/followups.ts";
import { goalExtension } from "./extensions/goal.ts";
import { memoryExtension } from "./extensions/memory.ts";
import { pisenToolsExtension } from "./extensions/pisen-tools.ts";
import { personaExtension } from "./extensions/persona.ts";
import { policyExtension } from "./extensions/policy.ts";
import { watchExtension } from "./extensions/watch.ts";
import { createMcpExtension } from "./mcp/bridge.ts";
import type { ToolSource } from "./mcp/contract.ts";
import { traceExtension, type TraceSink } from "./trace.ts";

/** Charge every tool of an extension to the day's budget, Pisen's own tools included. */
function chargeTools(extension: Extension, config: PisenConfig): Extension {
	if (!extension.tools?.length) return extension;
	return { ...extension, tools: extension.tools.map((tool) => budgeted(tool, config)) };
}

export type RegistryOptions = {
	readonly onTrace?: TraceSink;
	/** Called after a follow-up reservation changes, with the earliest remaining time. */
	readonly onFollowupsChanged?: (nextAt: number | undefined) => void | Promise<void>;
};

/**
 * Everything Pisen is, as pi extensions: who it is, what it remembers, what it
 * may do, and the tools it has. Both hosts build this same registry, so a host
 * cannot grant itself a capability the other one does not have.
 */
export async function createPisenRegistry(
	config: PisenConfig,
	sources: readonly ToolSource[],
	extra: readonly Extension[] = [],
	options: RegistryOptions = {},
): Promise<Registry> {
	const registry = createRegistry();
	const extensions = [
		personaExtension(config),
		memoryExtension(),
		goalExtension(config, { ...(options.onTrace ? { onTrace: options.onTrace } : {}) }),
		watchExtension(config),
		followupsExtension(config, { ...(options.onFollowupsChanged ? { onFollowupsChanged: options.onFollowupsChanged } : {}) }),
		policyExtension(config, options.onTrace),
		...(options.onTrace ? [traceExtension(config, options.onTrace)] : []),
		pisenToolsExtension(config),
		await createMcpExtension(sources, config),
		...extra,
	];
	for (const extension of extensions) registry.install(chargeTools(extension, config));
	return registry;
}
