import { describe, it, expect } from "vitest";
import { AcpClient } from "../src/acp/acp-client";
import type AgentClientPlugin from "../src/plugin";
import { buildPromptInjectionInstructions } from "../src/utils/prompt-injection";

const allOn = { enabled: true, latex: true, wikiLinks: true, tables: true };
const [WIKI, TABLES, LATEX] = buildPromptInjectionInstructions(allOn);

/**
 * An AcpClient connected to a stand-in for the agent, which records the
 * requests and answers session/new and session/fork with a new session id.
 */
function connectedClient(options: {
	takesSystemPrompt: boolean;
	promptInjection?: typeof allOn;
}) {
	const settings = {
		promptInjection: options.promptInjection ?? allOn,
		windowsWslMode: false,
		autoAllowPermissions: false,
	};
	const client = new AcpClient({ settings } as unknown as AgentClientPlugin);
	const requests: Array<{ method: string; params: Record<string, unknown> }> =
		[];
	// While set, requests wait for it
	let held: Promise<void> | undefined;
	const connection = {
		agent: {
			request: async (
				method: string,
				params: Record<string, unknown>,
			) => {
				requests.push({ method, params });
				await held;
				const sessionId =
					method === "session/new"
						? "new"
						: method === "session/fork"
							? "forked"
							: undefined;
				return sessionId ? { sessionId } : {};
			},
		},
	};
	/** Hold the agent's answers until the returned function is called */
	const hold = () => {
		let release!: () => void;
		held = new Promise((resolve) => (release = resolve));
		return () => {
			held = undefined;
			release();
		};
	};
	// Stand in for initialize(), which spawns the agent
	const connect = (agentId = "claude") =>
		Object.assign(client, {
			connection,
			isInitializedFlag: true,
			currentAgentId: agentId,
			takesSystemPrompt: options.takesSystemPrompt,
		});
	connect();
	const systemPrompt = (method: string) =>
		requests.find((r) => r.method === method)?.params.systemPrompt;
	return { client, settings, systemPrompt, connect, hold };
}

const appended = (...instructions: string[]) => ({
	mode: "append",
	content: instructions.map((text) => ({ type: "text", text })),
});

describe("AcpClient systemPrompt", () => {
	it("starts a session with the instructions turned on, and records them", async () => {
		const { client, systemPrompt } = connectedClient({
			takesSystemPrompt: true,
			promptInjection: { ...allOn, latex: false },
		});
		await client.newSession("/vault");
		expect(systemPrompt("session/new")).toEqual(appended(WIKI, TABLES));
		expect(client.getSessionPromptInjection("new")).toEqual([WIKI, TABLES]);
	});

	it("sends none to an agent that takes no system prompt, or with none turned on", async () => {
		for (const options of [
			{ takesSystemPrompt: false },
			{
				takesSystemPrompt: true,
				promptInjection: { ...allOn, enabled: false },
			},
		]) {
			const { client, systemPrompt } = connectedClient(options);
			await client.newSession("/vault");
			expect(systemPrompt("session/new")).toBeUndefined();
			expect(client.getSessionPromptInjection("new")).toEqual([]);
		}
	});

	it("restores a session with the instructions it was saved with, not the current settings", async () => {
		const { client, systemPrompt } = connectedClient({
			takesSystemPrompt: true,
		});
		await client.loadSession("a", "/vault", [WIKI]);
		await client.resumeSession("b", "/vault", [TABLES]);
		expect(systemPrompt("session/load")).toEqual(appended(WIKI));
		expect(systemPrompt("session/resume")).toEqual(appended(TABLES));
		expect(client.getSessionPromptInjection("a")).toEqual([WIKI]);
		expect(client.getSessionPromptInjection("b")).toEqual([TABLES]);
	});

	it("restores a session saved without instructions with none", async () => {
		const { client, systemPrompt } = connectedClient({
			takesSystemPrompt: true,
		});
		await client.loadSession("old", "/vault");
		expect(systemPrompt("session/load")).toBeUndefined();
		expect(client.getSessionPromptInjection("old")).toEqual([]);
	});

	it("ignores saved instructions that are not a list", async () => {
		const { client, systemPrompt } = connectedClient({
			takesSystemPrompt: true,
		});
		await client.loadSession(
			"bad",
			"/vault",
			"wiki" as unknown as string[],
		);
		expect(systemPrompt("session/load")).toBeUndefined();
	});

	it("keeps what a session got across a disconnect, for a turn that ends after it", async () => {
		const { client, connect, systemPrompt } = connectedClient({
			takesSystemPrompt: true,
		});
		await client.newSession("/vault");
		await client.disconnect();
		expect(client.getSessionPromptInjection("new")).toEqual([
			WIKI,
			TABLES,
			LATEX,
		]);
		// and for restoring it, not saved yet, once the agent is back
		connect();
		await client.resumeSession("new", "/vault");
		expect(systemPrompt("session/resume")).toEqual(
			appended(WIKI, TABLES, LATEX),
		);
	});

	it("does not give what a session got to another agent's session with the same id", async () => {
		const { client, connect, systemPrompt } = connectedClient({
			takesSystemPrompt: true,
		});
		await client.newSession("/vault");
		await client.disconnect();
		connect("custom");
		await client.loadSession("new", "/vault");
		expect(systemPrompt("session/load")).toBeUndefined();
		expect(client.getSessionPromptInjection("new")).toEqual([]);
	});

	it("records what a session got for the agent asked, though another starts while it waits", async () => {
		const { client, connect, hold, systemPrompt } = connectedClient({
			takesSystemPrompt: true,
		});
		const release = hold();
		const created = client.newSession("/vault");
		connect("custom");
		release();
		await created;
		// Restoring it, not saved yet, once the first agent is back
		connect();
		await client.resumeSession("new", "/vault");
		expect(systemPrompt("session/resume")).toEqual(
			appended(WIKI, TABLES, LATEX),
		);
	});

	it("forks a session with the instructions of its source", async () => {
		const { client, settings, systemPrompt } = connectedClient({
			takesSystemPrompt: true,
		});
		await client.newSession("/vault");
		settings.promptInjection = { ...allOn, enabled: false };
		await client.forkSession("new", "/vault");
		expect(systemPrompt("session/fork")).toEqual(
			appended(WIKI, TABLES, LATEX),
		);
		expect(client.getSessionPromptInjection("forked")).toEqual([
			WIKI,
			TABLES,
			LATEX,
		]);
	});
});

