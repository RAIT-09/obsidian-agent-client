/**
 * Message Service
 *
 * Pure functions for prompt preparation and sending.
 * Extracted from SendMessageUseCase for better separation of concerns.
 *
 * Responsibilities:
 * - Process mentions (@[[note]] syntax)
 * - Add auto-mention for active note
 * - Convert mentions to file paths
 * - Send prompt to agent via AcpClient
 * - Handle authentication errors with retry logic
 */

import type { AcpClient } from "../acp/acp-client";
import { getLogger } from "../utils/logger";
import type {
	IVaultAccess,
	NoteMetadata,
	EditorPosition,
} from "../services/vault-service";
import { AcpErrorCode, type AcpError } from "../types/errors";
import {
	extractErrorCode,
	toAcpError,
	isEmptyResponseError,
} from "../utils/error-utils";
import type { AuthenticationMethod } from "../types/session";
import type {
	ChatMessage,
	PromptContent,
	ImagePromptContent,
	ResourcePromptContent,
	ResourceLinkPromptContent,
} from "../types/chat";
import {
	extractMentionedNotes,
	type IMentionService,
} from "../utils/mention-parser";
import { buildFileUri, resolveAbsolutePath } from "../utils/paths";
import {
	type IWikilinkResolver,
	type LineRange,
} from "../utils/wikilink-resolver";
import { formatLinkedNotesBlock } from "../utils/wikilink-formatter";

// ============================================================================
// Types
// ============================================================================

/**
 * Input for preparing a prompt
 */
export interface PreparePromptInput {
	/** User's message text (may contain @mentions) */
	message: string;

	/** Attached images */
	images?: ImagePromptContent[];

	/** Attached file references (resource links) */
	resourceLinks?: ResourceLinkPromptContent[];

	/** Currently active note (for auto-mention feature) */
	activeNote?: NoteMetadata | null;

	/** Vault base path for converting mentions to absolute paths */
	vaultBasePath: string;

	/** Whether auto-mention is temporarily disabled */
	isAutoMentionDisabled?: boolean;

	/** Whether to convert paths to WSL format (Windows + WSL mode) */
	convertToWsl?: boolean;

	/** Whether agent supports embeddedContext capability */
	supportsEmbeddedContext?: boolean;

	/** Maximum characters per mentioned note (default: 10000) */
	maxNoteLength?: number;

	/** Maximum characters for selection (default: 10000) */
	maxSelectionLength?: number;

	/**
	 * Whether the prompt-injection instructions have yet to go with a prompt
	 * of this session (see promptInjectionPending)
	 */
	promptInjectionPending?: boolean;

	/**
	 * The prompt-injection instructions this session's prompts have to carry
	 * (see promptInjectionForPrompts)
	 */
	promptInjection?: string[];

	/** Whether to enrich note content with wikilink metadata (default: false) */
	expandWikilinkContext?: boolean;

	/** Resolver for `[[wikilinks]]` inside note content; required when expandWikilinkContext=true */
	wikilinkResolver?: IWikilinkResolver | null;
}

/**
 * Result of preparing a prompt
 */
export interface PreparePromptResult {
	/** Content for UI display (original text + images) */
	displayContent: PromptContent[];

	/** Content to send to agent (processed text + images) */
	agentContent: PromptContent[];

	/** Auto-mention context metadata (if auto-mention is active) */
	autoMentionContext?: {
		noteName: string;
		notePath: string;
		selection?: {
			fromLine: number;
			toLine: number;
		};
	};
}

/**
 * Input for sending a prepared prompt
 */
export interface SendPreparedPromptInput {
	/** Current session ID */
	sessionId: string;

	/** The prepared agent content (from preparePrompt) */
	agentContent: PromptContent[];

	/** The display content (for error reporting) */
	displayContent: PromptContent[];

	/** Available authentication methods */
	authMethods: AuthenticationMethod[];

	/**
	 * Optional callback invoked around automatic single-method authentication
	 * so callers can reflect the "authenticating" session state.
	 */
	onAuthenticatingChange?: (isAuthenticating: boolean) => void;
}

/**
 * Result of sending a prompt
 */
export interface SendPromptResult {
	/** Whether the prompt was sent successfully */
	success: boolean;

	/** The display content */
	displayContent: PromptContent[];

