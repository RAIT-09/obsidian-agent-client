/**
 * Pure functions for session state updates.
 *
 * These functions are extracted from useSession to keep the hook thin
 * and to allow independent testing. They handle session config restoration
 * and legacy mode/model management.
 */

import type {
	AuthenticationMethod,
	ChatSession,
	InitializeResult,
	SessionConfigOption,
	SessionModeState,
	SessionResult,
	SessionState,
} from "../types/session";
import { flattenConfigSelectOptions } from "../types/session";
import { AcpErrorCode, type ErrorInfo } from "../types/errors";
import { extractErrorCode, extractErrorMessage } from "../utils/error-utils";
import type { AcpClient } from "../acp/acp-client";

// ============================================================================
// Session Creation & Initialization State Helpers
// ============================================================================

/**
 * Prepare session state when starting a new session.
 * Preserves connection-level metadata (authMethods, capabilities, agentInfo)
 * when staying on the same agent so reusing an already-initialized connection
 * does not wipe advertised auth methods or capabilities.
 */
export function beginSessionCreation(
	prev: ChatSession,
	agentId: string,
	agentDisplayName: string,
	now: Date = new Date(),
): ChatSession {
	const isSameAgent = prev.agentId === agentId;
	return {
		...prev,
		sessionId: null,
		state: "initializing",
		agentId,
		agentDisplayName,
		authMethods: isSameAgent ? prev.authMethods : [],
		availableCommands: undefined,
		modes: undefined,
		configOptions: undefined,
		usage: undefined,
		promptCapabilities: isSameAgent ? prev.promptCapabilities : undefined,
		agentCapabilities: isSameAgent ? prev.agentCapabilities : undefined,
		agentInfo: isSameAgent ? prev.agentInfo : undefined,
		createdAt: now,
		lastActivityAt: now,
	};
}

/**
 * Persist connection-level data from ACP `initialize` immediately so it is
 * retained even if the subsequent `session/new` fails with -32000.
 */
export function applyInitializeResult(
	prev: ChatSession,
	initResult: InitializeResult,
): ChatSession {
	return {
		...prev,
		authMethods: initResult.authMethods,
		promptCapabilities: initResult.promptCapabilities,
		agentCapabilities: initResult.agentCapabilities,
		agentInfo: initResult.agentInfo,
	};
}

/**
 * Finalize session state once `session/new` and config restoration succeed.
 * Keeps `prev.authMethods` and capabilities when `initResult` is null (reused
 * connection).
 */
export function completeSessionCreation(
	prev: ChatSession,
	sessionId: string,
	modes: SessionModeState | undefined,
	configOptions: SessionConfigOption[] | undefined,
	initResult: InitializeResult | null,
	now: Date = new Date(),
): ChatSession {
	return {
		...prev,
		sessionId,
		state: "ready",
		authMethods: initResult ? initResult.authMethods : prev.authMethods,
		modes,
		configOptions,
		promptCapabilities: initResult
			? initResult.promptCapabilities
			: prev.promptCapabilities,
		agentCapabilities: initResult
			? initResult.agentCapabilities
			: prev.agentCapabilities,
		agentInfo: initResult ? initResult.agentInfo : prev.agentInfo,
		lastActivityAt: now,
	};
}

export interface SessionLoadRollbackState {
	sessionId: string | null;
	state: SessionState;
	modes?: SessionModeState;
	configOptions?: SessionConfigOption[];
	usage?: ChatSession["usage"];
}

/**
 * Restore the prior UI session identity when `session/load` or `session/resume`
 * fails after optimistically selecting `attemptedSessionId` for replay.
 * Only rolls back if no newer session has replaced `attemptedSessionId`.
 */
export function rollbackSessionLoadState(
	prev: ChatSession,
	attemptedSessionId: string,
	previous: SessionLoadRollbackState,
): ChatSession {
	if (
		prev.sessionId !== attemptedSessionId ||
		prev.state === "error" ||
		prev.state === "disconnected"
	) {
		return prev;
	}
	return {
		...prev,
		sessionId: previous.sessionId,
		state: previous.state,
		modes: previous.modes,
		configOptions: previous.configOptions,
		usage: previous.usage,
	};
}

// ============================================================================
// Authentication Helpers
// ============================================================================

