import { useRef, useCallback, useEffect } from "react";
import { Notice, Platform } from "obsidian";
import { SessionHistoryModal } from "../ui/SessionHistoryModal";
import { useSettingsSelector } from "./useSettings";
import { getLogger } from "../utils/logger";
import { convertWslPathToWindows } from "../utils/platform";
import { extractErrorMessage } from "../utils/error-utils";
import type AgentClientPlugin from "../plugin";
import type { AgentClientPluginSettings } from "../plugin";
import type { UseAgentReturn } from "./useAgent";
import type { UseSessionHistoryReturn } from "./useSessionHistory";

/** Settings slice consumed by the history modal (filter checkbox states). */
function selectHistoryFilters(s: AgentClientPluginSettings) {
	return s.sessionHistoryFilters;
}

type HistoryFilters = ReturnType<typeof selectHistoryFilters>;

/** Field-wise equality so the selector keeps a stable reference. */
function historyFiltersEqual(a: HistoryFilters, b: HistoryFilters): boolean {
	return (
		a.currentVaultOnly === b.currentVaultOnly &&
		a.hideNonLocal === b.hideNonLocal
	);
}

/**
 * Hook for managing the session history modal lifecycle.
 *
 * Encapsulates modal creation, props synchronization, and
 * session operation callbacks (restore, fork, delete).
 *
 * @param plugin - Plugin instance for app access
 * @param agent - Agent hook for clearMessages
 * @param sessionHistory - Session history hook for operations
 * @param vaultPath - Current working directory
 * @param isSessionReady - Whether the session is ready
 * @param debugMode - Whether debug mode is enabled
 */