	/** The agent content sent */
	agentContent: PromptContent[];

	/** Error information if sending failed */
	error?: AcpError;

	/** Whether authentication is required */
	requiresAuth?: boolean;

	/** Whether an automatic `authenticate()` attempt failed */
	authFailed?: boolean;

	/** Whether the prompt was successfully sent after retry */
	retriedSuccessfully?: boolean;
}

// ============================================================================
// Constants
// ============================================================================

const DEFAULT_MAX_NOTE_LENGTH = 10000; // Default maximum characters per note
const DEFAULT_MAX_SELECTION_LENGTH = 10000; // Default maximum characters for selection

// ============================================================================
// Shared Helper Functions
// ============================================================================

/**
 * Processed note data ready for formatting.
 */
interface ProcessedNote {
	content: string;
	absolutePath: string;
	uri: string;
	lastModified: string;
	wasTruncated: boolean;
	originalLength: number;
}

/**
 * Read a note, truncate if needed, and resolve its absolute path.
 */
async function processNote(
	file: { path: string; stat: { mtime: number } },
	vaultBasePath: string,
	vaultAccess: IVaultAccess,
	convertToWsl: boolean,
	maxNoteLength: number,
): Promise<ProcessedNote | null> {
	try {
		const content = await vaultAccess.readNote(file.path);

		const absolutePath = resolveAbsolutePath(
			file.path,
			vaultBasePath,
			convertToWsl,
		);

		const wasTruncated = content.length > maxNoteLength;
		const processedContent = wasTruncated
			? content.substring(0, maxNoteLength)
			: content;

		return {
			content: processedContent,
			absolutePath,
			uri: buildFileUri(absolutePath),
			lastModified: new Date(file.stat.mtime).toISOString(),
			wasTruncated,
			originalLength: content.length,
		};
	} catch (error) {
		getLogger().error(`Failed to read note ${file.path}:`, error);
		return null;
	}
}

/**
 * Read selected text from a note and truncate if needed.
 */
async function readSelection(
	notePath: string,
	selection: { from: EditorPosition; to: EditorPosition },
	vaultAccess: IVaultAccess,
	maxSelectionLength: number,
): Promise<{
	text: string;
	wasTruncated: boolean;
	originalLength: number;
} | null> {
	try {
		const content = await vaultAccess.readNote(notePath);
		const lines = content.split("\n");
		const selectedLines = lines.slice(
			selection.from.line,
			selection.to.line + 1,
		);
		const fullText = selectedLines.join("\n");
		const wasTruncated = fullText.length > maxSelectionLength;

		return {
			text: wasTruncated
				? fullText.substring(0, maxSelectionLength)
				: fullText,
			wasTruncated,
			originalLength: fullText.length,
		};
	} catch (error) {
		getLogger().error(`Failed to read selection from ${notePath}:`, error);
		return null;
	}
}

/**
 * Build auto-mention prefix string for session/load recovery.
 * Format: "@[[note name]]:from-to\n" or "@[[note name]]\n"
 *
 * Returns empty string when the user message starts with "/" to avoid
 * corrupting ACP slash-command recognition at the text-block level.
 * Agents detect slash commands by matching "/" at character 0 of a
 * text ContentBlock's text field; the prefix would push "/" off char 0.
 * The resource-block channel (autoMentionBlocks) still carries the
 * note context for slash-command turns — see the ACP spec at
 * https://agentclientprotocol.com/protocol/slash-commands which allows
 * resource blocks alongside slash-command text blocks.
 */
function buildAutoMentionPrefix(
	activeNote: NoteMetadata | null | undefined,
	isDisabled: boolean | undefined,
	message: string,
): string {
	if (!activeNote || isDisabled) return "";
	if (message.startsWith("/")) return "";
	if (activeNote.selection) {
		return `@[[${activeNote.name}]]:${activeNote.selection.from.line + 1}-${activeNote.selection.to.line + 1}\n`;
	}
	return `@[[${activeNote.name}]]\n`;
}

/**
 * Whether the prompt-injection instructions have yet to go with a prompt: no
 * earlier prompt of the session carried them. Slash commands do not carry them
 * (see buildSystemInstructions), so a chat that starts with one sends them with
 * its first other prompt.
 */