export interface RequireAuthOptions {
	/** Preserve current sessionId and "ready" state (e.g. prompt-time or fork -32000). */
	preserveSession?: boolean;
	/** Show "Authentication failed" title (e.g. automatic authenticate() failed). */
	authFailed?: boolean;
}

/**
 * Whether an error is ACP -32000 (AUTHENTICATION_REQUIRED) and the agent has
 * advertised at least one interactive auth method.
 */
export function isAuthenticationRequired(
	error: unknown,
	authMethods: readonly AuthenticationMethod[],
): boolean {
	return (
		extractErrorCode(error) === AcpErrorCode.AUTHENTICATION_REQUIRED &&
		authMethods.length > 0
	);
}

/**
 * Build user-facing ErrorInfo for an ACP -32000 authentication requirement.
 */
export function buildAuthRequiredErrorInfo(
	error: unknown,
	authMethods: readonly AuthenticationMethod[],
): ErrorInfo {
	const hasMethods = authMethods.length > 0;
	return {
		title: "Authentication required",
		message: extractErrorMessage(error),
		suggestion: hasMethods
			? authMethods.length === 1
				? "Sign in using the button below to continue."
				: "Choose an authentication method below to sign in."
			: "Check if you are logged in or if your API key is set correctly.",
		requiresAuth: hasMethods,
	};
}

/**
 * Build user-facing banner info while ACP `authenticate` is in progress.
 */
export function buildAuthenticatingErrorInfo(): ErrorInfo {
	return {
		title: "Authenticating",
		message: "Waiting for authentication to complete...",
		requiresAuth: true,
	};
}

/**
 * Build user-facing ErrorInfo when ACP `authenticate` fails, preserving the
 * agent's error message (e.g. env-var conflict or cancellation).
 */
export function buildAuthFailedErrorInfo(
	error: unknown,
	authMethods: readonly AuthenticationMethod[],
): ErrorInfo {
	const hasMethods = authMethods.length > 0;
	return {
		title: "Authentication failed",
		message: extractErrorMessage(error),
		suggestion: hasMethods
			? "Try signing in again or check your agent configuration."
			: "Check your agent configuration and try again.",
		requiresAuth: hasMethods,
	};
}

export interface AuthenticateFlowCallbacks {
	authenticate: (methodId: string) => Promise<void>;
	/** Returns false if superseded by a newer session lifecycle action */
	isCurrent: () => boolean;
	getSessionSnapshot: () => {
		sessionId: string | null;
		state: SessionState;
		authMethods: AuthenticationMethod[];
	};
	onStateChange: (state: SessionState) => void;
	onErrorChange: (error: ErrorInfo | null) => void;
	onAuthRequiredChange: (required: boolean) => void;
	/** Called once the `authenticate` RPC settles, before any retry runs */
	onAuthenticateSettled?: () => void;
	consumeRetry: () => (() => Promise<void>) | null;
	fallbackCreateSession: () => Promise<void>;
}

/**
 * Execute an interactive ACP `authenticate` flow with state transitions,
 * error detail preservation, and automatic retry of the pending operation.
 */
export async function runAuthenticateFlow(
	methodId: string,
	callbacks: AuthenticateFlowCallbacks,
): Promise<boolean> {
	const { sessionId } = callbacks.getSessionSnapshot();
	const hadSession = sessionId !== null;

	callbacks.onStateChange("authenticating");
	callbacks.onErrorChange(buildAuthenticatingErrorInfo());

	try {
		await callbacks.authenticate(methodId);
	} catch (error) {
		callbacks.onAuthenticateSettled?.();
		if (!callbacks.isCurrent()) {
			return false;
		}
		const { authMethods } = callbacks.getSessionSnapshot();
		callbacks.onStateChange(hadSession ? "ready" : "error");
		callbacks.onAuthRequiredChange(authMethods.length > 0);
		callbacks.onErrorChange(buildAuthFailedErrorInfo(error, authMethods));
		return false;
	}

	callbacks.onAuthenticateSettled?.();
	if (!callbacks.isCurrent()) {
		return false;
	}

	callbacks.onErrorChange(null);
	callbacks.onAuthRequiredChange(false);

	const retry = callbacks.consumeRetry();
	try {
		if (retry) {
			if (hadSession) {
				callbacks.onStateChange("ready");
			}
			await retry();
		} else if (hadSession) {
			callbacks.onStateChange("ready");
		} else {
			await callbacks.fallbackCreateSession();
		}
	} catch (retryError) {
		if (callbacks.isCurrent()) {
			const snap = callbacks.getSessionSnapshot();
			if (snap.state === "authenticating") {
				callbacks.onStateChange(snap.sessionId ? "ready" : "error");
			}
			callbacks.onErrorChange({
				title: "Operation failed",
				message: extractErrorMessage(retryError),
				suggestion: "Try again or restart the agent session.",
			});
		}
		return false;
	}

	return true;
}

