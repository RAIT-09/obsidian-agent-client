/**
 * Sub-hook for managing agent session lifecycle and configuration.
 *
 * Handles session creation, restart, close, config/mode/model management,
 * and session-level update processing.
 */

import * as React from "react";
const { useState, useCallback, useRef } = React;

import type {
	ChatSession,
	SessionModeState,
	SessionUpdate,
	SessionConfigOption,
} from "../types/session";
import type { AcpClient } from "../acp/acp-client";
import type { ISettingsAccess } from "../services/settings-service";
import { AcpErrorCode, type ErrorInfo } from "../types/errors";
import { extractErrorCode, extractErrorMessage } from "../utils/error-utils";
import { getLogger } from "../utils/logger";
import {
	type AgentDisplayInfo,
	getDefaultAgentId,
	getAvailableAgentsFromSettings,
	getCurrentAgent,
	findAgentSettings,
	buildAgentConfigWithApiKey,
	createInitialSession,
} from "../services/session-helpers";
import {
	type RequireAuthOptions,
	type SessionLoadRollbackState,
	applyInitializeResult,
	applyLegacyValue,
	beginSessionCreation,
	buildAuthFailedErrorInfo,
	buildAuthRequiredErrorInfo,
	completeSessionCreation,
	isAuthenticationRequired,
	rollbackSessionLoadState,
	tryRestoreConfigOption,
	restoreSavedConfigOptions,
	restoreLegacyConfig,
	runAuthenticateFlow,
} from "../services/session-state";

export type {
	RequireAuthOptions,
	SessionLoadRollbackState,
} from "../services/session-state";

// ============================================================================
// Types
// ============================================================================

export interface UseAgentSessionReturn {
	session: ChatSession;
	isReady: boolean;
	isAuthRequired: boolean;

	// Session lifecycle
	createSession: (
		overrideAgentId?: string,
		overrideCwd?: string,
	) => Promise<void>;
	restartSession: (
		newAgentId?: string,
		overrideCwd?: string,
	) => Promise<void>;
	closeSession: () => Promise<void>;
	forceRestartAgent: () => Promise<void>;
	cancelOperation: () => Promise<void>;
	getAvailableAgents: () => AgentDisplayInfo[];
	updateSessionFromLoad: (
		sessionId: string,
		modes?: SessionModeState,
		configOptions?: SessionConfigOption[],
	) => Promise<void>;
	rollbackSessionFromLoad: (
		attemptedSessionId: string,
		previous: SessionLoadRollbackState,
		expectedGeneration?: number,
	) => boolean;
	getSessionGeneration: () => number;

	// Authentication
	authenticate: (methodId: string) => Promise<void>;
	requireAuth: (
		error: unknown,
		retry: () => Promise<void>,
		options?: RequireAuthOptions,
	) => void;
	setAuthenticating: (
		isAuthenticating: boolean,
		owner?: symbol,
		expectedSessionId?: string,
	) => void;
	clearPendingAuth: () => void;

	// Config
	setMode: (modeId: string) => Promise<void>;
	setConfigOption: (configId: string, value: string) => Promise<void>;

	/** Handle session-level updates (commands, mode, config, usage, error) */
	handleSessionUpdate: (update: SessionUpdate) => void;
}

// ============================================================================
// Hook Implementation
// ============================================================================

