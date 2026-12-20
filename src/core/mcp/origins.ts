/**
 * The only origins allowed to receive a Google access token. The URLs come from
 * an editable config file, so this allowlist is what stops a typo — or a hostile
 * edit — from shipping the bearer token somewhere else.
 */
export const GOOGLE_MCP_HOSTS = new Set([
	"gmailmcp.googleapis.com",
	"calendarmcp.googleapis.com",
	"tasksmcp.googleapis.com",
]);

/** Parse a configured MCP URL and prove it is one Google's servers could own. */
export function assertGoogleMcpUrl(raw: string): URL {
	let url: URL;
	try {
		url = new URL(raw);
	} catch {
		throw new Error(`MCP の URL として解釈できません: ${raw}`);
	}
	if (url.protocol !== "https:") {
		throw new Error(`Google の MCP は https でのみ接続します: ${raw}`);
	}
	if (!GOOGLE_MCP_HOSTS.has(url.host)) {
		throw new Error(
			`${url.host} には接続しません。MCP の URL は Google のサーバー（${[...GOOGLE_MCP_HOSTS].join(", ")}）だけを許可しています。`,
		);
	}
	return url;
}
