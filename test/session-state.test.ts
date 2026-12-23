import { describe, it, expect, vi } from "vitest";
import {
	applyInitializeResult,
	beginSessionCreation,
	buildAuthFailedErrorInfo,
	buildAuthRequiredErrorInfo,
	completeSessionCreation,
	isAuthenticationRequired,
	rollbackSessionLoadState,
	runAuthenticateFlow,
} from "../src/services/session-state";
import { createInitialSession } from "../src/services/session-helpers";
import type {
	AuthenticationMethod,
	ChatSession,
	InitializeResult,
	SessionState,
} from "../src/types/session";
import type { ErrorInfo } from "../src/types/errors";

const githubAuth: AuthenticationMethod = {
	id: "github_oauth",
	name: "Sign in with GitHub",
	description: "Authenticate via GitHub OAuth",
};

const initResult: InitializeResult = {
	protocolVersion: 1,
	authMethods: [githubAuth],
	promptCapabilities: { image: true, audio: false, embeddedContext: true },
	agentCapabilities: { loadSession: true },
	agentInfo: { name: "copilot-language-server", version: "1.0.0" },
};

describe("session creation state transitions and authMethods preservation", () => {
	it("retains authMethods and capabilities from initialize even if newSession fails before completion", () => {
		let session = createInitialSession("copilot", "Copilot", "/vault");
		session = beginSessionCreation(session, "copilot", "Copilot");
		session = applyInitializeResult(session, initResult);

		// Simulate newSession failing with -32000 (state becomes "error")
		const failedSession: ChatSession = { ...session, state: "error" };

		expect(failedSession.authMethods).toEqual([githubAuth]);
		expect(failedSession.agentCapabilities).toEqual({ loadSession: true });
		expect(failedSession.agentInfo).toEqual({
			name: "copilot-language-server",
			version: "1.0.0",
		});
	});

	it("preserves authMethods when reusing an already-initialized connection (initResult === null)", () => {
		let session = createInitialSession("copilot", "Copilot", "/vault");
		session = applyInitializeResult(session, initResult);
		session = completeSessionCreation(
			session,
			"s1",
			undefined,
			undefined,
			initResult,
		);

		// Start a second session on the same initialized connection
		session = beginSessionCreation(session, "copilot", "Copilot");
		expect(session.authMethods).toEqual([githubAuth]);

		session = completeSessionCreation(
			session,
			"s2",
			undefined,
			undefined,
			null,
		);
		expect(session.state).toBe("ready");
		expect(session.sessionId).toBe("s2");
		expect(session.authMethods).toEqual([githubAuth]);
		expect(session.agentCapabilities).toEqual({ loadSession: true });
	});

	it("clears authMethods and capabilities when switching to a different agent", () => {
		let session = createInitialSession("copilot", "Copilot", "/vault");
		session = applyInitializeResult(session, initResult);
		session = completeSessionCreation(
			session,
			"s1",
			undefined,
			undefined,
			initResult,
		);

		const switched = beginSessionCreation(
			session,
			"claude-code-acp",
			"Claude Code",
		);
		expect(switched.authMethods).toEqual([]);
		expect(switched.agentCapabilities).toBeUndefined();
		expect(switched.promptCapabilities).toBeUndefined();
		expect(switched.agentInfo).toBeUndefined();
	});

	it("rolls back optimistic UI session selection when session/load fails", () => {
		const priorUsage = { sessionId: "session-a", used: 100, size: 1000 };
		const priorModes = {
			availableModes: [{ id: "ask", name: "Ask" }],
			currentModeId: "ask",
		};
		const priorSession: ChatSession = {
			...createInitialSession("copilot", "Copilot", "/vault"),
			sessionId: "session-a",
			state: "ready",
			modes: priorModes,
			usage: priorUsage,
		};
		// Optimistic onSessionLoad("session-b") ran before agentClient.loadSession
		const optimistic: ChatSession = {
			...priorSession,
			sessionId: "session-b",
			usage: undefined,
		};

		const rolledBack = rollbackSessionLoadState(optimistic, "session-b", {
			sessionId: priorSession.sessionId,
			state: priorSession.state,
			modes: priorSession.modes,
			configOptions: priorSession.configOptions,
			usage: priorSession.usage,
		});

		expect(rolledBack.sessionId).toBe("session-a");
		expect(rolledBack.state).toBe("ready");
		expect(rolledBack.modes).toEqual(priorModes);
		expect(rolledBack.usage).toEqual(priorUsage);

		// Does not overwrite if a newer session already replaced session-b
		const newer: ChatSession = { ...optimistic, sessionId: "session-c" };
		expect(
			rollbackSessionLoadState(newer, "session-b", {
				sessionId: "session-a",
				state: "ready",
			}),
		).toBe(newer);

		// Does not overwrite a connection/process error or disconnect that arrived while loading
		const errored: ChatSession = { ...optimistic, state: "error" };
		expect(
			rollbackSessionLoadState(errored, "session-b", {
				sessionId: "session-a",
				state: "ready",
			}),
		).toBe(errored);

		const disconnected: ChatSession = {
			...optimistic,
			state: "disconnected",
		};
		expect(
			rollbackSessionLoadState(disconnected, "session-b", {
				sessionId: "session-a",
				state: "ready",
			}),
		).toBe(disconnected);
	});
});