export function promptInjectionPending(messages: ChatMessage[]): boolean {
	return !messages.some((message) => {
		if (message.role !== "user") return false;
		const text = message.content.find(
			(c) => c.type === "text" || c.type === "text_with_context",
		);
		return !(text && "text" in text && text.text.startsWith("/"));
	});
}

/**
 * The prompt-injection instructions the session's system prompt lacks, as one
 * tagged block; null when this prompt does not carry them. A slash command
 * never does: agents look for the command at the start of the prompt (Codex
 * only in its first content block), so nothing can go before it, and text
 * after it would be taken as the command's arguments.
 */
function buildSystemInstructions(input: PreparePromptInput): string | null {
	const instructions = input.promptInjection ?? [];
	if (!input.promptInjectionPending || instructions.length === 0) {
		return null;
	}
	if (input.message.startsWith("/")) return null;
	return `<obsidian_system_instruction>\n${instructions.join("\n")}\n</obsidian_system_instruction>`;
}

function buildAgentMessageText(
	message: string,
	autoMentionPrefix: string,
	contextBlocks?: string[],
): string {
	const userMessage = autoMentionPrefix + message;

	// Skip context blocks on slash-command turns to avoid colliding with
	// the ACP command-detection rule (agents detect '/' at the start of
	// a text ContentBlock). This is the fallback path for agents that
	// don't support embeddedContext resource blocks; agents with
	// embeddedContext receive note context through the separate resource
	// ContentBlock path in preparePrompt, which stays spec-compliant
	// alongside slash commands.
	const isSlashCommand = message.startsWith("/");
	const includeContext =
		!isSlashCommand && contextBlocks && contextBlocks.length > 0;

	return [
		...(includeContext ? [contextBlocks.join("\n")] : []),
		...(userMessage ? [userMessage] : []),
	].join("\n\n");
}

/**
 * Build display content array (message + images + resource links).
 */
function buildDisplayContent(input: PreparePromptInput): PromptContent[] {
	return [
		...(input.message
			? [{ type: "text" as const, text: input.message }]
			: []),
		...(input.images || []),
		...(input.resourceLinks || []),
	];
}

/**
 * Build auto-mention context metadata for UI.
 *
 * Returns metadata describing the auto-mentioned note for display as a
 * UI badge. The caller is responsible for deciding whether the badge
 * should reflect what was actually sent: agents that support
 * embeddedContext receive the auto-mention as a Resource block even on
 * slash-command turns (badge applies), while the text-context fallback
 * path drops the note context on slash commands (badge should be
 * skipped at the call site).
 */
function buildAutoMentionContext(
	activeNote: NoteMetadata | null | undefined,
	isDisabled: boolean | undefined,
): PreparePromptResult["autoMentionContext"] {
	if (!activeNote || isDisabled) return undefined;
	return {
		noteName: activeNote.name,
		notePath: activeNote.path,
		selection: activeNote.selection
			? {
					fromLine: activeNote.selection.from.line + 1,
					toLine: activeNote.selection.to.line + 1,
				}
			: undefined,
	};
}

/**
 * Per-prompt scan context, or null when wikilink expansion is off. Holds the
 * resolver plus path-conversion settings; there is no index to build (link
 * data comes from Obsidian's metadata cache on demand).
 */
interface WikilinkScanContext {
	resolver: IWikilinkResolver;
	vaultBasePath: string;
	convertToWsl: boolean;
}

/**
 * Build the wikilink scan context, or null when expansion is disabled
 * or the resolver port wasn't provided.
 */
function buildWikilinkContext(
	input: PreparePromptInput,
): WikilinkScanContext | null {
	if (!input.expandWikilinkContext || !input.wikilinkResolver) return null;
	return {
		resolver: input.wikilinkResolver,
		vaultBasePath: input.vaultBasePath,
		convertToWsl: input.convertToWsl ?? false,
	};
}

/**
 * Build a standalone `<obsidian_note_links>` block for a note, or null when
 * expansion is off or the note has no resolvable wikilinks. Reads links from
 * the metadata cache (not the note text), optionally scoped to a selection's
 * line range. Emitted as a SIBLING of the note content — never merged in, so
 * the note block stays byte-identical to the note as read from disk.
 *
 * @param notePath  vault-relative note path (the resolver reads its cache)
 * @param lineRange 0-based inclusive selection range, or undefined for whole note
 * @param sourceRef identifier the sibling note block uses in this transport
 *                  (resource `uri` for embedded, absolute path for XML)
 */
