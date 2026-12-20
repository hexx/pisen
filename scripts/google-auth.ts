import { createServer } from "node:http";
import { chmod, mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";

/**
 * One-time Operator tool: mint the refresh token the Worker keeps as
 * GOOGLE_REFRESH_TOKEN. The Worker itself never runs a browser flow.
 */
const SCOPES = [
	"https://www.googleapis.com/auth/gmail.readonly",
	"https://www.googleapis.com/auth/gmail.compose",
	"https://www.googleapis.com/auth/gmail.modify",
	"https://www.googleapis.com/auth/calendar.calendarlist.readonly",
	"https://www.googleapis.com/auth/calendar.events.freebusy",
	"https://www.googleapis.com/auth/calendar.events.readonly",
	"https://www.googleapis.com/auth/calendar.events",
	"https://www.googleapis.com/auth/tasks.readonly",
	"https://www.googleapis.com/auth/tasks",
];

const AUTH_ENDPOINT = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token";

function flag(name: string, fallback: string): string {
	const index = process.argv.indexOf(name);
	return index >= 0 ? (process.argv[index + 1] ?? fallback) : fallback;
}

function credentials(): { clientId: string; clientSecret: string } {
	const clientId = process.env.GOOGLE_CLIENT_ID;
	const clientSecret = process.env.GOOGLE_CLIENT_SECRET;
	if (!clientId || !clientSecret) {
		throw new Error("GOOGLE_CLIENT_ID と GOOGLE_CLIENT_SECRET を設定してください。");
	}
	return { clientId, clientSecret };
}

async function main(): Promise<void> {
	const { clientId, clientSecret } = credentials();
	const port = Number(flag("--port", "8765"));
	const out = resolve(process.cwd(), flag("--out", ".pisen/worker-tokens.json"));
	const redirectUri = `http://127.0.0.1:${port}/callback`;
	const state = crypto.randomUUID();
	const verifier = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
	const challenge = Buffer.from(
		await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)),
	).toString("base64url");

	const authorize = new URL(AUTH_ENDPOINT);
	authorize.searchParams.set("client_id", clientId);
	authorize.searchParams.set("redirect_uri", redirectUri);
	authorize.searchParams.set("response_type", "code");
	authorize.searchParams.set("scope", SCOPES.join(" "));
	authorize.searchParams.set("access_type", "offline");
	authorize.searchParams.set("prompt", "consent");
	authorize.searchParams.set("state", state);
	authorize.searchParams.set("code_challenge", challenge);
	authorize.searchParams.set("code_challenge_method", "S256");

	const code = await new Promise<string>((resolveCode, reject) => {
		let settled = false;
		let timer: ReturnType<typeof setTimeout>;
		const finish = (act: () => void) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			server.close();
			act();
		};
		const server = createServer((request, response) => {
			const target = new URL(request.url ?? "/", redirectUri);
			if (target.pathname !== "/callback") {
				response.writeHead(404).end();
				return;
			}
			const deny = (status: number, message: string, error: Error) => {
				response.writeHead(status, { "content-type": "text/plain; charset=utf-8" });
				response.end(message);
				finish(() => reject(error));
			};
			if (target.searchParams.get("state") !== state) {
				deny(400, "state が一致しません。", new Error("OAuth state mismatch"));
				return;
			}
			const error = target.searchParams.get("error");
			if (error) {
				deny(400, `Google が認可を拒否しました: ${error}`, new Error(`authorization denied: ${error}`));
				return;
			}
			const value = target.searchParams.get("code");
			if (!value) {
				deny(400, "認可コードがありません。", new Error("no authorization code"));
				return;
			}
			response.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
			response.end("Pisen の認可が完了しました。このタブは閉じてかまいません。");
			finish(() => resolveCode(value));
		});
		timer = setTimeout(() => {
			finish(() => reject(new Error("認可がタイムアウトしました（5分）。もう一度実行してください。")));
		}, 5 * 60 * 1000);
		timer.unref?.();
		server.once("error", (error) => finish(() => reject(error)));
		server.listen(port, "127.0.0.1");
		console.log("次の URL をブラウザで開いて、オーナーの Google アカウントで許可してください:\n");
		console.log(authorize.toString());
		console.log("\n待機中...");
	});

	const response = await fetch(TOKEN_ENDPOINT, {
		method: "POST",
		headers: { "content-type": "application/x-www-form-urlencoded" },
		body: new URLSearchParams({
			client_id: clientId,
			client_secret: clientSecret,
			code,
			code_verifier: verifier,
			grant_type: "authorization_code",
			redirect_uri: redirectUri,
		}),
	});
	if (!response.ok) {
		throw new Error(`Google のトークン交換に失敗しました: ${response.status} ${await response.text()}`);
	}
	const tokens = (await response.json()) as { refresh_token?: string; scope?: string };
	if (!tokens.refresh_token) {
		throw new Error(
			"refresh_token が返りませんでした。Google アカウントのアプリ連携を削除してから再実行してください。",
		);
	}

	await mkdir(dirname(out), { recursive: true });
	await writeFile(
		out,
		`${JSON.stringify(
			{ refresh_token: tokens.refresh_token, scope: tokens.scope ?? "", obtained_at: new Date().toISOString() },
			null,
			2,
		)}\n`,
		{ mode: 0o600 },
	);
	await chmod(out, 0o600).catch(() => undefined);
	console.log(`refresh token を保存しました: ${out}`);
	console.log(`次に \`jq -r .refresh_token ${out}\` の値を \`npx wrangler secret put GOOGLE_REFRESH_TOKEN\` に渡してください。`);
}

main().catch((error) => {
	console.error("[google-auth]", error instanceof Error ? error.message : error);
	process.exit(1);
});