export function useAgentSession(
	agentClient: AcpClient,
	settingsAccess: ISettingsAccess,
	workingDirectory: string,
	setErrorInfo: (error: ErrorInfo | null) => void,
	initialAgentId?: string,
): UseAgentSessionReturn {
	// ============================================================
	// Session State
	// ============================================================

	const initialSettings = settingsAccess.getSnapshot();
	const effectiveInitialAgentId =
		initialAgentId || getDefaultAgentId(initialSettings);
	const initialAgent = getCurrentAgent(
		initialSettings,
		effectiveInitialAgentId,
	);

	const [session, setSession] = useState<ChatSession>(() =>
		createInitialSession(
			effectiveInitialAgentId,
			initialAgent.displayName,
			workingDirectory,
		),
	);
	const [isAuthRequired, setIsAuthRequired] = useState(false);

	const isReady = session.state === "ready";

	// Ref for accessing latest session in callbacks without deps
	const sessionRef = useRef(session);
	sessionRef.current = session;

	// Generation counter for createSession: a run superseded by a newer call
	// must not paint its late result — success or failure — over the newer
	// attempt (mirrors useAgentMessages' generationRef, #200). Without this,
	// the superseded run's rejection ("ACP connection closed" after its
	// process is killed by the newer initialize) lands AFTER the newer run
	// cleared errorInfo, leaving a stale error banner over a working session.
	const createGenerationRef = useRef(0);

	// Pending operation to retry automatically after interactive authenticate() succeeds
	const pendingAuthRetryRef = useRef<(() => Promise<void>) | null>(null);
	const isAuthenticatingRef = useRef(false);
	// Tracks which prompt-level automatic auth currently owns the "authenticating"
	// state so superseded sends cannot set or clear a newer operation's state.
	const autoAuthOwnerRef = useRef<{
		token: symbol;
		generation: number;
	} | null>(null);
	// Tracks the latest optimistic/loaded session ID synchronously so rollback
	// works for immediate failures before React commits while rejecting stale
	// failures after another load/reload took over.
	const activeLoadSessionIdRef = useRef<string | null>(null);
	const createSessionRef = useRef<
		(overrideAgentId?: string, overrideCwd?: string) => Promise<void>
	>(async () => {});

	// ============================================================
	// Session Update Handler (session-level only)
	// ============================================================

	const handleSessionUpdate = useCallback(
		(update: SessionUpdate) => {
			switch (update.type) {
				case "available_commands_update":
					setSession((prev) => ({
						...prev,
						availableCommands: update.commands,
					}));
					break;
				case "current_mode_update":
					setSession((prev) => {
						if (!prev.modes) return prev;
						return {
							...prev,
							modes: {
								...prev.modes,
								currentModeId: update.currentModeId,
							},
						};
					});
					break;
				case "config_option_update":
					setSession((prev) => ({
						...prev,
						configOptions: update.configOptions,
					}));
					break;
				case "usage_update":
					setSession((prev) => ({
						...prev,
						usage: {
							sessionId: update.sessionId,
							used: update.used,
							size: update.size,
							cost: update.cost ?? undefined,
						},
					}));
					break;
				case "process_error":
					++createGenerationRef.current;
					pendingAuthRetryRef.current = null;
					isAuthenticatingRef.current = false;
					autoAuthOwnerRef.current = null;
					activeLoadSessionIdRef.current = null;
					setIsAuthRequired(false);
					setSession((prev) => ({ ...prev, state: "error" }));
					setErrorInfo({
						title: update.error.title || "Agent Error",
						message: update.error.message || "An error occurred",
						suggestion: update.error.suggestion,
					});
					break;
			}
		},
		[setErrorInfo],
	);

	// ============================================================
	// Session Lifecycle
	// ============================================================

	const createSession = useCallback(
		async (overrideAgentId?: string, overrideCwd?: string) => {
			const generation = ++createGenerationRef.current;
			pendingAuthRetryRef.current = null;
			isAuthenticatingRef.current = false;
			autoAuthOwnerRef.current = null;
			activeLoadSessionIdRef.current = null;
			setIsAuthRequired(false);

			const effectiveCwd = overrideCwd || workingDirectory;
			const settings = settingsAccess.getSnapshot();
			const agentId = overrideAgentId || getDefaultAgentId(settings);
			const currentAgent = getCurrentAgent(settings, agentId);
			const isReusingConnection =
				agentClient.isInitialized() &&
				agentClient.getCurrentAgentId() === agentId;
			let effectiveAuthMethods =
				isReusingConnection && sessionRef.current.agentId === agentId
					? sessionRef.current.authMethods
					: [];

			setSession((prev) =>
				beginSessionCreation(prev, agentId, currentAgent.displayName),
			);
			setErrorInfo(null);

			try {
				const agentSettings = findAgentSettings(settings, agentId);

				if (!agentSettings) {
					setSession((prev) => ({ ...prev, state: "error" }));
					setErrorInfo({
						title: "Agent Not Found",
						message: `Agent with ID "${agentId}" not found in settings`,
						suggestion:
							"Please check your agent configuration in settings.",
					});
					return;
				}

				const agentConfig = buildAgentConfigWithApiKey(
					agentSettings,
					agentId,
					effectiveCwd,
				);

				const initResult = !isReusingConnection
					? await agentClient.initialize(agentConfig)
					: null;

				if (generation !== createGenerationRef.current) {
					return;
				}

				if (initResult) {
					effectiveAuthMethods = initResult.authMethods;
					setSession((prev) =>
						applyInitializeResult(prev, initResult),
					);
				}

				const sessionResult =
					await agentClient.newSession(effectiveCwd);

				// Pre-compute restored modes/configOptions BEFORE
				// marking state as "ready" to avoid a UI race: without this,
				// the dropdowns briefly show the agent's default values and
				// a message sent during the window hits the agent in the
				// wrong mode. With this, the first render after session
				// creation already shows the user's saved selection.
				let finalModes = sessionResult.modes;
				let finalConfigOptions = sessionResult.configOptions;

				if (sessionResult.configOptions && sessionResult.sessionId) {
					let configOptions = sessionResult.configOptions;
					configOptions = await restoreSavedConfigOptions(
						agentClient,
						sessionResult.sessionId,
						configOptions,
						settings.lastUsedConfigOptions[agentId],
					);
					configOptions = await tryRestoreConfigOption(
						agentClient,
						sessionResult.sessionId,
						configOptions,
						"model",
						settings.lastUsedModels[agentId],
					);
					configOptions = await tryRestoreConfigOption(
						agentClient,
						sessionResult.sessionId,
						configOptions,
						"mode",
						settings.lastUsedModes[agentId],
					);
					finalConfigOptions = configOptions;
				} else if (sessionResult.sessionId) {
					const restored = await restoreLegacyConfig(
						agentClient,
						sessionResult,
						settings.lastUsedModes[agentId],
					);
					finalModes = restored.modes;
				}

				// Superseded by a newer createSession — its state is already
				// authoritative; discard this run's result.
				if (generation !== createGenerationRef.current) {
					return;
				}
				setSession((prev) =>
					completeSessionCreation(
						prev,
						sessionResult.sessionId,
						finalModes,
						finalConfigOptions,
						initResult,
					),
				);
			} catch (error) {
				if (generation !== createGenerationRef.current) {
					return;
				}
				setSession((prev) => ({
					...prev,
					authMethods: effectiveAuthMethods,
					state: "error",
				}));
				if (isAuthenticationRequired(error, effectiveAuthMethods)) {
					pendingAuthRetryRef.current = () =>
						createSessionRef.current(agentId, effectiveCwd);
					setIsAuthRequired(true);
					setErrorInfo(
						buildAuthRequiredErrorInfo(error, effectiveAuthMethods),
					);
					return;
				}
				if (
					extractErrorCode(error) ===
					AcpErrorCode.AUTHENTICATION_REQUIRED
				) {
					setErrorInfo(buildAuthRequiredErrorInfo(error, []));
					return;
				}
				setErrorInfo({
					title: "Session Creation Failed",
					message: `Failed to create new session: ${extractErrorMessage(error)}`,
					suggestion:
						"Please check the agent configuration and try again.",
				});
			}
		},
		[agentClient, settingsAccess, workingDirectory, setErrorInfo],
	);
	createSessionRef.current = createSession;

	const restartSession = useCallback(
		async (newAgentId?: string, overrideCwd?: string) => {
			await createSession(newAgentId, overrideCwd);
		},
		[createSession],
	);

	const closeSession = useCallback(async () => {
		++createGenerationRef.current;
		pendingAuthRetryRef.current = null;
		isAuthenticatingRef.current = false;
		autoAuthOwnerRef.current = null;
		activeLoadSessionIdRef.current = null;
		setIsAuthRequired(false);
		const s = sessionRef.current;
		if (s.sessionId) {
			try {
				await agentClient.cancel(s.sessionId);
			} catch (error) {
				getLogger().warn("Failed to cancel session:", error);
			}
		}
		try {
			await agentClient.disconnect();
		} catch (error) {
			getLogger().warn("Failed to disconnect:", error);
		}
		setSession((prev) => ({
			...prev,
			sessionId: null,
			state: "disconnected",
		}));
	}, [agentClient]);

	const forceRestartAgent = useCallback(async () => {
		++createGenerationRef.current;
		pendingAuthRetryRef.current = null;
		isAuthenticatingRef.current = false;
		autoAuthOwnerRef.current = null;
		activeLoadSessionIdRef.current = null;
		setIsAuthRequired(false);
		const currentAgentId = sessionRef.current.agentId;
		await agentClient.disconnect();
		await createSession(currentAgentId);
	}, [agentClient, createSession]);

	// ============================================================
	// Authentication
	// ============================================================

	const requireAuth = useCallback(
		(
			error: unknown,
			retry: () => Promise<void>,
			options?: RequireAuthOptions,
		) => {
			const authMethods = sessionRef.current.authMethods;
			pendingAuthRetryRef.current = retry;
			setIsAuthRequired(authMethods.length > 0);
			if (!options?.preserveSession) {
				setSession((prev) => ({
					...prev,
					sessionId: null,
					state: "error",
				}));
			}
			setErrorInfo(
				options?.authFailed
					? buildAuthFailedErrorInfo(error, authMethods)
					: buildAuthRequiredErrorInfo(error, authMethods),
			);
		},
		[setErrorInfo],
	);

	const setAuthenticating = useCallback(
		(
			isAuthenticating: boolean,
			owner?: symbol,
			expectedSessionId?: string,
		) => {
			if (isAuthenticating) {
				if (
					isAuthenticatingRef.current ||
					sessionRef.current.state !== "ready" ||
					(expectedSessionId !== undefined &&
						sessionRef.current.sessionId !== expectedSessionId)
				) {
					return;
				}
				if (owner) {
					autoAuthOwnerRef.current = {
						token: owner,
						generation: createGenerationRef.current,
					};
				}
				setSession((prev) =>
					prev.state !== "ready" ||
					(expectedSessionId !== undefined &&
						prev.sessionId !== expectedSessionId)
						? prev
						: { ...prev, state: "authenticating" },
				);
				return;
			}

			if (owner) {
				const active = autoAuthOwnerRef.current;
				if (
					!active ||
					active.token !== owner ||
					active.generation !== createGenerationRef.current
				) {
					return;
				}
				autoAuthOwnerRef.current = null;
			}

			setSession((prev) =>
				prev.state === "authenticating"
					? { ...prev, state: prev.sessionId ? "ready" : "error" }
					: prev,
			);
		},
		[],
	);

	const clearPendingAuth = useCallback(() => {
		pendingAuthRetryRef.current = null;
		setIsAuthRequired(false);
	}, []);

	const authenticate = useCallback(
		async (methodId: string): Promise<void> => {
			if (isAuthenticatingRef.current) {
				return;
			}
			const authGeneration = createGenerationRef.current;
			isAuthenticatingRef.current = true;
			autoAuthOwnerRef.current = null;

			await runAuthenticateFlow(methodId, {
				authenticate: (id) => agentClient.authenticate(id),
				isCurrent: () => authGeneration === createGenerationRef.current,
				getSessionSnapshot: () => ({
					sessionId: sessionRef.current.sessionId,
					state: sessionRef.current.state,
					authMethods: sessionRef.current.authMethods,
				}),
				onStateChange: (state) => {
					setSession((prev) => ({ ...prev, state }));
				},
				onErrorChange: setErrorInfo,
				onAuthRequiredChange: setIsAuthRequired,
				onAuthenticateSettled: () => {
					isAuthenticatingRef.current = false;
				},
				consumeRetry: () => {
					const retry = pendingAuthRetryRef.current;
					pendingAuthRetryRef.current = null;
					return retry;
				},
				fallbackCreateSession: () => {
					const s = sessionRef.current;
					return createSessionRef.current(
						s.agentId,
						s.workingDirectory,
					);
				},
			});
		},
		[agentClient, setErrorInfo],
	);

	const cancelOperation = useCallback(async () => {
		const s = sessionRef.current;
		if (!s.sessionId) return;
		try {
			await agentClient.cancel(s.sessionId);
			setSession((prev) => ({ ...prev, state: "ready" }));
		} catch (error) {
			getLogger().warn("Failed to cancel operation:", error);
			setSession((prev) => ({ ...prev, state: "ready" }));
		}
	}, [agentClient]);

	const getAvailableAgents = useCallback(() => {
		const settings = settingsAccess.getSnapshot();
		return getAvailableAgentsFromSettings(settings);
	}, [settingsAccess]);

	const updateSessionFromLoad = useCallback(
		async (
			sessionId: string,
			modes?: SessionModeState,
			configOptions?: SessionConfigOption[],
		) => {
			// Record synchronously before any await so immediate load failures
			// (before React commits) and concurrent reloads are distinguished.
			const loadGen = createGenerationRef.current;
			activeLoadSessionIdRef.current = sessionId;

			// Pre-compute restored config BEFORE marking ready to avoid a UI
			// race where the dropdowns briefly show the agent's current values
			// before the user's saved selection is re-applied. See the matching
			// refactor in createSession for the rationale.
			const s = sessionRef.current;
			const settings = settingsAccess.getSnapshot();
			const agentId = s.agentId;

			let finalModes = modes;
			let finalConfigOptions = configOptions;

			if (configOptions && sessionId) {
				let restored = configOptions;
				restored = await restoreSavedConfigOptions(
					agentClient,
					sessionId,
					restored,
					settings.lastUsedConfigOptions[agentId],
				);
				restored = await tryRestoreConfigOption(
					agentClient,
					sessionId,
					restored,
					"model",
					settings.lastUsedModels[agentId],
				);
				restored = await tryRestoreConfigOption(
					agentClient,
					sessionId,
					restored,
					"mode",
					settings.lastUsedModes[agentId],
				);
				finalConfigOptions = restored;
			} else if (sessionId && modes) {
				const restored = await restoreLegacyConfig(
					agentClient,
					{ sessionId, modes, configOptions: undefined },
					settings.lastUsedModes[agentId],
				);
				finalModes = restored.modes;
			}

			if (loadGen !== createGenerationRef.current) {
				return;
			}

			autoAuthOwnerRef.current = null;
			pendingAuthRetryRef.current = null;
			setIsAuthRequired(false);
			setErrorInfo(null);
			setSession((prev) => ({
				...prev,
				sessionId,
				state: "ready",
				modes: finalModes ?? prev.modes,
				configOptions: finalConfigOptions ?? prev.configOptions,
				// Keep only the usage that this session reported. Comparing the
				// React session ID is not enough: AcpClient passes a fork's
				// updates before this call sets the fork's ID, and the previous
				// session's updates until a restore's load starts, after the
				// restore set the new ID.
				usage:
					prev.usage?.sessionId === sessionId
						? prev.usage
						: undefined,
				lastActivityAt: new Date(),
			}));
		},
		[agentClient, settingsAccess, setErrorInfo],
	);

	const getSessionGeneration = useCallback(
		() => createGenerationRef.current,
		[],
	);

	const rollbackSessionFromLoad = useCallback(
		(
			attemptedSessionId: string,
			previous: SessionLoadRollbackState,
			expectedGeneration?: number,
		): boolean => {
			if (
				expectedGeneration !== undefined &&
				expectedGeneration !== createGenerationRef.current
			) {
				return false;
			}
			if (activeLoadSessionIdRef.current !== attemptedSessionId) {
				return false;
			}
			activeLoadSessionIdRef.current = previous.sessionId;
			setSession((prev) =>
				rollbackSessionLoadState(prev, attemptedSessionId, previous),
			);
			return previous.sessionId !== null;
		},
		[],
	);

	// ============================================================
	// Config (including legacy)
	// ============================================================

	const setLegacyConfigValue = useCallback(
		async (value: string) => {
			const s = sessionRef.current;
			if (!s.sessionId) {
				getLogger().debug("Cannot set mode: no active session");
				return;
			}

			const previousValue = s.modes?.currentModeId;

			setSession((prev) => applyLegacyValue(prev, value));

			try {
				await agentClient.setSessionMode(s.sessionId, value);

				if (s.agentId) {
					const currentSettings = settingsAccess.getSnapshot();
					void settingsAccess.updateSettings({
						lastUsedModes: {
							...currentSettings.lastUsedModes,
							[s.agentId]: value,
						},
					});
				}
			} catch (error) {
				getLogger().error("Failed to set mode:", error);
				if (previousValue) {
					setSession((prev) => applyLegacyValue(prev, previousValue));
				}
			}
		},
		[agentClient, settingsAccess],
	);

	const setMode = useCallback(
		(modeId: string) => setLegacyConfigValue(modeId),
		[setLegacyConfigValue],
	);

	const setConfigOption = useCallback(
		async (configId: string, value: string) => {
			const s = sessionRef.current;
			if (!s.sessionId) {
				getLogger().debug(
					"Cannot set config option: no active session",
				);
				return;
			}

			const previousConfigOptions = s.configOptions;

			setSession((prev) => {
				if (!prev.configOptions) return prev;
				return {
					...prev,
					configOptions: prev.configOptions.map((opt) =>
						opt.id === configId && opt.type === "select"
							? { ...opt, currentValue: value }
							: opt,
					),
				};
			});

			try {
				const updatedOptions = await agentClient.setSessionConfigOption(
					s.sessionId,
					configId,
					value,
				);
				setSession((prev) => ({
					...prev,
					configOptions: updatedOptions,
				}));

				const changedOption = updatedOptions.find(
					(o) => o.id === configId,
				);
				if (changedOption && s.agentId) {
					const currentSettings = settingsAccess.getSnapshot();
					if (changedOption.category === "model") {
						void settingsAccess.updateSettings({
							lastUsedModels: {
								...currentSettings.lastUsedModels,
								[s.agentId]: value,
							},
						});
					} else if (changedOption.category === "mode") {
						void settingsAccess.updateSettings({
							lastUsedModes: {
								...currentSettings.lastUsedModes,
								[s.agentId]: value,
							},
						});
					} else if (
						configId !== "__proto__" &&
						configId !== "constructor"
					) {
						const allOptions =
							currentSettings.lastUsedConfigOptions;
						const agentOptions = allOptions[s.agentId] ?? {};
						void settingsAccess.updateSettings({
							lastUsedConfigOptions: {
								...allOptions,
								[s.agentId]: {
									...agentOptions,
									[configId]: value,
								},
							},
						});
					}
				}
			} catch (error) {
				getLogger().error("Failed to set config option:", error);
				if (previousConfigOptions) {
					setSession((prev) => ({
						...prev,
						configOptions: previousConfigOptions,
					}));
				}
			}
		},
		[agentClient, settingsAccess],
	);

	// ============================================================
	// Return
	// ============================================================

	return {
		session,
		isReady,
		isAuthRequired,
		createSession,
		restartSession,
		closeSession,
		forceRestartAgent,
		cancelOperation,
		getAvailableAgents,
		updateSessionFromLoad,
		rollbackSessionFromLoad,
		getSessionGeneration,
		authenticate,
		requireAuth,
		setAuthenticating,
		clearPendingAuth,
		setMode,
		setConfigOption,
		handleSessionUpdate,
	};
}