function buildLinkedNotesBlock(
	notePath: string,
	lineRange: LineRange | undefined,
	sourceRef: string,
	ctx: WikilinkScanContext | null,
): string | null {
	if (!ctx) return null;
	const links = ctx.resolver.getNoteWikiLinks(notePath, lineRange);
	if (links.length === 0) return null;
	return formatLinkedNotesBlock(links, sourceRef, {
		vaultBasePath: ctx.vaultBasePath,
		convertToWsl: ctx.convertToWsl,
	});
}

// ============================================================================
// Prompt Preparation Functions
// ============================================================================

/**
 * Prepare a prompt for sending to the agent.
 *
 * Processes the message by:
 * - Building context blocks for mentioned notes
 * - Adding auto-mention context for active note
 * - Creating agent content with context + user message + images + resource links
 *
 * When agent supports embeddedContext capability, mentioned notes are sent
 * as Resource content blocks. Otherwise, they are embedded as XML text.
 */
export async function preparePrompt(
	input: PreparePromptInput,
	vaultAccess: IVaultAccess,
	mentionService: IMentionService,
): Promise<PreparePromptResult> {
	const mentionedNotes = extractMentionedNotes(input.message, mentionService);

	return input.supportsEmbeddedContext
		? preparePromptWithEmbeddedContext(input, vaultAccess, mentionedNotes)
		: preparePromptWithTextContext(input, vaultAccess, mentionedNotes);
}

/**
 * Prepare prompt using embedded Resource format (for embeddedContext-capable agents).
 */
async function preparePromptWithEmbeddedContext(
	input: PreparePromptInput,
	vaultAccess: IVaultAccess,
	mentionedNotes: Array<{
		noteTitle: string;
		file: { path: string; stat: { mtime: number } } | undefined;
	}>,
): Promise<PreparePromptResult> {
	const maxNoteLen = input.maxNoteLength ?? DEFAULT_MAX_NOTE_LENGTH;
	const wikilinkCtx = buildWikilinkContext(input);
	const resourceBlocks: ResourcePromptContent[] = [];
	// Wikilink metadata for the mentioned notes, emitted as sibling text
	// blocks (never merged into resource.text) so each resource stays
	// byte-identical to the note on disk.
	const mentionedLinkBlocks: PromptContent[] = [];

	// Build Resource blocks for each mentioned note
	for (const { file } of mentionedNotes) {
		if (!file) continue;

		const note = await processNote(
			file,
			input.vaultBasePath,
			vaultAccess,
			input.convertToWsl ?? false,
			maxNoteLen,
		);
		if (!note) continue;

		const text = note.wasTruncated
			? note.content +
				`\n\n[Note: Truncated from ${note.originalLength} to ${maxNoteLen} characters]`
			: note.content;

		resourceBlocks.push({
			type: "resource",
			resource: { uri: note.uri, mimeType: "text/markdown", text },
			annotations: {
				audience: ["assistant"],
				priority: 1.0,
				lastModified: note.lastModified,
			},
		});

		// ref = the resource uri so the agent can correlate the two blocks.
		const linksBlock = buildLinkedNotesBlock(
			file.path,
			undefined,
			note.uri,
			wikilinkCtx,
		);
		if (linksBlock) {
			mentionedLinkBlocks.push({ type: "text", text: linksBlock });
		}
	}

	// Build auto-mention Resource block. Sent on slash-command turns too
	// because Resource blocks are separate ContentBlocks — they don't
	// interfere with ACP's "/" at char 0 detection on the user-message
	// text block. Only buildAutoMentionPrefix needs the slash guard.
	// See https://agentclientprotocol.com/protocol/slash-commands which
	// allows resource blocks alongside slash-command text blocks.
	const autoMentionBlocks: PromptContent[] = [];
	if (input.activeNote && !input.isAutoMentionDisabled) {
		const autoMentionResource = await buildAutoMentionResource(
			input.activeNote,
			input.vaultBasePath,
			vaultAccess,
			input.convertToWsl ?? false,
			input.maxSelectionLength ?? DEFAULT_MAX_SELECTION_LENGTH,
			wikilinkCtx,
		);
		autoMentionBlocks.push(...autoMentionResource);
	}

	const autoMentionPrefix = buildAutoMentionPrefix(
		input.activeNote,
		input.isAutoMentionDisabled,
		input.message,
	);

	const systemInstructions = buildSystemInstructions(input);
	const systemBlocks: PromptContent[] = systemInstructions
		? [{ type: "text", text: systemInstructions }]
		: [];

	const messageText = autoMentionPrefix + input.message;

	const agentContent: PromptContent[] = [
		...systemBlocks,
		...resourceBlocks,
		...mentionedLinkBlocks,
		...autoMentionBlocks,
		...(messageText ? [{ type: "text" as const, text: messageText }] : []),
		...(input.images || []),
		...(input.resourceLinks || []),
	];

	return {
		displayContent: buildDisplayContent(input),
		agentContent,
		autoMentionContext: buildAutoMentionContext(
			input.activeNote,
			input.isAutoMentionDisabled,
		),
	};
}