export function useHistoryModal(
	plugin: AgentClientPlugin,
	agent: UseAgentReturn,
	sessionHistory: UseSessionHistoryReturn,
	vaultPath: string,
	isSessionReady: boolean,
	debugMode: boolean,
	onAgentCwdChange?: (cwd: string) => void,
): {
	handleOpenHistory: () => void;
} {
	const logger = getLogger();
	const historyModalRef = useRef<SessionHistoryModal | null>(null);
	const messagesRef = useRef(agent.messages);
	messagesRef.current = agent.messages;
	const filters = useSettingsSelector(
		plugin,
		selectHistoryFilters,
		historyFiltersEqual,
	);

	const handleFiltersChange = useCallback(
		(next: HistoryFilters) => {
			void plugin.settingsService.updateSettings({
				sessionHistoryFilters: next,
			});
		},
		[plugin],
	);

	const handleRestoreSession = useCallback(
		async (sessionId: string, cwd: string) => {
			if (sessionHistory.hasPendingSessionSwitch()) {
				return;
			}
			const onSuccess = () => {
				onAgentCwdChange?.(
					Platform.isWin ? convertWslPathToWindows(cwd) : cwd,
				);
				new Notice("[Agent Client] Session restored");
			};
			try {
				logger.log(`[ChatPanel] Restoring session: ${sessionId}`);
				// Snapshot before clearing so a failed restore rolling back to
				// the active session restores its transcript instead of leaving
				// it empty (which would overwrite saved history on the next turn).
				const previousMessages = messagesRef.current;
				agent.clearMessages();
				await sessionHistory.restoreSession(
					sessionId,
					cwd,
					onSuccess,
					previousMessages,
				);
			} catch (error) {
				new Notice("[Agent Client] Failed to restore session");
				logger.error("Session restore error:", error);
			}
		},
		[
			logger,
			agent.clearMessages,
			sessionHistory.hasPendingSessionSwitch,
			sessionHistory.restoreSession,
			onAgentCwdChange,
		],
	);

	const handleForkSession = useCallback(
		async (sessionId: string, cwd: string) => {
			if (sessionHistory.hasPendingSessionSwitch()) {
				return;
			}
			const onSuccess = () => {
				onAgentCwdChange?.(
					Platform.isWin ? convertWslPathToWindows(cwd) : cwd,
				);
				new Notice("[Agent Client] Session forked");
			};
			try {
				logger.log(`[ChatPanel] Forking session: ${sessionId}`);
				// Do not clear messages before forkSession: fork does not replay
				// updates, and clearing upfront would wipe the active session's
				// transcript if fork fails or requires authentication.
				await sessionHistory.forkSession(sessionId, cwd, onSuccess);
			} catch (error) {
				new Notice("[Agent Client] Failed to fork session");
				logger.error("Session fork error:", error);
			}
		},
		[
			logger,
			sessionHistory.hasPendingSessionSwitch,
			sessionHistory.forkSession,
			onAgentCwdChange,
		],
	);

	const handleDeleteSession = useCallback(
		async (sessionId: string) => {
			try {
				logger.log(`[ChatPanel] Deleting session: ${sessionId}`);
				await sessionHistory.deleteSession(sessionId);
				new Notice("[Agent Client] Session deleted");
			} catch (error) {
				// With session/delete, this can be the agent refusing
				new Notice(
					`[Agent Client] Failed to delete session: ${extractErrorMessage(error)}`,
				);
				logger.error("Session delete error:", error);
			}
		},
		[sessionHistory.deleteSession, logger],
	);

	const handleEditTitle = useCallback(
		async (sessionId: string, newTitle: string, sessionCwd: string) => {
			try {
				await sessionHistory.updateSessionTitle(
					sessionId,
					newTitle,
					sessionCwd,
				);
				new Notice("[Agent Client] Title updated");
			} catch (error) {
				new Notice("[Agent Client] Failed to update title");
				logger.error("Title update error:", error);
			}
		},
		[sessionHistory.updateSessionTitle, logger],
	);

	// Read live from the registry: chats open and close while the modal is up
	const isSessionOpen = useCallback(
		(sessionId: string) =>
			plugin.viewRegistry
				.getAll()
				.some((view) => view.getSessionId() === sessionId),
		[plugin],
	);

	const handleLoadMore = useCallback(() => {
		void sessionHistory.loadMoreSessions();
	}, [sessionHistory.loadMoreSessions]);

	const handleFetchSessions = useCallback(
		(cwd?: string) => {
			void sessionHistory.fetchSessions(cwd);
		},
		[sessionHistory.fetchSessions],
	);

	const handleOpenHistory = useCallback(() => {
		// Create modal if it doesn't exist
		if (!historyModalRef.current) {
			historyModalRef.current = new SessionHistoryModal(plugin.app, {
				sessions: sessionHistory.sessions,
				loading: sessionHistory.isListingSessions,
				error: sessionHistory.error,
				loadMoreError: sessionHistory.loadMoreError,
				hasMore: sessionHistory.hasMore,
				currentCwd: vaultPath,
				canList: sessionHistory.canList,
				canRestore: sessionHistory.canRestore,
				canFork: sessionHistory.canFork,
				canDelete: sessionHistory.canDelete,
				isUsingLocalSessions: sessionHistory.isUsingLocalSessions,
				localSessionIds: sessionHistory.localSessionIds,
				isAgentReady: isSessionReady,
				debugMode: debugMode,
				filters,
				onFiltersChange: handleFiltersChange,
				onRestoreSession: handleRestoreSession,
				onForkSession: handleForkSession,
				onDeleteSession: handleDeleteSession,
				isSessionOpen,
				onEditTitle: handleEditTitle,
				onLoadMore: handleLoadMore,
				onFetchSessions: handleFetchSessions,
			});
		}
		historyModalRef.current.open();
		void sessionHistory.fetchSessions(
			sessionHistory.canList &&
				(sessionHistory.canRestore || sessionHistory.canFork) &&
				!filters.currentVaultOnly
				? undefined
				: vaultPath,
		);
	}, [
		plugin.app,
		sessionHistory.sessions,
		sessionHistory.isListingSessions,
		sessionHistory.error,
		sessionHistory.loadMoreError,
		sessionHistory.hasMore,
		sessionHistory.canList,
		sessionHistory.canRestore,
		sessionHistory.canFork,
		sessionHistory.canDelete,
		sessionHistory.isUsingLocalSessions,
		sessionHistory.localSessionIds,
		sessionHistory.fetchSessions,
		vaultPath,
		isSessionReady,
		debugMode,
		filters,
		handleFiltersChange,
		handleRestoreSession,
		handleForkSession,
		handleDeleteSession,
		isSessionOpen,
		handleEditTitle,
		handleLoadMore,
		handleFetchSessions,
	]);

	// Update modal props when session history state changes
	useEffect(() => {
		if (historyModalRef.current) {
			historyModalRef.current.updateProps({
				sessions: sessionHistory.sessions,
				loading: sessionHistory.isListingSessions,
				error: sessionHistory.error,
				loadMoreError: sessionHistory.loadMoreError,
				hasMore: sessionHistory.hasMore,
				currentCwd: vaultPath,
				canList: sessionHistory.canList,
				canRestore: sessionHistory.canRestore,
				canFork: sessionHistory.canFork,
				canDelete: sessionHistory.canDelete,
				isUsingLocalSessions: sessionHistory.isUsingLocalSessions,
				localSessionIds: sessionHistory.localSessionIds,
				isAgentReady: isSessionReady,
				debugMode: debugMode,
				filters,
				onFiltersChange: handleFiltersChange,
				onRestoreSession: handleRestoreSession,
				onForkSession: handleForkSession,
				onDeleteSession: handleDeleteSession,
				isSessionOpen,
				onEditTitle: handleEditTitle,
				onLoadMore: handleLoadMore,
				onFetchSessions: handleFetchSessions,
			});
		}
	}, [
		sessionHistory.sessions,
		sessionHistory.isListingSessions,
		sessionHistory.error,
		sessionHistory.loadMoreError,
		sessionHistory.hasMore,
		sessionHistory.canList,
		sessionHistory.canRestore,
		sessionHistory.canFork,
		sessionHistory.canDelete,
		sessionHistory.isUsingLocalSessions,
		vaultPath,
		isSessionReady,
		debugMode,
		filters,
		handleFiltersChange,
		handleRestoreSession,
		handleForkSession,
		handleDeleteSession,
		isSessionOpen,
		handleEditTitle,
		handleLoadMore,
		handleFetchSessions,
	]);

	return { handleOpenHistory };
}
