import { describe, it, expect, vi } from "vitest";
import {
	preparePrompt,
	promptInjectionPending,
	sendPreparedPrompt,
	type PreparePromptInput,
} from "../src/services/message-sender";
import type { AcpClient } from "../src/acp/acp-client";
import type { AuthenticationMethod } from "../src/types/session";
import type { IVaultAccess } from "../src/services/vault-service";
import type { IMentionService } from "../src/utils/mention-parser";
import type { ChatMessage } from "../src/types/chat";

const mentionService: IMentionService = { getAllFiles: () => [] };
// No mentions or active note in these prompts, so nothing reads the vault
const vaultAccess = {} as IVaultAccess;

const WIKI =
	"When referencing notes in this vault, use [[Note Name]] wikilink syntax so they become clickable links.";
const TABLES =
	"Always leave a blank line before Markdown tables; without it Obsidian renders them as plain text.";

const prompt = (input: Partial<PreparePromptInput>) =>
	preparePrompt(
		{
			message: "hello",
			vaultBasePath: "/vault",
			promptInjectionPending: true,
			promptInjection: [WIKI, TABLES],
			...input,
		},
		vaultAccess,
		mentionService,
	);

const texts = async (input: Partial<PreparePromptInput>) =>
	(await prompt(input)).agentContent.map((c) =>
		c.type === "text" ? c.text : c.type,
	);

describe("preparePrompt prompt injection", () => {
	it("puts the instructions in one tagged block before the message", async () => {
		const [instructions, message] = await texts({
			supportsEmbeddedContext: true,
		});
		expect(instructions).toBe(
			[
				"<obsidian_system_instruction>",
				WIKI,
				TABLES,
				"</obsidian_system_instruction>",
			].join("\n"),
		);
		expect(message).toBe("hello");
	});

	it("puts the same block before the message for text-only agents", async () => {
		const [text, ...rest] = await texts({ supportsEmbeddedContext: false });
		expect(rest).toEqual([]);
		expect(text).toMatch(
			/^<obsidian_system_instruction>\n[^]*\n<\/obsidian_system_instruction>\n\nhello$/,
		);
	});

	it("leaves the instructions out of a slash command", async () => {
		for (const supportsEmbeddedContext of [true, false]) {
			expect(
				await texts({
					message: "/review now",
					supportsEmbeddedContext,
				}),
			).toEqual(["/review now"]);
		}
	});

	it("leaves them out once sent, or when the prompts have none to carry", async () => {
		for (const input of [
			{ promptInjectionPending: false },
			{ promptInjection: [] },
			{ promptInjection: undefined },
		]) {
			expect(
				await texts({ ...input, supportsEmbeddedContext: true }),
			).toEqual(["hello"]);
		}
	});
});

const userMessage = (text: string): ChatMessage => ({
	id: text,
	role: "user",
	content: [{ type: "text", text }],
	timestamp: new Date(0),
});

const agentMessage: ChatMessage = {
	id: "agent",
	role: "assistant",
	content: [{ type: "text", text: "hi" }],
	timestamp: new Date(0),
};

describe("promptInjectionPending", () => {
	it("is pending until a prompt other than a slash command was sent", () => {
		expect(promptInjectionPending([])).toBe(true);
		expect(
			promptInjectionPending([userMessage("/skill args"), agentMessage]),
		).toBe(true);
		expect(
			promptInjectionPending([
				userMessage("/skill args"),
				agentMessage,
				userMessage("hello"),
			]),
		).toBe(false);
	});

	it("counts a prompt with an image and no text", () => {
		expect(
			promptInjectionPending([
				{
					id: "image",
					role: "user",
					content: [
						{ type: "image", data: "", mimeType: "image/png" },
					],
					timestamp: new Date(0),
				},
			]),
		).toBe(false);
	});
});

describe("sendPreparedPrompt authentication handling", () => {
	const githubMethod: AuthenticationMethod = {
		id: "github_oauth",
		name: "Sign in with GitHub",
		description: null,
	};
	const patMethod: AuthenticationMethod = {
		id: "pat",
		name: "Personal access token",
		description: null,
	};
	const content = [{ type: "text" as const, text: "hello" }];
	const authRequiredError = Object.assign(
		new Error("Authentication required"),
		{ code: -32000 },
	);

	it("authenticates and retries automatically when a single authMethod is advertised", async () => {
		const authStates: boolean[] = [];
		const sendPrompt = vi
			.fn()
			.mockRejectedValueOnce(authRequiredError)
			.mockResolvedValueOnce(undefined);
		const authenticate = vi.fn().mockResolvedValue(undefined);
		const client = { sendPrompt, authenticate } as unknown as AcpClient;

		const result = await sendPreparedPrompt(
			{
				sessionId: "s1",
				agentContent: content,
				displayContent: content,
				authMethods: [githubMethod],
				onAuthenticatingChange: (v) => authStates.push(v),
			},
			client,
		);

		expect(result.success).toBe(true);
		expect(result.retriedSuccessfully).toBe(true);
		expect(authenticate).toHaveBeenCalledWith("github_oauth");
		expect(sendPrompt).toHaveBeenCalledTimes(2);
		expect(authStates).toEqual([true, false]);
	});

	it("preserves authenticate() error details and keeps requiresAuth on failure", async () => {
		const authStates: boolean[] = [];
		const envConflict = Object.assign(
			new Error("AuthEnvVarConflict: GITHUB_TOKEN is set"),
			{ code: -32603 },
		);
		const client = {
			sendPrompt: vi.fn().mockRejectedValue(authRequiredError),
			authenticate: vi.fn().mockRejectedValue(envConflict),
		} as unknown as AcpClient;

		const result = await sendPreparedPrompt(
			{
				sessionId: "s1",
				agentContent: content,
				displayContent: content,
				authMethods: [githubMethod],
				onAuthenticatingChange: (v) => authStates.push(v),
			},
			client,
		);

		expect(result.success).toBe(false);
		expect(result.requiresAuth).toBe(true);
		expect(result.authFailed).toBe(true);
		expect(result.error?.message).toBe(
			"AuthEnvVarConflict: GITHUB_TOKEN is set",
		);
		expect(authStates).toEqual([true, false]);
	});

	it("returns requiresAuth without auto-authenticating when multiple authMethods exist", async () => {
		const authenticate = vi.fn();
		const client = {
			sendPrompt: vi.fn().mockRejectedValue(authRequiredError),
			authenticate,
		} as unknown as AcpClient;

		const result = await sendPreparedPrompt(
			{
				sessionId: "s1",
				agentContent: content,
				displayContent: content,
				authMethods: [githubMethod, patMethod],
			},
			client,
		);

		expect(result.success).toBe(false);
		expect(result.requiresAuth).toBe(true);
		expect(result.authFailed).toBeUndefined();
		expect(authenticate).not.toHaveBeenCalled();
	});
});