/**
 * Prepare prompt using XML text format (fallback for agents without embeddedContext).
 */
async function preparePromptWithTextContext(
	input: PreparePromptInput,
	vaultAccess: IVaultAccess,
	mentionedNotes: Array<{
		noteTitle: string;
		file: { path: string; stat: { mtime: number } } | undefined;
	}>,
): Promise<PreparePromptResult> {
	const maxNoteLen = input.maxNoteLength ?? DEFAULT_MAX_NOTE_LENGTH;
	const wikilinkCtx = buildWikilinkContext(input);
	const contextBlocks: string[] = [];

	// Build XML context blocks for each mentioned note
	for (const { file } of mentionedNotes) {
		if (!file) continue;

		const note = await processNote(
			file,
			input.vaultBasePath,
			vaultAccess,
			input.convertToWsl ?? false,
			maxNoteLen,
		);
		if (!note) continue;

		const truncationNote = note.wasTruncated
			? `\n\n[Note: This note was truncated. Original length: ${note.originalLength} characters, showing first ${maxNoteLen} characters]`
			: "";

		contextBlocks.push(
			`<obsidian_mentioned_note ref="${note.absolutePath}">\n${note.content}${truncationNote}\n</obsidian_mentioned_note>`,
		);

		// Sibling of the note block (ref = the same absolute path). Pushed as a
		// separate contextBlock, so it is also dropped on slash-command turns
		// by buildAgentMessageText's includeContext gate.
		const linksBlock = buildLinkedNotesBlock(
			file.path,
			undefined,
			note.absolutePath,
			wikilinkCtx,
		);
		if (linksBlock) {
			contextBlocks.push(linksBlock);
		}
	}

	// Build auto-mention XML context
	if (input.activeNote && !input.isAutoMentionDisabled) {
		const autoMentionContextBlocks = await buildAutoMentionTextContext(
			input.activeNote.path,
			input.vaultBasePath,
			vaultAccess,
			input.convertToWsl ?? false,
			input.activeNote.selection,
			input.maxSelectionLength ?? DEFAULT_MAX_SELECTION_LENGTH,
			wikilinkCtx,
		);
		contextBlocks.push(...autoMentionContextBlocks);
	}

	const systemInstructions = buildSystemInstructions(input);
	if (systemInstructions) {
		contextBlocks.push(systemInstructions);
	}

	const autoMentionPrefix = buildAutoMentionPrefix(
		input.activeNote,
		input.isAutoMentionDisabled,
		input.message,
	);

	const agentMessageText = buildAgentMessageText(
		input.message,
		autoMentionPrefix,
		contextBlocks,
	);

	const agentContent: PromptContent[] = [
		...(agentMessageText
			? [{ type: "text" as const, text: agentMessageText }]
			: []),
		...(input.images || []),
		...(input.resourceLinks || []),
	];

	return {
		displayContent: buildDisplayContent(input),
		agentContent,
		// Skip the badge on slash-command turns because the text-context
		// block was also dropped (see buildAgentMessageText). Keeping the
		// badge state consistent with what was actually sent to the agent
		// avoids a misleading "context attached" indicator on a turn that
		// shipped no context.
		autoMentionContext: input.message.startsWith("/")
			? undefined
			: buildAutoMentionContext(
					input.activeNote,
					input.isAutoMentionDisabled,
				),
	};
}

