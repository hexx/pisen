import { afterEach, describe, expect, it, vi } from "vitest";
import {
	GoogleOAuthProvider,
	tokenFingerprint,
} from "../src/hosts/worker/google-provider.ts";

function memoryStorage() {
	const store = new Map<string, unknown>();
	return {
		store,
		read: async (key: string) => store.get(key),
		write: async (key: string, value: unknown) => {
			store.set(key, value);
		},
	};
}

function provider(
	storage: ReturnType<typeof memoryStorage>,
	refreshToken: string,
): GoogleOAuthProvider {
	return new GoogleOAuthProvider({
		clientId: "client-id",
		clientSecret: "client-secret",
		refreshToken,
		callbackUrl: "https://pisen.invalid/oauth/callback",
		read: storage.read,
		write: storage.write,
	});
}

afterEach(() => {
	vi.unstubAllGlobals();
});

describe("GoogleOAuthProvider token cache", () => {
	it("derives a stable, non-secret fingerprint from the refresh token", async () => {
		const first = await tokenFingerprint("refresh-token-a");
		expect(first).toMatch(/^[0-9a-f]{16}$/);
		expect(await tokenFingerprint("refresh-token-a")).toBe(first);
		expect(await tokenFingerprint("refresh-token-b")).not.toBe(first);
	});

	it("reuses the cached access token while the refresh token is unchanged", async () => {
		const storage = memoryStorage();
		let fetches = 0;
		vi.stubGlobal("fetch", async () => {
			fetches += 1;
			return new Response(
				JSON.stringify({ access_token: "access-a", expires_in: 3600 }),
				{ status: 200, headers: { "content-type": "application/json" } },
			);
		});

		const first = provider(storage, "refresh-a");
		expect((await first.tokens()).access_token).toBe("access-a");
		expect((await first.tokens()).access_token).toBe("access-a");
		expect(fetches).toBe(1);
		expect(storage.store.get("google.access")).toMatchObject({
			access: "access-a",
			fingerprint: await tokenFingerprint("refresh-a"),
		});
	});

	it("ignores a cached token minted from a different refresh token", async () => {
		const storage = memoryStorage();
		let fetches = 0;
		vi.stubGlobal("fetch", async (_url: string, init?: RequestInit) => {
			fetches += 1;
			const token = new URLSearchParams(String(init?.body ?? "")).get("refresh_token");
			return new Response(
				JSON.stringify({
					access_token: token === "refresh-a" ? "access-a" : "access-b",
					expires_in: 3600,
				}),
				{ status: 200, headers: { "content-type": "application/json" } },
			);
		});

		expect((await provider(storage, "refresh-a").tokens()).access_token).toBe("access-a");
		expect((await provider(storage, "refresh-b").tokens()).access_token).toBe("access-b");
		expect(fetches).toBe(2);
		expect(storage.store.get("google.access")).toMatchObject({
			access: "access-b",
			fingerprint: await tokenFingerprint("refresh-b"),
		});
	});

	it("ignores a legacy cache entry without a fingerprint", async () => {
		const storage = memoryStorage();
		storage.store.set("google.access", {
			access: "legacy-access",
			expires: Date.now() + 3_600_000,
		});
		let fetches = 0;
		vi.stubGlobal("fetch", async () => {
			fetches += 1;
			return new Response(
				JSON.stringify({ access_token: "fresh-access", expires_in: 3600 }),
				{ status: 200, headers: { "content-type": "application/json" } },
			);
		});

		expect((await provider(storage, "refresh-a").tokens()).access_token).toBe("fresh-access");
		expect(fetches).toBe(1);
	});
});
