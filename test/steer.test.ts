import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { MemoryStorage, type JsonObject } from "@earendil-works/pi-durable";
import { describe, expect, it } from "vitest";
import { resolveConfig } from "../src/core/config.ts";
import { PisenRuntime } from "../src/core/runtime.ts";
import { scriptedModel, type ScriptedTurn } from "../src/testing/scripted-model.ts";
import { defaultFixtures, FakeGoogle } from "../src/testing/fake-google.ts";

const OWNER = "owner@example.com";

class SlowSearchGoogle extends FakeGoogle {
	readonly searchStarted: Promise<void>;
	readonly #releaseSearch: Promise<void>;
	#markStarted!: () => void;
	#release!: () => void;

	constructor() {
		super(defaultFixtures());
		this.searchStarted = new Promise<void>((resolve) => {
			this.#markStarted = resolve;
		});
		this.#releaseSearch = new Promise<void>((resolve) => {
			this.#release = resolve;
		});
	}

	release(): void {
		this.#release();
	}

	override async call(name: string, args: JsonObject, context: Parameters<FakeGoogle["call"]>[2]) {
		if (name === "search_threads") {
			this.#markStarted();
			await this.#releaseSearch;
		}
		return super.call(name, args, context);
	}
}

async function openPisen(google: FakeGoogle, turns: ScriptedTurn[]) {
	const scripted = scriptedModel(turns);
	const runtime = await PisenRuntime.open({
		config: resolveConfig({
			owner: { name: "Hexx", email: OWNER },
			model: { id: "scripted-turn" },
		}),
		models: scripted.models,
		storage: new MemoryStorage(),
		sources: [google],
		context: BACKGROUND_CONTEXT,
	});
	return { scripted, runtime };
}

async function waitFor<T>(probe: () => Promise<T | undefined>, timeoutMs = 3000): Promise<T> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const value = await probe();
		if (value !== undefined) return value;
		if (Date.now() > deadline) throw new Error("timed out waiting for a condition");
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}

describe("Steer while work is in flight", () => {
	it("joins a running tool round at the next model turn", async () => {
		const google = new SlowSearchGoogle();
		const { runtime, scripted } = await openPisen(google, [
			{ toolCalls: [{ name: "gmail__search_threads", arguments: { query: "in:inbox" } }] },
			{ text: "軌道修正を反映しました。" },
		]);

		const first = await runtime.say("最初の依頼", { steer: true });
		await google.searchStarted;
		const steer = await runtime.say("軌道修正して", { steer: true });
		google.release();

		const settled = await first.wait(BACKGROUND_CONTEXT);
		expect(settled.status).toBe("done");
		const steerSettled = await steer.wait(BACKGROUND_CONTEXT);
		expect(steerSettled.status).toBe("done");
		expect(scripted.consumed()).toBe(2);
		const secondRequest = JSON.stringify(scripted.requests[1]);
		expect(secondRequest).toContain("軌道修正して");
		const lines = (await runtime.transcript(50)).flatMap((entry) =>
			(entry.model ?? []).map((message) => ("content" in message ? JSON.stringify(message.content) : "")),
		);
		expect(lines.join("\n")).toContain("軌道修正を反映しました。");
		await runtime.close();
	});

	it("joins all queued Owner messages at the same boundary", async () => {
		const google = new SlowSearchGoogle();
		const { runtime, scripted } = await openPisen(google, [
			{ toolCalls: [{ name: "gmail__search_threads", arguments: { query: "in:inbox" } }] },
			{ text: "まとめて反映しました。" },
		]);

		const first = await runtime.say("最初の依頼", { steer: true });
		await google.searchStarted;
		const second = await runtime.say("2番目の依頼", { steer: true });
		const third = await runtime.say("3番目の依頼", { steer: true });
		google.release();

		for (const submission of [first, second, third]) {
			const settled = await submission.wait(BACKGROUND_CONTEXT);
			expect(settled.status).toBe("done");
		}
		expect(scripted.consumed()).toBe(2);
		const secondRequest = JSON.stringify(scripted.requests[1]);
		expect(secondRequest).toContain("2番目の依頼");
		expect(secondRequest).toContain("3番目の依頼");
		await runtime.close();
	});

	it("keeps a steer while an Approval is parked, and applies it after approval", async () => {
		const google = new FakeGoogle(defaultFixtures());
		const { runtime, scripted } = await openPisen(google, [
			{ toolCalls: [{ name: "gmail__send_message", arguments: { draftId: "draft-1" } }] },
			{ text: "承認後に反映しました。" },
		]);

		const first = await runtime.say("送信して", { steer: true });
		const approval = await waitFor(async () => (await runtime.pending())[0]);
		const steer = await runtime.say("軌道修正して", { steer: true });
		expect(await runtime.pending()).toHaveLength(1);
		expect(scripted.consumed()).toBe(1);

		await runtime.approve(approval.taskId, true);
		const settled = await first.wait(BACKGROUND_CONTEXT);
		expect(settled.status).toBe("done");
		const steerSettled = await steer.wait(BACKGROUND_CONTEXT);
		expect(steerSettled.status).toBe("done");
		expect(JSON.stringify(scripted.requests.at(-1))).toContain("軌道修正して");
		await runtime.close();
	});
});