describe("authentication error classification and ErrorInfo builders", () => {
	it("recognizes -32000 as interactive auth required only when authMethods exist", () => {
		const err = Object.assign(new Error("Authentication required"), {
			code: -32000,
		});
		const otherErr = Object.assign(new Error("Internal error"), {
			code: -32603,
		});

		expect(isAuthenticationRequired(err, [githubAuth])).toBe(true);
		expect(isAuthenticationRequired(err, [])).toBe(false);
		expect(isAuthenticationRequired(otherErr, [githubAuth])).toBe(false);
	});

	it("builds actionable ErrorInfo for auth required and auth failed errors", () => {
		const requiredErr = Object.assign(new Error("Please sign in"), {
			code: -32000,
		});
		const requiredInfo = buildAuthRequiredErrorInfo(requiredErr, [
			githubAuth,
		]);
		expect(requiredInfo.title).toBe("Authentication required");
		expect(requiredInfo.message).toBe("Please sign in");
		expect(requiredInfo.requiresAuth).toBe(true);

		const noMethodsInfo = buildAuthRequiredErrorInfo(requiredErr, []);
		expect(noMethodsInfo.requiresAuth).toBe(false);

		const conflictErr = Object.assign(
			new Error("AuthEnvVarConflict: GITHUB_TOKEN is set"),
			{ code: -32603 },
		);
		const failedInfo = buildAuthFailedErrorInfo(conflictErr, [githubAuth]);
		expect(failedInfo.title).toBe("Authentication failed");
		expect(failedInfo.message).toBe(
			"AuthEnvVarConflict: GITHUB_TOKEN is set",
		);
		expect(failedInfo.requiresAuth).toBe(true);
	});
});