/**
 * Build Resource content blocks for auto-mentioned note.
 */
async function buildAutoMentionResource(
	activeNote: NoteMetadata,
	vaultPath: string,
	vaultAccess: IVaultAccess,
	convertToWsl: boolean,
	maxSelectionLength: number,
	wikilinkCtx: WikilinkScanContext | null,
): Promise<PromptContent[]> {
	const absolutePath = resolveAbsolutePath(
		activeNote.path,
		vaultPath,
		convertToWsl,
	);
	const uri = buildFileUri(absolutePath);

	if (activeNote.selection) {
		const fromLine = activeNote.selection.from.line + 1;
		const toLine = activeNote.selection.to.line + 1;

		const sel = await readSelection(
			activeNote.path,
			activeNote.selection,
			vaultAccess,
			maxSelectionLength,
		);
		if (!sel) {
			return [
				{
					type: "text",
					text: `The user has selected lines ${fromLine}-${toLine} in ${uri}. If relevant, use the Read tool to examine the specific lines.`,
				},
			];
		}

		const text = sel.wasTruncated
			? sel.text +
				`\n\n[Note: Truncated from ${sel.originalLength} to ${maxSelectionLength} characters]`
			: sel.text;

		const blocks: PromptContent[] = [
			{
				type: "resource",
				resource: { uri, mimeType: "text/markdown", text },
				annotations: {
					audience: ["assistant"],
					priority: 0.8,
					lastModified: new Date(activeNote.modified).toISOString(),
				},
			},
			{
				type: "text",
				text: `The user has selected lines ${fromLine}-${toLine} in the above note. This is what they are currently focusing on.`,
			},
		];

		// ref = the resource uri, matching the resource block above.
		const linksBlock = buildLinkedNotesBlock(
			activeNote.path,
			{
				fromLine: activeNote.selection.from.line,
				toLine: activeNote.selection.to.line,
			},
			uri,
			wikilinkCtx,
		);
		if (linksBlock) {
			blocks.push({ type: "text", text: linksBlock });
		}

		return blocks;
	}

	return [
		{
			type: "text",
			text: `The user has opened the note ${uri} in Obsidian. This may or may not be related to the current conversation. If it seems relevant, consider using the Read tool to examine its content.`,
		},
	];
}

/**
 * Build XML text context from auto-mentioned note (fallback format).
 */
async function buildAutoMentionTextContext(
	notePath: string,
	vaultPath: string,
	vaultAccess: IVaultAccess,
	convertToWsl: boolean,
	selection: { from: EditorPosition; to: EditorPosition } | undefined,
	maxSelectionLength: number,
	wikilinkCtx: WikilinkScanContext | null,
): Promise<string[]> {
	const absolutePath = resolveAbsolutePath(notePath, vaultPath, convertToWsl);

	if (selection) {
		const fromLine = selection.from.line + 1;
		const toLine = selection.to.line + 1;

		const sel = await readSelection(
			notePath,
			selection,
			vaultAccess,
			maxSelectionLength,
		);
		if (!sel) {
			return [
				`<obsidian_opened_note selection="lines ${fromLine}-${toLine}">The user opened the note ${absolutePath} in Obsidian and is focusing on lines ${fromLine}-${toLine}. This may or may not be related to the current conversation. If it seems relevant, consider using the Read tool to examine the specific lines.</obsidian_opened_note>`,
			];
		}

		const truncationNote = sel.wasTruncated
			? `\n\n[Note: The selection was truncated. Original length: ${sel.originalLength} characters, showing first ${maxSelectionLength} characters]`
			: "";

		const openedNote = `<obsidian_opened_note selection="lines ${fromLine}-${toLine}">
The user opened the note ${absolutePath} in Obsidian and selected the following text (lines ${fromLine}-${toLine}):

${sel.text}${truncationNote}

This is what the user is currently focusing on.
</obsidian_opened_note>`;

		// Sibling of the opened-note block (ref = the same absolute path).
		const linksBlock = buildLinkedNotesBlock(
			notePath,
			{ fromLine: selection.from.line, toLine: selection.to.line },
			absolutePath,
			wikilinkCtx,
		);
		return linksBlock ? [openedNote, linksBlock] : [openedNote];
	}

	return [
		`<obsidian_opened_note>The user opened the note ${absolutePath} in Obsidian. This may or may not be related to the current conversation. If it seems relevant, consider using the Read tool to examine the content.</obsidian_opened_note>`,
	];
}

