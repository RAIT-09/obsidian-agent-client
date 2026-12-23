/**
 * Sub-hook for managing chat messages, streaming, and permissions.
 *
 * Handles message state, per-frame batching of streaming updates (see
 * UpdateBatcher), send/receive operations, and permission approve/reject.
 */

import * as React from "react";
const { useState, useCallback, useMemo, useRef, useEffect } = React;

import type {
	ChatMessage,
	MessageContent,
	ActivePermission,
	ImagePromptContent,
	ResourceLinkPromptContent,
} from "../types/chat";
import type { ChatSession, SessionUpdate } from "../types/session";
import type { AcpClient } from "../acp/acp-client";
import type { IVaultAccess, NoteMetadata } from "../services/vault-service";
import type { IWikilinkResolver } from "../utils/wikilink-resolver";
import type { ISettingsAccess } from "../services/settings-service";
import { AcpErrorCode, type ErrorInfo } from "../types/errors";
import type { IMentionService } from "../utils/mention-parser";
import { preparePrompt, sendPreparedPrompt } from "../services/message-sender";
import {
	extractErrorCode,
	extractErrorMessage,
	toAcpError,
} from "../utils/error-utils";
import { promptInjectionForPrompts } from "../utils/prompt-injection";
import type { RequireAuthOptions } from "./useAgentSession";
import { Platform } from "obsidian";
import { UpdateBatcher } from "../services/update-batcher";
import {
	rebuildToolCallIndex,
	applySingleUpdate,
	findActivePermission,
	selectOption,
} from "../services/message-state";

// ============================================================================
// Types
// ============================================================================

/**
 * Options for sending a message.
 */
export interface SendMessageOptions {
	/** Currently active note for auto-mention */
	activeNote: NoteMetadata | null;
	/** Vault base path for mention resolution */
	vaultBasePath: string;
	/** Whether auto-mention is temporarily disabled */
	isAutoMentionDisabled?: boolean;
	/** Attached images (Base64 embedded) */
	images?: ImagePromptContent[];
	/** Attached file references (resource links) */
	resourceLinks?: ResourceLinkPromptContent[];
	/**
	 * Whether the prompt-injection instructions have yet to go with a prompt
	 * of this session (see promptInjectionPending in message-sender)
	 */
	promptInjectionPending?: boolean;
}

export interface UseAgentMessagesReturn {
	// Message state
	messages: ChatMessage[];
	isSending: boolean;
	lastUserMessage: string | null;

	// Message operations
	sendMessage: (
		content: string,
		options: SendMessageOptions,
	) => Promise<void>;
	clearMessages: () => void;
	setInitialMessages: (
		history: Array<{
			role: string;
			content: Array<{ type: string; text: string }>;
			timestamp?: string;
		}>,
	) => void;
	setMessagesFromLocal: (localMessages: ChatMessage[]) => void;
	clearError: () => void;
	setIgnoreUpdates: (ignore: boolean) => void;
	/** Discard any pending batched updates and reset streaming state (call after stop/cancel). */
	clearPendingUpdates: () => void;

	// Permission
	activePermission: ActivePermission | null;
	hasActivePermission: boolean;
	approvePermission: (requestId: string, optionId: string) => Promise<void>;
	approveActivePermission: () => Promise<boolean>;
	rejectActivePermission: () => Promise<boolean>;

	/** Enqueue a message-level update (used by useAgent for unified handler) */
	enqueueUpdate: (update: SessionUpdate) => void;
}

// ============================================================================
// Hook Implementation
// ============================================================================

