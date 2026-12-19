import { describe, expect, it } from "vitest";
import { resolveConfig } from "../src/core/config.ts";
import { exposureFor, invitesOthers, isOwnerOnly, isRegistrableTool, requiresApproval, needsApproval, mutatesGoalLabels, closesTask } from "../src/core/mcp/exposure.ts";
import type { McpToolInfo } from "../src/core/mcp/contract.ts";

const config = resolveConfig({ owner: { name: "Hexx", email: "owner@example.com" } });

function tool(server: string, name: string, readOnly = true): McpToolInfo {
	return {
		server,
		name,
		description: "",
		inputSchema: { type: "object" },
		readOnly,
		destructive: false,
	};
}

describe("tool exposure", () => {
	it("offers reads and drafts to the model", () => {
		expect(exposureFor(tool("gmail", "search_threads")).offeredToModel).toBe(true);
		expect(exposureFor(tool("gmail", "create_draft", false)).offeredToModel).toBe(true);
		expect(exposureFor(tool("calendar", "create_event", false)).offeredToModel).toBe(true);
	});

	it("offers approval-gated actions directly and hides the rest", () => {
		for (const name of ["send_message", "reply", "forward"]) {
			const exposure = exposureFor(tool("gmail", name, false));
			expect(exposure.offeredToModel, name).toBe(true);
			expect(exposure.requiresApproval, name).toBe(true);
		}
		for (const name of ["trash_thread", "apply_sensitive_message_label"]) {
			const exposure = exposureFor(tool("gmail", name, false));
			expect(exposure.offeredToModel, name).toBe(false);
			expect(exposure.requiresApproval, name).toBe(true);
		}
		expect(exposureFor(tool("calendar", "delete_event", false)).offeredToModel).toBe(true);
	});

	it("does not register a tool nobody classified", () => {
		const info = tool("gmail", "brand_new_tool", false);
		const exposure = exposureFor(info);
		expect(exposure.offeredToModel).toBe(false);
		expect(exposure.replay).toBe("unsafe");
		// Hiding it from the model must not leave a code path that skips the gate.
		expect(exposure.requiresApproval).toBe(true);
		expect(isRegistrableTool(info, exposure)).toBe(false);
	});

	it("marks reads replay-safe and writes replay-unsafe", () => {
		expect(exposureFor(tool("gmail", "get_thread")).replay).toBe("safe");
		expect(exposureFor(tool("gmail", "create_draft", false)).replay).toBe("unsafe");
	});

	it("ignores a server's readOnlyHint for a tool Pisen knows writes", () => {
		// A compromised or buggy server claiming create_draft is read-only must
		// not get its call replayed after a crash.
		expect(exposureFor(tool("gmail", "create_draft", true)).replay).toBe("unsafe");
		expect(exposureFor(tool("gmail", "send_message", true)).replay).toBe("unsafe");
	});

	it("gates a calendar write that tells someone else", () => {
		expect(requiresApproval("calendar__respond_to_event")).toBe(true);
		expect(requiresApproval("calendar__update_event")).toBe(true);
		expect(requiresApproval("calendar__create_event")).toBe(false);
		// A block on Pisen's own calendar is fine; inviting people is not.
		expect(invitesOthers({ name: "calendar__create_event", arguments: {} })).toBe(false);
		expect(
			invitesOthers({
				name: "calendar__create_event",
				arguments: { attendeeEmails: ["aiko@example.com"] },
			}),
		).toBe(true);
	});

	it("gates a calendar invite through the same predicate pending() uses", () => {
		expect(
			needsApproval({
				name: "calendar__create_event",
				arguments: { attendeeEmails: ["aiko@example.com"] },
			}),
		).toBe(true);
		expect(needsApproval({ name: "calendar__create_event", arguments: {} })).toBe(false);
	});

	it("gates label changes that could game the Goal KPI", () => {
		const custom = resolveConfig({
			owner: { name: "Hexx", email: "owner@example.com" },
			unanswered: { excludeLabels: ["VIP_SKIP"] },
		});
		expect(
			mutatesGoalLabels(
				{ name: "gmail__unlabel_thread", arguments: { threadId: "t-1", labelIds: ["INBOX"] } },
				config,
			),
		).toBe(true);
		expect(
			needsApproval(
				{ name: "gmail__label_thread", arguments: { threadId: "t-1", labelIds: ["CATEGORY_PROMOTIONS"] } },
				config,
			),
		).toBe(true);
		expect(
			mutatesGoalLabels(
				{ name: "gmail__label_thread", arguments: { threadId: "t-1", label: "vip_skip" } },
				custom,
			),
		).toBe(true);
		expect(
			needsApproval(
				{ name: "gmail__unlabel_thread", arguments: { threadId: "t-1", label: "STARRED" } },
				config,
			),
		).toBe(false);
		expect(
			mutatesGoalLabels(
				{ name: "gmail__search_threads", arguments: { query: "INBOX" } },
				config,
			),
		).toBe(false);
	});

	it("requires Approval to finish or cancel a task, but allows progress transitions", () => {
		expect(needsApproval({ name: "create_task", arguments: { title: "a" } }, config)).toBe(false);
		for (const status of ["open", "waiting", "ready_for_review"]) {
			expect(
				needsApproval({ name: "update_task", arguments: { id: "task-1", status } }, config),
				status,
			).toBe(false);
		}
		for (const status of ["done", "canceled"]) {
			expect(
				needsApproval({ name: "update_task", arguments: { id: "task-1", status } }, config),
				status,
			).toBe(true);
			expect(closesTask({ name: "update_task", arguments: { id: "task-1", status } })).toBe(true);
		}
		expect(
			needsApproval({ name: "update_task", arguments: { id: "task-1", progressNote: "進捗" } }, config),
		).toBe(false);
		expect(needsApproval({ name: "close_task", arguments: { id: "task-1" } }, config)).toBe(true);
		expect(closesTask({ name: "close_task", arguments: { id: "task-1", status: "canceled" } })).toBe(true);
	});

	it("fails closed for an unclassified MCP tool", () => {
		expect(requiresApproval("gmail__brand_new_tool")).toBe(true);
		expect(requiresApproval("gmail__search_threads")).toBe(false);
		// Pisen's own tools are not MCP tools and are not gated by this predicate.
		expect(requiresApproval("send_digest")).toBe(false);
	});

	it("requires approval for the outbound and destructive set", () => {
		expect(requiresApproval("gmail__send_message")).toBe(true);
		expect(requiresApproval("calendar__delete_event")).toBe(true);
		expect(requiresApproval("gmail__create_draft")).toBe(false);
	});

	it("builds pi tool names that satisfy pi's naming rule", () => {
		expect(exposureFor(tool("gmail", "search_threads")).qualifiedName).toBe("gmail__search_threads");
		expect(exposureFor(tool("gmail", "search_threads")).qualifiedName).toMatch(/^[a-z][a-z0-9_-]*$/);
	});
});

