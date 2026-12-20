import type { UsageState } from "@earendil-works/pi-durable";

/**
 * Total tokens spent across every model and tool bucket in the Session's
 * usage ledger. The ledger itself is keyed by provider/model and tool name;
 * this is the single number the dashboard shows.
 */
export function totalTokens(state: UsageState): number {
	let total = 0;
	for (const bucket of [state.models, state.tools]) {
		for (const usage of Object.values(bucket)) {
			const count = (usage as { totalTokens?: unknown }).totalTokens;
			if (typeof count === "number" && Number.isFinite(count)) total += count;
		}
	}
	return total;
}