// ============================================================================
// Legacy Config Helpers
// ============================================================================

/**
 * Apply a legacy mode/model value to the session state.
 * Used for both optimistic updates and rollbacks.
 */
export function applyLegacyValue(
	prev: ChatSession,
	value: string,
): ChatSession {
	if (!prev.modes) return prev;
	return { ...prev, modes: { ...prev.modes, currentModeId: value } };
}

// ============================================================================
// Config Restore Helpers
// ============================================================================

/**
 * Try to restore a saved config option value by category.
 * Returns updated configOptions if restored, or the original if unchanged.
 */
export async function tryRestoreConfigOption(
	agentClient: AcpClient,
	sessionId: string,
	configOptions: SessionConfigOption[],
	category: string,
	savedValue: string | undefined,
): Promise<SessionConfigOption[]> {
	if (!savedValue) return configOptions;

	const option = configOptions.find((o) => o.category === category);
	if (!option || option.type !== "select") return configOptions;
	if (savedValue === option.currentValue) return configOptions;
	if (
		!flattenConfigSelectOptions(option.options).some(
			(o) => o.value === savedValue,
		)
	)
		return configOptions;

	try {
		return await agentClient.setSessionConfigOption(
			sessionId,
			option.id,
			savedValue,
		);
	} catch {
		return configOptions;
	}
}

/**
 * Restore saved config option values by option id (non-legacy config options;
 * model/mode use the category-based path above + lastUsedModels/lastUsedModes).
 * Applies each saved value that still maps to a currently-available choice;
 * unknown ids and stale/unavailable values are skipped. Mirrors the validation
 * in tryRestoreConfigOption but keyed by id instead of category.
 */
export async function restoreSavedConfigOptions(
	agentClient: AcpClient,
	sessionId: string,
	configOptions: SessionConfigOption[],
	savedById: Record<string, string> | undefined,
): Promise<SessionConfigOption[]> {
	if (!savedById) return configOptions;

	let result = configOptions;
	for (const [optionId, savedValue] of Object.entries(savedById)) {
		const option = result.find((o) => o.id === optionId);
		if (!option || option.type !== "select") continue;
		if (savedValue === option.currentValue) continue;
		if (
			!flattenConfigSelectOptions(option.options).some(
				(o) => o.value === savedValue,
			)
		)
			continue;
		try {
			result = await agentClient.setSessionConfigOption(
				sessionId,
				optionId,
				savedValue,
			);
		} catch {
			// Keep current value on failure.
		}
	}
	return result;
}

/**
 * Restore last used mode/model via legacy APIs.
 * Only called when configOptions is not available.
 *
 * Returns the final modes/models state after restoration (or the originals
 * if no restoration was needed or if the agent-side calls failed).
 * The caller is responsible for applying these to session state.
 * This function has no side effects on React state so callers can sequence
 * the restore BEFORE marking the session as "ready", avoiding a UI race
 * where the dropdown briefly shows the agent's default mode/model before
 * the user's saved selection is re-applied.
 */
export async function restoreLegacyConfig(
	agentClient: AcpClient,
	sessionResult: SessionResult,
	savedModeId: string | undefined,
): Promise<{
	modes: SessionResult["modes"];
}> {
	let modes = sessionResult.modes;

	if (!sessionResult.sessionId) return { modes };

	// Legacy mode restore
	if (modes && savedModeId) {
		if (
			savedModeId !== modes.currentModeId &&
			modes.availableModes.some((m) => m.id === savedModeId)
		) {
			try {
				await agentClient.setSessionMode(
					sessionResult.sessionId,
					savedModeId,
				);
				modes = { ...modes, currentModeId: savedModeId };
			} catch {
				// Agent default is fine as fallback
			}
		}
	}

	return { modes };
}
