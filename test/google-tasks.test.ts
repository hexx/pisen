import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { describe, expect, it } from "vitest";
import { resolveConfig } from "../src/core/config.ts";
import { exposureFor, isRegistrableTool, needsApproval } from "../src/core/mcp/exposure.ts";
import { PisenRuntime } from "../src/core/runtime.ts";
import { FakeGoogle, defaultFixtures, type FakeTask } from "../src/testing/fake-google.ts";
import { scriptedModel, type ScriptedTurn } from "../src/testing/scripted-model.ts";

const OWNER = "owner@example.com";

function tool(server: string, name: string, readOnly = true) {
	return {
		server,
		name,
		description: "",
		inputSchema: { type: "object" },
		readOnly,
		destructive: false,
	};
}

const GOOGLE_TASK_READS = ["list_task_lists", "list_tasks", "get_task"];
const GOOGLE_TASK_WRITES = [
	"create_task",
	"update_task",
	"move_task",
	"complete_task",
	"uncomplete_task",
];
const GOOGLE_TASK_HIDDEN = [
	"delete_task",
	"undelete_task",
	"create_task_list",
	"update_task_list",
];

type GoogleFixtures = ConstructorParameters<typeof FakeGoogle>[0];

async function openPisen(turns: ScriptedTurn[], fixtures: GoogleFixtures = {}) {
	const google = new FakeGoogle({ ...defaultFixtures(), ...fixtures });
	const scripted = scriptedModel(turns);
	const config = resolveConfig({
		owner: { name: "Hexx", email: OWNER },
		model: { id: "scripted-turn" },
	});
	const runtime = await PisenRuntime.open({
		config,
		models: scripted.models,
		storage: new MemoryStorage(),
		sources: [google],
		context: BACKGROUND_CONTEXT,
	});
	return { google, runtime };
}

describe("Google Tasks exposure", () => {
	it("offers reads and reversible task writes without an Approval", () => {
		for (const name of GOOGLE_TASK_READS) {
			const info = tool("tasks", name, true);
			const exposure = exposureFor(info);
			expect(exposure.qualifiedName, name).toBe(`tasks__${name}`);
			expect(exposure.offeredToModel, name).toBe(true);
			expect(exposure.requiresApproval, name).toBe(false);
			expect(exposure.replay, name).toBe("safe");
			expect(isRegistrableTool(info, exposure), name).toBe(true);
		}
		for (const name of GOOGLE_TASK_WRITES) {
			const info = tool("tasks", name, false);
			const exposure = exposureFor(info);
			expect(exposure.offeredToModel, name).toBe(true);
			expect(exposure.requiresApproval, name).toBe(false);
			expect(exposure.replay, name).toBe("unsafe");
			expect(isRegistrableTool(info, exposure), name).toBe(true);
			expect(needsApproval({ name: `tasks__${name}`, arguments: {} }), name).toBe(false);
		}
	});

	it("does not register deletion or task-list management tools", () => {
		for (const name of GOOGLE_TASK_HIDDEN) {
			const info = tool("tasks", name, false);
			const exposure = exposureFor(info);
			expect(exposure.offeredToModel, name).toBe(false);
			expect(exposure.requiresApproval, name).toBe(true);
			expect(isRegistrableTool(info, exposure), name).toBe(false);
		}
	});
});

describe("Google Tasks in the runtime", () => {
	it("lists, creates, and completes Google Tasks without parking an Approval", async () => {
		const seeded: FakeTask = {
			id: "gtask-1",
			taskListId: "~default",
			title: "既存のタスク",
			status: "needsAction",
		};
		const { google, runtime } = await openPisen(
			[
				{
					toolCalls: [
						{ name: "tasks__list_task_lists", arguments: {} },
						{ name: "tasks__list_tasks", arguments: { taskListId: "~default" } },
						{
							name: "tasks__create_task",
							arguments: {
								taskListId: "~default",
								title: "見積もりを送る",
								due: "2026-12-20T00:00:00.000Z",
							},
						},
						{
							name: "tasks__complete_task",
							arguments: { taskListId: "~default", taskId: "gtask-1" },
						},
					],
				},
				{ text: "Google Tasks を更新しました。" },
			],
			{ tasks: [seeded] },
		);

		const submission = await runtime.say("Google Tasks に追加して", { steer: true });
		const settled = await submission.wait(BACKGROUND_CONTEXT);

		expect(settled.status).toBe("done");
		expect(await runtime.pending()).toEqual([]);
		expect(google.tasks).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ title: "見積もりを送る", status: "needsAction" }),
				expect.objectContaining({ id: "gtask-1", status: "completed" }),
			]),
		);
		const names = google.calls.map((call) => call.tool);
		expect(names).toContain("list_task_lists");
		expect(names).toContain("list_tasks");
		expect(names).toContain("create_task");
		expect(names).toContain("complete_task");
		await runtime.close();
	});

	it("offers Google Tasks tools to the model but not deletion or list management", async () => {
		const { runtime } = await openPisen([{ text: "ok" }]);
		const root = await runtime.root();
		const agent = await root.agent(BACKGROUND_CONTEXT);
		const offered = agent.tools.map((entry) => entry.name);
		const callable = agent.callable.map((entry) => entry.name);

		expect(offered).toContain("tasks__list_task_lists");
		expect(offered).toContain("tasks__create_task");
		expect(offered).not.toContain("tasks__delete_task");
		expect(offered).not.toContain("tasks__create_task_list");
		expect(callable).not.toContain("tasks__delete_task");
		expect(callable).not.toContain("tasks__update_task_list");
		await runtime.close();
	});
});