describe("runAuthenticateFlow", () => {
	function makeHarness(options?: {
		sessionId?: string | null;
		state?: SessionState;
		authMethods?: AuthenticationMethod[];
		retry?: (() => Promise<void>) | null;
	}) {
		let sessionId = options?.sessionId ?? null;
		let state: SessionState = options?.state ?? "error";
		const authMethods = options?.authMethods ?? [githubAuth];
		let pendingRetry: (() => Promise<void>) | null = options?.retry ?? null;
		let current = true;

		const stateHistory: SessionState[] = [];
		const errorHistory: Array<ErrorInfo | null> = [];
		const authRequiredHistory: boolean[] = [];
		const settled = vi.fn();
		const fallbackCreateSession = vi.fn().mockResolvedValue(undefined);

		const callbacks = {
			isCurrent: () => current,
			getSessionSnapshot: () => ({ sessionId, state, authMethods }),
			onStateChange: (next: SessionState) => {
				state = next;
				stateHistory.push(next);
			},
			onErrorChange: (next: ErrorInfo | null) => {
				errorHistory.push(next);
			},
			onAuthRequiredChange: (required: boolean) => {
				authRequiredHistory.push(required);
			},
			onAuthenticateSettled: settled,
			consumeRetry: () => {
				const r = pendingRetry;
				pendingRetry = null;
				return r;
			},
			fallbackCreateSession,
		};

		return {
			callbacks,
			stateHistory,
			errorHistory,
			authRequiredHistory,
			settled,
			fallbackCreateSession,
			getState: () => state,
			setSessionId: (id: string | null) => {
				sessionId = id;
			},
			hasPendingRetry: () => pendingRetry !== null,
			supersede: () => {
				current = false;
			},
		};
	}

	it("transitions to authenticating, authenticates, and retries pending session/new on success", async () => {
		const retry = vi.fn().mockImplementation(async () => {
			harness.callbacks.onStateChange("ready");
		});
		const harness = makeHarness({ retry });
		const authenticate = vi.fn().mockResolvedValue(undefined);

		const ok = await runAuthenticateFlow("github_oauth", {
			...harness.callbacks,
			authenticate,
		});

		expect(ok).toBe(true);
		expect(authenticate).toHaveBeenCalledWith("github_oauth");
		expect(harness.settled).toHaveBeenCalledTimes(1);
		expect(retry).toHaveBeenCalledTimes(1);
		expect(harness.hasPendingRetry()).toBe(false);
		expect(harness.stateHistory).toEqual(["authenticating", "ready"]);
		expect(harness.errorHistory[0]?.title).toBe("Authenticating");
		expect(
			harness.errorHistory[harness.errorHistory.length - 1],
		).toBeNull();
		expect(harness.authRequiredHistory).toEqual([false]);
	});

	it("preserves authenticate error details and keeps pending retry for subsequent attempt", async () => {
		const retry = vi.fn().mockResolvedValue(undefined);
		const harness = makeHarness({ retry });
		const cancelError = Object.assign(
			new Error("User cancelled OAuth flow"),
			{ code: -32603 },
		);

		const ok = await runAuthenticateFlow("github_oauth", {
			...harness.callbacks,
			authenticate: vi.fn().mockRejectedValue(cancelError),
		});

		expect(ok).toBe(false);
		expect(retry).not.toHaveBeenCalled();
		expect(harness.hasPendingRetry()).toBe(true);
		expect(harness.getState()).toBe("error");
		const lastError = harness.errorHistory[harness.errorHistory.length - 1];
		expect(lastError?.title).toBe("Authentication failed");
		expect(lastError?.message).toBe("User cancelled OAuth flow");
		expect(lastError?.requiresAuth).toBe(true);

		// User retries and succeeds — original pending retry still executes
		const secondOk = await runAuthenticateFlow("github_oauth", {
			...harness.callbacks,
			authenticate: vi.fn().mockResolvedValue(undefined),
		});
		expect(secondOk).toBe(true);
		expect(retry).toHaveBeenCalledTimes(1);
	});

	it("restores ready state before retrying prompt-time auth on an existing session", async () => {
		const statesDuringRetry: SessionState[] = [];
		const retry = vi.fn().mockImplementation(async () => {
			statesDuringRetry.push(harness.getState());
		});
		const harness = makeHarness({
			sessionId: "existing-session",
			state: "ready",
			retry,
		});

		const ok = await runAuthenticateFlow("github_oauth", {
			...harness.callbacks,
			authenticate: vi.fn().mockResolvedValue(undefined),
		});

		expect(ok).toBe(true);
		expect(statesDuringRetry).toEqual(["ready"]);
		expect(harness.stateHistory).toEqual(["authenticating", "ready"]);
	});

	it("discards late authentication results when superseded by a newer lifecycle event", async () => {
		const retry = vi.fn().mockResolvedValue(undefined);
		const harness = makeHarness({ retry });

		const ok = await runAuthenticateFlow("github_oauth", {
			...harness.callbacks,
			authenticate: async () => {
				harness.supersede();
			},
		});

		expect(ok).toBe(false);
		expect(retry).not.toHaveBeenCalled();
		expect(harness.settled).toHaveBeenCalledTimes(1);
	});

	it("surfaces retry failures and exits authenticating state if retried session/load throws", async () => {
		const retry = vi
			.fn()
			.mockRejectedValue(
				Object.assign(new Error("Session not found"), { code: -32002 }),
			);
		const harness = makeHarness({ retry });

		const ok = await runAuthenticateFlow("github_oauth", {
			...harness.callbacks,
			authenticate: vi.fn().mockResolvedValue(undefined),
		});

		expect(ok).toBe(false);
		expect(harness.getState()).toBe("error");
		const lastError = harness.errorHistory[harness.errorHistory.length - 1];
		expect(lastError?.message).toBe("Session not found");
	});
});
