import { describe, it, expect } from "vitest";
import {
	completeSlashCommand,
	matchesSlashCommand,
	slashCommandQuery,
} from "../src/utils/slash-command";

describe("slashCommandQuery", () => {
	it("is what is between the slash and the cursor", () => {
		expect(slashCommandQuery("/", 1)).toBe("");
		expect(slashCommandQuery("/rev", 4)).toBe("rev");
		expect(slashCommandQuery("/revfix the bug", 4)).toBe("rev");
	});

	it("is null when the cursor is not in a command", () => {
		expect(slashCommandQuery("fix the bug", 3)).toBeNull();
		expect(slashCommandQuery("fix /rev", 8)).toBeNull();
		expect(slashCommandQuery("/review fix", 11)).toBeNull();
		expect(slashCommandQuery("/review", 0)).toBeNull();
	});
});

describe("matchesSlashCommand", () => {
	it("finds the query anywhere in the name, in any case", () => {
		expect(matchesSlashCommand("code-review", "Rev")).toBe(true);
		expect(matchesSlashCommand("code-review", "")).toBe(true);
		expect(matchesSlashCommand("compact", "rev")).toBe(false);
	});
});

describe("completeSlashCommand", () => {
	it("completes a command typed on its own", () => {
		expect(completeSlashCommand("/rev", 4, "review")).toEqual({
			newText: "/review ",
			newCursorPos: 8,
		});
	});

	it("keeps the text the command was typed in front of", () => {
		expect(completeSlashCommand("/revfix the bug", 4, "review")).toEqual({
			newText: "/review fix the bug",
			newCursorPos: 8,
		});
	});

	it("keeps the lines below the command", () => {
		expect(completeSlashCommand("/rev\nfix\nthe bug", 4, "review")).toEqual(
			{
				newText: "/review \nfix\nthe bug",
				newCursorPos: 8,
			},
		);
	});

	it("does not double the space before the text", () => {
		expect(completeSlashCommand("/rev fix", 4, "review")?.newText).toBe(
			"/review fix",
		);
	});

	it("leaves a text alone that the command was not suggested for", () => {
		// The cursor moved into the text, or the text was replaced
		expect(completeSlashCommand("/バグを直して", 7, "review")).toBeNull();
		expect(completeSlashCommand("/fix the bug", 12, "review")).toBeNull();
		expect(completeSlashCommand("fix the bug", 4, "review")).toBeNull();
	});
});