// ============================================================================
// Prompt Sending Functions
// ============================================================================

/**
 * Send a prepared prompt to the agent.
 */
export async function sendPreparedPrompt(
	input: SendPreparedPromptInput,
	agentClient: AcpClient,
): Promise<SendPromptResult> {
	try {
		await agentClient.sendPrompt(input.sessionId, input.agentContent);

		return {
			success: true,
			displayContent: input.displayContent,
			agentContent: input.agentContent,
		};
	} catch (error) {
		return await handleSendError(
			error,
			input.sessionId,
			input.agentContent,
			input.displayContent,
			input.authMethods,
			agentClient,
			input.onAuthenticatingChange,
		);
	}
}

// ============================================================================
// Error Handling Functions
// ============================================================================

/**
 * Handle errors that occur during prompt sending.
 *
 * Error handling strategy:
 * 1. "empty response text" errors are ignored (not real errors)
 * 2. -32000 (Authentication Required) triggers authentication retry
 * 3. All other errors are converted to AcpError and displayed directly
 */
async function handleSendError(
	error: unknown,
	sessionId: string,
	agentContent: PromptContent[],
	displayContent: PromptContent[],
	authMethods: AuthenticationMethod[],
	agentClient: AcpClient,
	onAuthenticatingChange?: (isAuthenticating: boolean) => void,
): Promise<SendPromptResult> {
	// Check for "empty response text" error - ignore silently
	if (isEmptyResponseError(error)) {
		return {
			success: true,
			displayContent,
			agentContent,
		};
	}

	const errorCode = extractErrorCode(error);

	// Only attempt authentication retry for -32000 (Authentication Required)
	if (errorCode === AcpErrorCode.AUTHENTICATION_REQUIRED) {
		// Check if authentication methods are available
		if (authMethods && authMethods.length > 0) {
			// Try automatic authentication retry if only one method available
			if (authMethods.length === 1) {
				return await retryWithAuthentication(
					sessionId,
					agentContent,
					displayContent,
					authMethods[0].id,
					agentClient,
					onAuthenticatingChange,
				);
			}

			// Multiple auth methods - let user choose
			return {
				success: false,
				displayContent,
				agentContent,
				requiresAuth: true,
				error: toAcpError(error, sessionId),
			};
		}

		// No auth methods available - still show the error
		// This is not an error condition, agent just doesn't support auth
	}

	// For all other errors, convert to AcpError and display directly
	// The agent's error message is preserved and shown to the user
	return {
		success: false,
		displayContent,
		agentContent,
		error: toAcpError(error, sessionId),
	};
}

/**
 * Retry sending prompt after authentication.
 */
async function retryWithAuthentication(
	sessionId: string,
	agentContent: PromptContent[],
	displayContent: PromptContent[],
	authMethodId: string,
	agentClient: AcpClient,
	onAuthenticatingChange?: (isAuthenticating: boolean) => void,
): Promise<SendPromptResult> {
	onAuthenticatingChange?.(true);
	try {
		await agentClient.authenticate(authMethodId);
	} catch (authError) {
		// Preserve the authenticate() error details (e.g., env-var conflict
		// or user cancellation) and keep requiresAuth so the user can retry.
		return {
			success: false,
			displayContent,
			agentContent,
			requiresAuth: true,
			authFailed: true,
			error: toAcpError(authError, sessionId),
		};
	} finally {
		onAuthenticatingChange?.(false);
	}

	try {
		await agentClient.sendPrompt(sessionId, agentContent);

		return {
			success: true,
			displayContent,
			agentContent,
			retriedSuccessfully: true,
		};
	} catch (retryError) {
		const retryCode = extractErrorCode(retryError);
		return {
			success: false,
			displayContent,
			agentContent,
			requiresAuth:
				retryCode === AcpErrorCode.AUTHENTICATION_REQUIRED
					? true
					: undefined,
			error: toAcpError(retryError, sessionId),
		};
	}
}