export function useAgentMessages(
	agentClient: AcpClient,
	settingsAccess: ISettingsAccess,
	vaultAccess: IVaultAccess & IMentionService & IWikilinkResolver,
	session: ChatSession,
	setErrorInfo: (error: ErrorInfo | null) => void,
	onAuthRequired?: (
		error: unknown,
		retry: () => Promise<void>,
		options?: RequireAuthOptions,
	) => void,
	onAuthenticatingChange?: (
		isAuthenticating: boolean,
		owner?: symbol,
		expectedSessionId?: string,
	) => void,
	onClearPendingAuth?: () => void,
): UseAgentMessagesReturn {
	// ============================================================
	// Message State
	// ============================================================

	const [messages, setMessages] = useState<ChatMessage[]>([]);
	const [isSending, setIsSending] = useState(false);
	const [lastUserMessage, setLastUserMessage] = useState<string | null>(null);

	// Tool call index: toolCallId → message index for O(1) lookup
	const toolCallIndexRef = useRef<Map<string, number>>(new Map());

	// Ignore updates flag (used during session/load to skip history replay)
	const ignoreUpdatesRef = useRef(false);

	// Generation counter to prevent stale async callbacks from overwriting
	// state after cancel/stop followed by a new send. Each sendMessage()
	// increments this; completion handlers only update state if the
	// generation hasn't changed (fixes Issue #200).
	const generationRef = useRef(0);

	// Track the current send promise so a new sendMessage() can wait for
	// the previous one to settle before starting (avoids interleaved sends).
	const sendPromiseRef = useRef<Promise<void> | null>(null);

	// Ownership token for the send that currently holds automatic-auth progress.
	const activeAutoAuthOwnerRef = useRef<symbol | null>(null);

	const releaseActiveAutoAuth = useCallback(() => {
		const activeOwner = activeAutoAuthOwnerRef.current;
		if (activeOwner) {
			activeAutoAuthOwnerRef.current = null;
			onAuthenticatingChange?.(false, activeOwner);
		}
	}, [onAuthenticatingChange]);

	// ============================================================
	// Streaming Update Batching
	// ============================================================

	const [batcher] = useState(
		() =>
			new UpdateBatcher<SessionUpdate>((updates) => {
				setMessages((prev) => {
					let result = prev;
					for (const update of updates) {
						result = applySingleUpdate(
							result,
							update,
							toolCallIndexRef.current,
						);
					}
					return result;
				});
			}),
	);

	const enqueueUpdate = useCallback(
		(update: SessionUpdate) => {
			if (ignoreUpdatesRef.current) return;
			// Some agents echo the prompt back as a user_message_chunk while
			// the prompt RPC is still open; the transcript already holds it.
			if (
				update.type === "user_message_chunk" &&
				sendPromiseRef.current !== null
			) {
				return;
			}
			batcher.enqueue(update);
		},
		[batcher],
	);

	// Clean up on unmount
	useEffect(() => {
		return () => {
			releaseActiveAutoAuth();
			batcher.discard();
			toolCallIndexRef.current.clear();
		};
	}, [batcher, releaseActiveAutoAuth]);

	// ============================================================
	// Message Operations
	// ============================================================

	const addMessage = useCallback((message: ChatMessage): void => {
		setMessages((prev) => [...prev, message]);
	}, []);

	const setIgnoreUpdates = useCallback((ignore: boolean): void => {
		ignoreUpdatesRef.current = ignore;
	}, []);

	/**
	 * Cancel-time cleanup. Discards in-flight streaming updates so they don't
	 * bleed into the next reply (#200), but still applies any queued permission
	 * lifecycle updates (cancel/response) so the permission banner clears
	 * instead of staying stuck (#326).
	 */
	const clearPendingUpdates = useCallback((): void => {
		const queued = batcher.discard();

		// Streaming deltas are dropped; only terminal permission updates
		// (cancelled or answered) are applied so `findActivePermission` stops
		// returning the request. Active/pending permission updates are not
		// replayed, so a cancel can never re-surface an active banner.
		const permissionUpdates = queued.filter(
			(u) =>
				(u.type === "tool_call" || u.type === "tool_call_update") &&
				(u.permissionRequest?.isCancelled === true ||
					u.permissionRequest?.selectedOptionId !== undefined),
		);
		if (permissionUpdates.length > 0) {
			setMessages((prev) => {
				let result = prev;
				for (const update of permissionUpdates) {
					result = applySingleUpdate(
						result,
						update,
						toolCallIndexRef.current,
					);
				}
				return result;
			});
		}

		releaseActiveAutoAuth();
		setIsSending(false);
	}, [batcher, releaseActiveAutoAuth]);

	const clearMessages = useCallback((): void => {
		++generationRef.current;
		releaseActiveAutoAuth();
		setMessages([]);
		toolCallIndexRef.current.clear();
		setLastUserMessage(null);
		setIsSending(false);
		setErrorInfo(null);
	}, [setErrorInfo, releaseActiveAutoAuth]);

	const setInitialMessages = useCallback(
		(
			history: Array<{
				role: string;
				content: Array<{ type: string; text: string }>;
				timestamp?: string;
			}>,
		): void => {
			const chatMessages: ChatMessage[] = history.map((msg) => ({
				id: crypto.randomUUID(),
				role: msg.role as "user" | "assistant",
				content: msg.content.map((c) => ({
					type: c.type as "text",
					text: c.text,
				})),
				timestamp: msg.timestamp ? new Date(msg.timestamp) : new Date(),
			}));

			setMessages(chatMessages);
			rebuildToolCallIndex(chatMessages, toolCallIndexRef.current);
			setIsSending(false);
			setErrorInfo(null);
		},
		[setErrorInfo],
	);

	const setMessagesFromLocal = useCallback(
		(localMessages: ChatMessage[]): void => {
			batcher.discard();
			setMessages(localMessages);
			rebuildToolCallIndex(localMessages, toolCallIndexRef.current);
			setIsSending(false);
			setErrorInfo(null);
		},
		[batcher, setErrorInfo],
	);

	const clearError = useCallback((): void => {
		setErrorInfo(null);
	}, [setErrorInfo]);

	const shouldConvertToWsl = useMemo(() => {
		const settings = settingsAccess.getSnapshot();
		return Platform.isWin && settings.windowsWslMode;
	}, [settingsAccess]);

	const sendMessage = useCallback(
		async (content: string, options: SendMessageOptions): Promise<void> => {
			if (!session.sessionId) {
				setErrorInfo({
					title: "Cannot Send Message",
					message: "No active session. Please wait for connection.",
				});
				return;
			}

			// Wait for any in-flight send to settle (e.g. after cancel/stop)
			// before starting a new one to avoid interleaved state updates.
			if (sendPromiseRef.current) {
				try {
					await sendPromiseRef.current;
				} catch {
					/* ignore */
				}
			}

			const currentSessionId = session.sessionId;
			const generation = ++generationRef.current;
			releaseActiveAutoAuth();
			onClearPendingAuth?.();
			const settings = settingsAccess.getSnapshot();

			const prepared = await preparePrompt(
				{
					message: content,
					images: options.images,
					resourceLinks: options.resourceLinks,
					activeNote: options.activeNote,
					vaultBasePath: options.vaultBasePath,
					isAutoMentionDisabled: options.isAutoMentionDisabled,
					convertToWsl: shouldConvertToWsl,
					supportsEmbeddedContext:
						session.promptCapabilities?.embeddedContext ?? false,
					maxNoteLength: settings.displaySettings.maxNoteLength,
					maxSelectionLength:
						settings.displaySettings.maxSelectionLength,
					promptInjectionPending: options.promptInjectionPending,
					promptInjection: promptInjectionForPrompts(
						settings.promptInjection,
						agentClient.getSessionPromptInjection(currentSessionId),
					),
					expandWikilinkContext: settings.expandWikilinkContext,
					wikilinkResolver: vaultAccess,
				},
				vaultAccess,
				vaultAccess, // IMentionService (same object)
			);

			// Abort if clearMessages() or a newer sendMessage() ran while
			// preparePrompt() was reading notes; otherwise this stale send
			// would append its message and leave isSending stuck at true.
			if (generationRef.current !== generation) return;

			const userMessageContent: MessageContent[] = [];

			if (prepared.autoMentionContext) {
				userMessageContent.push({
					type: "text_with_context",
					text: content,
					autoMentionContext: prepared.autoMentionContext,
				});
			} else {
				userMessageContent.push({
					type: "text",
					text: content,
				});
			}

			if (options.images && options.images.length > 0) {
				for (const img of options.images) {
					userMessageContent.push({
						type: "image",
						data: img.data,
						mimeType: img.mimeType,
					});
				}
			}

			if (options.resourceLinks && options.resourceLinks.length > 0) {
				for (const link of options.resourceLinks) {
					userMessageContent.push({
						type: "resource_link",
						uri: link.uri,
						name: link.name,
						mimeType: link.mimeType,
						size: link.size,
					});
				}
			}

			const userMessage: ChatMessage = {
				id: crypto.randomUUID(),
				role: "user",
				content: userMessageContent,
				timestamp: new Date(),
			};
			addMessage(userMessage);

			setIsSending(true);
			setLastUserMessage(content);

			const retryPrompt = async (): Promise<void> => {
				if (generationRef.current !== generation) return;
				setIsSending(true);
				const retryPromise = (async () => {
					try {
						await agentClient.sendPrompt(
							currentSessionId,
							prepared.agentContent,
						);
						if (generationRef.current !== generation) return;
						batcher.flush();
						setIsSending(false);
						setLastUserMessage(null);
					} catch (retryError) {
						if (generationRef.current !== generation) return;
						batcher.flush();
						setIsSending(false);
						const retryAcpError = toAcpError(
							retryError,
							currentSessionId,
						);
						if (
							extractErrorCode(retryError) ===
								AcpErrorCode.AUTHENTICATION_REQUIRED &&
							session.authMethods.length > 0 &&
							onAuthRequired
						) {
							onAuthRequired(retryAcpError, retryPrompt, {
								preserveSession: true,
							});
						} else {
							setErrorInfo({
								title: retryAcpError.title,
								message: retryAcpError.message,
								suggestion: retryAcpError.suggestion,
							});
						}
					}
				})();
				sendPromiseRef.current = retryPromise;
				try {
					await retryPromise;
				} catch {
					// Error already handled inside retryPromise
				} finally {
					sendPromiseRef.current = null;
				}
			};

			const authOwner = Symbol("prompt-auth");
			let ownsAuthIndicator = false;
			const handleAuthenticatingChange = (isAuthenticating: boolean) => {
				if (isAuthenticating) {
					if (generationRef.current !== generation) return;
					ownsAuthIndicator = true;
					activeAutoAuthOwnerRef.current = authOwner;
					onAuthenticatingChange?.(true, authOwner, currentSessionId);
				} else if (ownsAuthIndicator) {
					ownsAuthIndicator = false;
					if (activeAutoAuthOwnerRef.current === authOwner) {
						activeAutoAuthOwnerRef.current = null;
					}
					onAuthenticatingChange?.(false, authOwner);
				}
			};

			const sendPromise = (async () => {
				try {
					const result = await sendPreparedPrompt(
						{
							sessionId: currentSessionId,
							agentContent: prepared.agentContent,
							displayContent: prepared.displayContent,
							authMethods: session.authMethods,
							onAuthenticatingChange: handleAuthenticatingChange,
						},
						agentClient,
					);

					// Discard results if a newer send has started
					if (generationRef.current !== generation) return;

					// The turn is over: apply what it streamed before the
					// turn-end save reads the messages, frame or not
					batcher.flush();

					if (result.success) {
						setIsSending(false);
						setLastUserMessage(null);
					} else if (
						result.requiresAuth &&
						session.authMethods.length > 0 &&
						onAuthRequired
					) {
						setIsSending(false);
						onAuthRequired(
							result.error ??
								new Error("Authentication required"),
							retryPrompt,
							{
								preserveSession: true,
								authFailed: result.authFailed,
							},
						);
					} else {
						setIsSending(false);
						setErrorInfo(
							result.error
								? {
										title: result.error.title,
										message: result.error.message,
										suggestion: result.error.suggestion,
										requiresAuth: result.requiresAuth,
									}
								: {
										title: "Send Message Failed",
										message: "Failed to send message",
									},
						);
					}
				} catch (error) {
					if (generationRef.current !== generation) return;
					batcher.flush();
					setIsSending(false);
					setErrorInfo({
						title: "Send Message Failed",
						message: `Failed to send message: ${extractErrorMessage(error)}`,
					});
				}
			})();

			sendPromiseRef.current = sendPromise;
			try {
				await sendPromise;
			} catch {
				// Error already handled inside sendPromise
			} finally {
				sendPromiseRef.current = null;
			}
		},
		[
			agentClient,
			vaultAccess,
			settingsAccess,
			session.sessionId,
			session.authMethods,
			session.promptCapabilities,
			shouldConvertToWsl,
			addMessage,
			setErrorInfo,
			onAuthRequired,
			onAuthenticatingChange,
			releaseActiveAutoAuth,
			onClearPendingAuth,
			batcher,
		],
	);

	// ============================================================
	// Permission State & Operations
	// ============================================================

	const activePermission = useMemo(
		() => findActivePermission(messages),
		[messages],
	);

	const hasActivePermission = activePermission !== null;

	const approvePermission = useCallback(
		async (requestId: string, optionId: string): Promise<void> => {
			try {
				await agentClient.respondToPermission(requestId, optionId);
			} catch (error) {
				setErrorInfo({
					title: "Permission Error",
					message: `Failed to respond to permission request: ${extractErrorMessage(error)}`,
				});
			}
		},
		[agentClient, setErrorInfo],
	);

	const approveActivePermission = useCallback(async (): Promise<boolean> => {
		if (!activePermission || activePermission.options.length === 0)
			return false;
		const option = selectOption(activePermission.options, [
			"allow_once",
			"allow_always",
		]);
		if (!option) return false;
		await approvePermission(activePermission.requestId, option.optionId);
		return true;
	}, [activePermission, approvePermission]);

	const rejectActivePermission = useCallback(async (): Promise<boolean> => {
		if (!activePermission || activePermission.options.length === 0)
			return false;
		const option = selectOption(
			activePermission.options,
			["reject_once", "reject_always"],
			(opt) =>
				opt.name.toLowerCase().includes("reject") ||
				opt.name.toLowerCase().includes("deny"),
		);
		if (!option) return false;
		await approvePermission(activePermission.requestId, option.optionId);
		return true;
	}, [activePermission, approvePermission]);

	// ============================================================
	// Return
	// ============================================================

	return {
		messages,
		isSending,
		lastUserMessage,
		sendMessage,
		clearMessages,
		setInitialMessages,
		setMessagesFromLocal,
		clearError,
		setIgnoreUpdates,
		clearPendingUpdates,
		activePermission,
		hasActivePermission,
		approvePermission,
		approveActivePermission,
		rejectActivePermission,
		enqueueUpdate,
	};
}