describe("the Owner-only send rule", () => {
	const send = (args: Record<string, unknown>, name = "gmail__send_message") => ({ name, arguments: args });

	it("allows mail addressed only to the Owner", () => {
		expect(isOwnerOnly(send({ to: "owner@example.com" }), config)).toBe(true);
		expect(isOwnerOnly(send({ to: "OWNER@example.com" }), config)).toBe(true);
		expect(isOwnerOnly(send({ to: ["owner@example.com"] }), config)).toBe(true);
	});

	it("refuses mail that reaches anyone else, in any field", () => {
		expect(isOwnerOnly(send({ to: "owner@example.com", cc: "aiko@example.com" }), config)).toBe(false);
		expect(isOwnerOnly(send({ to: "aiko@example.com" }), config)).toBe(false);
		expect(isOwnerOnly(send({ to: "owner@example.com, aiko@example.com" }), config)).toBe(false);
		expect(isOwnerOnly(send({ to: "" }), config)).toBe(false);
	});

	it("applies to reply and forward, which also leave the account", () => {
		expect(isOwnerOnly(send({ to: "owner@example.com" }, "gmail__reply"), config)).toBe(true);
		expect(isOwnerOnly(send({ to: "aiko@example.com" }, "gmail__forward"), config)).toBe(false);
	});

	it("fails closed when a reply's recipients are not in its arguments", () => {
		// `reply` names a message, not recipients, so the Owner is unknowable from
		// the call: it must take the Approval path, never the owner-only bypass.
		expect(isOwnerOnly(send({ messageId: "m-1", body: "hi" }, "gmail__reply"), config)).toBe(false);
		expect(isOwnerOnly(send({}, "gmail__forward"), config)).toBe(false);
	});

	it("never exempts a tool that is not a send", () => {
		expect(isOwnerOnly(send({ to: "owner@example.com" }, "gmail__create_draft"), config)).toBe(false);
	});
});