describe("AcpClient authenticate and auth errors", () => {
	function clientWithRequestHandler(
		handler: (
			method: string,
			params: Record<string, unknown>,
		) => Promise<unknown>,
	) {
		const settings = {
			promptInjection: allOn,
			windowsWslMode: false,
			autoAllowPermissions: false,
		};
		const client = new AcpClient({
			settings,
		} as unknown as AgentClientPlugin);
		Object.assign(client, {
			connection: { agent: { request: handler } },
			isInitializedFlag: true,
			currentAgentId: "copilot",
		});
		return client;
	}

	it("sends the selected methodId and resolves on success", async () => {
		const calls: Array<{
			method: string;
			params: Record<string, unknown>;
		}> = [];
		const client = clientWithRequestHandler(async (method, params) => {
			calls.push({ method, params });
			return {};
		});

		await expect(
			client.authenticate("github_oauth"),
		).resolves.toBeUndefined();
		expect(calls).toEqual([
			{ method: "authenticate", params: { methodId: "github_oauth" } },
		]);
	});

	it("rethrows ACP error details from authenticate instead of swallowing them", async () => {
		const conflictError = Object.assign(
			new Error("AuthEnvVarConflict: GITHUB_TOKEN is set"),
			{ code: -32603 },
		);
		const client = clientWithRequestHandler(async () => {
			throw conflictError;
		});

		await expect(client.authenticate("github_oauth")).rejects.toBe(
			conflictError,
		);
	});

	it("restores previous currentSessionId if session/load fails with -32000", async () => {
		const authError = Object.assign(new Error("Authentication required"), {
			code: -32000,
		});
		const client = clientWithRequestHandler(async (method) => {
			if (method === "session/new") return { sessionId: "existing" };
			throw authError;
		});

		await client.newSession("/vault");
		await expect(client.loadSession("other", "/vault")).rejects.toBe(
			authError,
		);
		expect(
			(client as unknown as { currentSessionId: string | null })
				.currentSessionId,
		).toBe("existing");
	});

	it("does not roll back currentSessionId when an earlier overlapping loadSession fails after a newer loadSession of the same session succeeds", async () => {
		let rejectFirst!: (err: Error) => void;
		let loadCalls = 0;
		const client = clientWithRequestHandler((method) => {
			if (method === "session/new") {
				return Promise.resolve({ sessionId: "session-a" });
			}
			loadCalls += 1;
			if (loadCalls === 1) {
				return new Promise((_, reject) => {
					rejectFirst = reject;
				});
			}
			return Promise.resolve({});
		});

		await client.newSession("/vault");
		const firstLoad = client.loadSession("session-b", "/vault");
		await client.loadSession("session-b", "/vault");

		rejectFirst(new Error("stale failure"));
		await expect(firstLoad).rejects.toThrow("stale failure");
		expect(
			(client as unknown as { currentSessionId: string | null })
				.currentSessionId,
		).toBe("session-b");
	});

	it("does not overwrite currentSessionId when an earlier forkSession resolves after a newer loadSession", async () => {
		let resolveFork!: (res: { sessionId: string }) => void;
		const client = clientWithRequestHandler((method) => {
			if (method === "session/new") {
				return Promise.resolve({ sessionId: "session-a" });
			}
			if (method === "session/fork") {
				return new Promise((resolve) => {
					resolveFork = resolve;
				});
			}
			return Promise.resolve({});
		});

		await client.newSession("/vault");
		const staleFork = client.forkSession("session-a", "/vault");
		await client.loadSession("session-b", "/vault");

		resolveFork({ sessionId: "fork-f" });
		await staleFork;
		expect(
			(client as unknown as { currentSessionId: string | null })
				.currentSessionId,
		).toBe("session-b");
	});
});
