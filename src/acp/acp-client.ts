import { spawn, ChildProcess } from "child_process";
import * as acp from "@agentclientprotocol/sdk";
import type * as acpUnstable from "@agentclientprotocol/sdk/unstable";
import { Platform } from "obsidian";

import type {
	InitializeResult,
	SessionConfigOption,
	SessionUpdate,
	ListSessionsResult,
	SessionResult,
} from "../types/session";
import type { PromptContent } from "../types/chat";
import { AcpErrorCode, type ProcessError } from "../types/errors";
import { AcpTypeConverter } from "./type-converter";
import { TerminalManager } from "./terminal-handler";
import { PermissionManager } from "./permission-handler";
import { AcpHandler } from "./acp-handler";
import { getLogger, Logger } from "../utils/logger";
import type AgentClientPlugin from "../plugin";
import {
	convertWindowsPathToWsl,
	normalizeSessionCwd,
	getEnhancedWindowsEnv,
	prepareShellCommand,
	buildWslEnv,
} from "../utils/platform";
import { resolveNodeDirectory } from "../utils/paths";
import { buildPromptInjectionInstructions } from "../utils/prompt-injection";
import {
	extractStderrErrorHint,
	getSpawnErrorInfo,
	getCommandNotFoundSuggestion,
	isEmptyResponseError,
	isUserAbortedError,
	extractErrorCode,
} from "../utils/error-utils";

/**
 * Runtime configuration for launching an AI agent process.
 * Converted from BaseAgentSettings by toAgentConfig() in settings-service.
 */
export interface AgentConfig {
	id: string;
	displayName: string;
	command: string;
	args: string[];
	env?: Record<string, string>;
	workingDirectory: string;
	/**
	 * Optional API key injection intent.
	 * When present, AcpClient.initialize() resolves the secret value from
	 * Obsidian's secret storage and injects it into the spawn environment
	 * as `envVarName`. Custom agents typically don't set this (they use
	 * env vars directly).
	 */
	apiKey?: {
		/** Secret storage ID to look up at spawn time */
		secretId: string;
		/** Environment variable name to inject the resolved value into */
		envVarName: string;
	};
}

/**
 * Result of polling terminal output.
 */
export interface TerminalOutputResult {
	output: string;
	truncated: boolean;
	exitStatus: {
		exitCode: number | null;
		signal: string | null;
	} | null;
}

/** What stdoutStream needs of the agent's stdout (a Node.js Readable) */
export interface DataEvents {
	on(event: string, listener: (chunk: Uint8Array) => void): unknown;
	off(event: string, listener: (chunk: Uint8Array) => void): unknown;
}

/**
 * The agent's stdout as a web stream, for the SDK to read messages from. The
 * SDK cancels the stream when it gives up on the connection, e.g. on a message
 * over its size limit (32 MiB); the stream then stops reading stdout, since
 * passing it more data would throw.
 */
export function stdoutStream(
	stdout: DataEvents,
	onCancel: (reason: unknown) => void,
): ReadableStream<Uint8Array> {
	let onData: ((chunk: Uint8Array) => void) | undefined;
	let onEnd: (() => void) | undefined;
	return new ReadableStream<Uint8Array>({
		start(controller) {
			onData = (chunk) => controller.enqueue(chunk);
			onEnd = () => controller.close();
			stdout.on("data", onData);
			stdout.on("end", onEnd);
		},
		cancel(reason) {
			if (onData) stdout.off("data", onData);
			if (onEnd) stdout.off("end", onEnd);
			onCancel(reason);
		},
	});
}

/**
 * ACP client for agent communication and process lifecycle management.
 */
export class AcpClient {
	// Connection & process
	private connection: acp.ClientConnection | null = null;
	private agentProcess: ChildProcess | null = null;
	private currentConfig: AgentConfig | null = null;
	private isInitializedFlag = false;
	private currentAgentId: string | null = null;
	private currentSessionId: string | null = null;
	/** Monotonic counter for session switches so a stale failed load/resume cannot roll back a newer switch. */
	private sessionSwitchSeq = 0;
	/** Whether the agent takes `systemPrompt` (`sessionCapabilities.systemPrompt`) */
	private takesSystemPrompt = false;
	/**
	 * The prompt-injection instructions in each session's system prompt, as
	 * this client sent them, and the agent it sent them to, by session id
	 */
	private sessionPromptInjection = new Map<
		string,
		{ agentId: string | null; instructions: string[] }
	>();

	// Callbacks (none — all events flow through onSessionUpdate via AcpHandler)

	// Delegates
	private terminalManager: TerminalManager;
	private permissionManager: PermissionManager;
	private handler: AcpHandler;

	// Prompt state (reset per sendPrompt)
	private recentStderr = "";

	private logger: Logger;

	constructor(private plugin: AgentClientPlugin) {
		this.logger = getLogger();

		// Initialize managers
		this.terminalManager = new TerminalManager(plugin);
		this.permissionManager = new PermissionManager(
			{
				onSessionUpdate: (update) =>
					this.handler.emitSessionUpdate(update),
			},
			false, // autoAllow — updated in initialize()
		);

		// Initialize protocol handler
		this.handler = new AcpHandler(
			this.permissionManager,
			this.terminalManager,
			() => this.currentConfig?.workingDirectory ?? "",
			() => this.currentSessionId,
			this.logger,
		);
	}

	/**
	 * Initialize connection to an AI agent.
	 * Spawns the agent process and establishes ACP connection.
	 */
	async initialize(config: AgentConfig): Promise<InitializeResult> {
		this.logger.log(
			"[AcpClient] Starting initialization with config:",
			this.getSafeConfigForLog(config),
		);
		this.logger.log(
			`[AcpClient] Current state - process: ${!!this.agentProcess}, PID: ${this.agentProcess?.pid}`,
		);

		// Clean up existing process if any (e.g., when switching agents)
		if (this.agentProcess) {
			this.killProcessTree();
		}

		// Clean up existing connection
		if (this.connection) {
			this.logger.log("[AcpClient] Cleaning up existing connection");
			this.connection = null;
		}

		// Not initialized until this agent answers: a chat that switches back
		// to the previous agent meanwhile must start it again rather than
		// send its session to the process being started here.
		this.isInitializedFlag = false;
		this.currentAgentId = null;
		this.takesSystemPrompt = false;
		++this.sessionSwitchSeq;

		this.currentConfig = config;

		// Update auto-allow permissions from plugin settings
		this.permissionManager.setAutoAllow(
			this.plugin.settings.autoAllowPermissions,
		);

		// Validate command
		if (!config.command || config.command.trim().length === 0) {
			throw new Error(
				`Command not configured for agent "${config.displayName}" (${config.id}). Please configure the agent command in settings.`,
			);
		}

		const command = config.command.trim();
		const args = config.args.length > 0 ? [...config.args] : [];

		this.logger.log(
			`[AcpClient] Active agent: ${config.displayName} (${config.id})`,
		);
		this.logger.log("[AcpClient] Command:", command);
		this.logger.log(
			"[AcpClient] Args:",
			args.length > 0 ? args.join(" ") : "(none)",
		);

		// Prepare environment variables
		let baseEnv: NodeJS.ProcessEnv = {
			...process.env,
			...(config.env || {}),
		};

		// On Windows, enhance PATH with full system/user PATH from registry.
		// Electron apps launched from shortcuts don't inherit the full PATH,
		// which causes executables like python, node, etc. to not be found.
		if (Platform.isWin && !this.plugin.settings.windowsWslMode) {
			baseEnv = getEnhancedWindowsEnv(baseEnv);
		}

		// Add Node.js directory to PATH only when nodePath is an explicit absolute path.
		// When nodePath is empty or a bare command name, the login shell handles it.
		const nodeDir = resolveNodeDirectory(this.plugin.settings.nodePath);
		if (nodeDir) {
			const separator = Platform.isWin ? ";" : ":";
			baseEnv.PATH = baseEnv.PATH
				? `${nodeDir}${separator}${baseEnv.PATH}`
				: nodeDir;
			this.logger.log(
				"[AcpClient] Node.js directory added to PATH:",
				nodeDir,
			);
		}

		// Resolve API key secret just before spawn so the latest value is used.
		// Custom agents don't set config.apiKey and inject keys via env directly.
		// Skip empty values (e.g. the secret was deleted from the Keychain):
		// exporting ANTHROPIC_API_KEY="" etc. can break account-based logins.
		if (config.apiKey) {
			const secretValue = this.plugin.app.secretStorage.getSecret(
				config.apiKey.secretId,
			);
			if (secretValue) {
				baseEnv[config.apiKey.envVarName] = secretValue;
			}
		}

		// In WSL mode, forward the configured env var NAMES into WSL via WSLENV
		// (Windows env vars are otherwise invisible to the Linux agent process,
		// so the plugin's API key field would have no effect in WSL). Preset
		// agents resolve the API key into baseEnv above — not into config.env —
		// so its var name must be added explicitly, or the key would never cross
		// into WSL. Must run AFTER the secret is injected into baseEnv. (#312)
		if (Platform.isWin && this.plugin.settings.windowsWslMode) {
			const wslEnvNames = Object.keys(config.env || {});
			if (config.apiKey?.envVarName) {
				wslEnvNames.push(config.apiKey.envVarName);
			}
			baseEnv = buildWslEnv(baseEnv, wslEnvNames);
		}

		this.logger.log(
			"[AcpClient] Starting agent process in directory:",
			config.workingDirectory,
		);

		// Prepare command and args for spawning (platform-specific shell wrapping)
		const prepared = prepareShellCommand(
			command,
			args,
			config.workingDirectory,
			{
				wslMode: this.plugin.settings.windowsWslMode,
				wslDistribution: this.plugin.settings.windowsWslDistribution,
				nodeDir,
				alwaysEscape: true,
			},
		);
		const spawnCommand = prepared.command;
		const spawnArgs = prepared.args;
		const needsShell = prepared.needsShell;

		this.logger.log(
			"[AcpClient] Prepared spawn command:",
			spawnCommand,
			spawnArgs,
		);

		// Spawn the agent process
		// detached: true (Unix only) creates a new process group, allowing us to kill
		// the entire process tree (agent + child processes) with process.kill(-pid).
		// On Windows, detached: true opens a new console window, so we skip it
		// and use taskkill /T instead for tree kill.
		const agentProcess = spawn(spawnCommand, spawnArgs, {
			stdio: ["pipe", "pipe", "pipe"],
			env: baseEnv,
			cwd: config.workingDirectory,
			shell: needsShell,
			detached: !Platform.isWin,
		});
		this.agentProcess = agentProcess;

		const agentLabel = `${config.displayName} (${config.id})`;

		// Set up process event handlers
		agentProcess.on("spawn", () => {
			this.logger.log(
				`[AcpClient] ${agentLabel} process spawned successfully, PID:`,
				agentProcess.pid,
			);
		});

		agentProcess.on("error", (error) => {
			this.logger.error(
				`[AcpClient] ${agentLabel} process error:`,
				error,
			);

			const processError: ProcessError = {
				type: "spawn_failed",
				agentId: config.id,
				errorCode: (error as NodeJS.ErrnoException).code,
				originalError: error,
				...getSpawnErrorInfo(
					error,
					command,
					agentLabel,
					this.plugin.settings.windowsWslMode,
				),
			};

			this.handler.emitSessionUpdate({
				type: "process_error",
				sessionId: this.currentSessionId ?? "",
				error: processError,
			});
		});

		agentProcess.on("exit", (code, signal) => {
			this.logger.log(
				`[AcpClient] ${agentLabel} process exited with code:`,
				code,
				"signal:",
				signal,
			);

			// A replaced process's late exit must not cancel the successor's work.
			if (this.agentProcess === agentProcess) {
				this.cancelAllOperations();
				// Its connection is gone: start the agent again for the next
				// session.
				this.connection = null;
				this.isInitializedFlag = false;
			}

			if (code === 127) {
				this.logger.error(`[AcpClient] Command not found: ${command}`);

				const processError: ProcessError = {
					type: "command_not_found",
					agentId: config.id,
					exitCode: code,
					title: "Command Not Found",
					message: `The command "${command}" could not be found. Please check the path configuration for ${agentLabel}.`,
					suggestion: getCommandNotFoundSuggestion(
						command,
						this.plugin.settings.windowsWslMode,
					),
				};

				this.handler.emitSessionUpdate({
					type: "process_error",
					sessionId: this.currentSessionId ?? "",
					error: processError,
				});
			}
		});

		agentProcess.on("close", (code, signal) => {
			this.logger.log(
				`[AcpClient] ${agentLabel} process closed with code:`,
				code,
				"signal:",
				signal,
			);
		});

		agentProcess.stderr?.setEncoding("utf8");
		agentProcess.stderr?.on("data", (data) => {
			this.logger.log(`[AcpClient] ${agentLabel} stderr:`, data);
			// Keep a rolling window of recent stderr for error diagnostics
			this.recentStderr += data;
			if (this.recentStderr.length > 8192) {
				this.recentStderr = this.recentStderr.slice(-4096);
			}
		});

		// Create stream for ACP communication
		// stdio is configured as ["pipe", "pipe", "pipe"] so stdin/stdout are guaranteed to exist
		if (!agentProcess.stdin || !agentProcess.stdout) {
			throw new Error("Agent process stdin/stdout not available");
		}

		const stdin = agentProcess.stdin;
		const stdout = agentProcess.stdout;

		const input = new WritableStream<Uint8Array>({
			write(chunk: Uint8Array) {
				stdin.write(chunk);
			},
			close() {
				stdin.end();
			},
		});
		const output = stdoutStream(stdout, (reason) => {
			this.logger.error("[AcpClient] Stopped reading the agent:", reason);
			// A replaced process's stream must not touch the successor.
			if (this.agentProcess !== agentProcess) return;
			// The connection is closed, so nothing can watch or cancel the
			// agent any more: stop it, and say so. The next session starts it
			// again.
			this.cancelAllOperations();
			this.killProcessTree();
			this.connection = null;
			this.isInitializedFlag = false;
			const processError: ProcessError = {
				type: "process_crashed",
				agentId: config.id,
				title: "Connection Lost",
				message: `The connection to ${agentLabel} closed: ${
					reason instanceof Error ? reason.message : String(reason)
				}.`,
				suggestion: "Restart the agent to reconnect.",
				originalError: reason,
			};
			this.handler.emitSessionUpdate({
				type: "process_error",
				sessionId: this.currentSessionId ?? "",
				error: processError,
			});
		});

		this.logger.log(
			"[AcpClient] Using working directory:",
			config.workingDirectory,
		);

		const stream = acp.ndJsonStream(input, output);
		// Build the client app by registering handlers by ACP method name, then
		// hold the persistent connection. This is the same builder the deprecated
		// ClientSideConnection constructed internally (legacyClientApp), inlined.
		const app = acp
			.client({ name: "obsidian-agent-client" })
			.onNotification("session/update", (ctx) =>
				this.handler.sessionUpdate(ctx.params),
			)
			.onRequest("session/request_permission", (ctx) =>
				this.handler.requestPermission(ctx.params),
			)
			.onRequest("fs/read_text_file", (ctx) =>
				this.handler.readTextFile(ctx.params),
			)
			.onRequest("fs/write_text_file", (ctx) =>
				this.handler.writeTextFile(ctx.params),
			)
			.onRequest("terminal/create", (ctx) =>
				this.handler.createTerminal(ctx.params),
			)
			.onRequest("terminal/output", (ctx) =>
				this.handler.terminalOutput(ctx.params),
			)
			.onRequest("terminal/wait_for_exit", (ctx) =>
				this.handler.waitForTerminalExit(ctx.params),
			)
			.onRequest("terminal/kill", (ctx) =>
				this.handler.killTerminal(ctx.params),
			)
			.onRequest("terminal/release", (ctx) =>
				this.handler.releaseTerminal(ctx.params),
			);
		const connection = app.connect(stream);
		this.connection = connection;

		try {
			this.logger.log("[AcpClient] Starting ACP initialization...");

			const initResult = await this.connection.agent.request(
				"initialize",
				{
					protocolVersion: acp.PROTOCOL_VERSION,
					clientCapabilities: {
						fs: {
							readTextFile: false,
							writeTextFile: false,
						},
						terminal: true,
					},
					clientInfo: {
						name: "obsidian-agent-client",
						title: "Agent Client for Obsidian",
						version: this.plugin.manifest.version,
					},
				},
			);

			this.logger.log(
				`[AcpClient] ✅ Connected to agent (protocol v${initResult.protocolVersion})`,
			);
			// Adapters differ in the name/version they report (e.g. the
			// codex-acp package move kept the bin name) — surface it so
			// update-checker behavior can be verified from the debug log.
			this.logger.log("[AcpClient] Agent info:", initResult.agentInfo);

			// The connection closed, or a newer initialize (another agent)
			// replaced it, meanwhile: leave the current state alone.
			if (this.connection !== connection) {
				throw new Error("The agent connection closed or was replaced");
			}

			this.isInitializedFlag = true;
			this.currentAgentId = config.id;
			this.takesSystemPrompt =
				!!initResult.agentCapabilities?.sessionCapabilities
					?.systemPrompt;

			return AcpTypeConverter.toInitializeResult(initResult);
		} catch (error) {
			this.logger.error("[AcpClient] Initialization Error:", error);

			// Reset flags on failure, unless they belong to a newer connection
			if (this.connection === connection) {
				this.isInitializedFlag = false;
				this.currentAgentId = null;
				this.takesSystemPrompt = false;
			}

			throw error;
		}
	}

	private getSafeConfigForLog(config: AgentConfig): {
		id: string;
		displayName: string;
		command: string;
		args: string[];
		envKeys: string[];
		workingDirectory: string;
		apiKeyEnvVar?: string;
	} {
		return {
			id: config.id,
			displayName: config.displayName,
			command: config.command,
			args: [...config.args],
			envKeys: Object.keys(config.env || {}),
			workingDirectory: config.workingDirectory,
			// Log env var name only — never the secret ID or value
			apiKeyEnvVar: config.apiKey?.envVarName,
		};
	}

	/**
	 * Update the auto-allow permission setting on a live client.
	 * Called by the plugin when the setting changes at runtime.
	 */
	updateAutoAllow(autoAllow: boolean): void {
		this.permissionManager.setAutoAllow(autoAllow);
	}

	/**
	 * Create a new chat session with the agent.
	 */
	async newSession(workingDirectory: string): Promise<SessionResult> {
		const connection = this.requireConnection();
		const agentId = this.currentAgentId;
		const switchSeq = ++this.sessionSwitchSeq;

		try {
			this.logger.log("[AcpClient] Creating new session...");

			const promptInjection = this.systemPromptInstructions(
				buildPromptInjectionInstructions(
					this.plugin.settings.promptInjection,
				),
			);
			const response = await connection.agent.request("session/new", {
				cwd: this.toSessionCwd(workingDirectory),
				mcpServers: [],
				...this.systemPromptParams(promptInjection),
			});
			this.recordPromptInjection(
				response.sessionId,
				agentId,
				promptInjection,
			);

			this.logger.log(
				`[AcpClient] Created session: ${response.sessionId}`,
			);
			const result = AcpTypeConverter.toSessionResult(
				response.sessionId,
				response,
			);
			if (this.sessionSwitchSeq === switchSeq) {
				this.currentSessionId = result.sessionId;
			}
			return result;
		} catch (error) {
			this.logger.error("[AcpClient] New Session Error:", error);
			throw error;
		}
	}

	/**
	 * Authenticate with the agent using a specific method.
	 * Resolves on success; throws the underlying ACP error on failure so
	 * callers can surface actionable diagnostics.
	 */
	async authenticate(methodId: string): Promise<void> {
		const connection = this.requireConnection();

		try {
			await connection.agent.request("authenticate", { methodId });
			this.logger.log("[AcpClient] ✅ authenticate ok:", methodId);
		} catch (error: unknown) {
			this.logger.error("[AcpClient] Authentication Error:", error);
			throw error;
		}
	}

	/**
	 * Send a message to the agent in a specific session.
	 */
	async sendPrompt(
		sessionId: string,
		content: PromptContent[],
	): Promise<void> {
		const connection = this.requireConnection();

		this.handler.resetUpdateCount();
		this.recentStderr = "";

		try {
			// Convert domain PromptContent to ACP ContentBlock
			const acpContent = content.map((c) =>
				AcpTypeConverter.toAcpContentBlock(c),
			);

			this.logger.log(
				`[AcpClient] Sending prompt with ${content.length} content blocks`,
			);

			const promptResult = await connection.agent.request(
				"session/prompt",
				{
					sessionId: sessionId,
					prompt: acpContent,
				},
			);

			this.logger.log(
				`[AcpClient] Agent completed with: ${promptResult.stopReason}`,
			);

			// Detect silent failures: agent returned end_turn but sent no content.
			// Only surface an error when stderr contains a recognized error pattern
			// (e.g., missing API key). Some commands like /compact legitimately
			// return no session updates, so we avoid false positives.
			if (
				!this.handler.hasReceivedUpdates() &&
				promptResult.stopReason === "end_turn"
			) {
				// Allow pending stderr data events to flush before checking
				await new Promise((r) => window.setTimeout(r, 100));

				const stderrHint = extractStderrErrorHint(this.recentStderr);
				if (stderrHint) {
					this.logger.warn(
						"[AcpClient] Agent returned end_turn with no session updates — detected error in stderr",
					);
					throw new Error(
						`The agent returned an empty response. ${stderrHint}`,
					);
				} else {
					this.logger.log(
						"[AcpClient] Agent returned end_turn with no session updates (may be expected for some commands)",
					);
				}
			}
		} catch (error: unknown) {
			if (isEmptyResponseError(error) || isUserAbortedError(error)) {
				return;
			}
			this.logger.error("[AcpClient] Prompt Error:", error);
			throw error;
		}
	}

	/**
	 * Cancel the current operation in a session.
	 */
	async cancel(sessionId: string): Promise<void> {
		if (!this.connection) {
			this.cancelAllOperations();
			return;
		}
		try {
			this.logger.log(
				"[AcpClient] Sending session/cancel notification...",
			);
			await this.connection.agent.notify("session/cancel", { sessionId });
			this.logger.log(
				"[AcpClient] Cancellation request sent successfully",
			);
		} catch (error) {
			this.logger.warn("[AcpClient] Failed to send cancellation:", error);
		} finally {
			this.cancelAllOperations();
		}
	}

	/**
	 * Kill the agent process and its entire process tree.
	 * Uses process.kill(-pid) to send SIGTERM to the process group
	 * (requires detached: true on spawn). Falls back to regular kill.
	 * On Windows, uses taskkill /T for tree kill.
	 */
	private killProcessTree(): void {
		if (!this.agentProcess) return;

		const pid = this.agentProcess.pid;
		this.logger.log(`[AcpClient] Killing process tree (PID: ${pid})`);

		try {
			if (Platform.isWin && pid) {
				// Windows: taskkill /T kills the entire process tree
				spawn("taskkill", ["/PID", String(pid), "/T", "/F"], {
					stdio: "ignore",
				});
			} else if (pid) {
				// Unix: kill the entire process group (negative PID)
				// Requires detached: true on spawn to create a process group
				process.kill(-pid, "SIGTERM");
			} else {
				this.agentProcess.kill();
			}
		} catch {
			// Fallback: kill just the direct process
			try {
				this.agentProcess.kill();
			} catch {
				// Process may already be dead
			}
		}

		this.agentProcess = null;
	}

	/**
	 * Disconnect from the agent and clean up resources.
	 */
	disconnect(): Promise<void> {
		this.logger.log("[AcpClient] Disconnecting...");

		// Cancel all pending operations
		this.cancelAllOperations();

		// Kill the agent process tree
		this.killProcessTree();

		// Clear connection and config references
		this.connection = null;
		this.currentConfig = null;

		// Reset initialization state
		this.isInitializedFlag = false;
		this.currentAgentId = null;
		this.currentSessionId = null;
		++this.sessionSwitchSeq;
		this.takesSystemPrompt = false;
		// sessionPromptInjection stays: a turn that ends after a restart still
		// saves its session with the instructions it was set up with.

		this.logger.log("[AcpClient] Disconnected");
		return Promise.resolve();
	}

	/**
	 * Check if the agent connection is initialized and ready.
	 */
	isInitialized(): boolean {
		return (
			this.isInitializedFlag &&
			this.connection !== null &&
			this.agentProcess !== null
		);
	}

	/**
	 * Get the ID of the currently connected agent.
	 */
	getCurrentAgentId(): string | null {
		return this.currentAgentId;
	}

	/**
	 * DEPRECATED: Use setSessionConfigOption instead.
	 */
	async setSessionMode(sessionId: string, modeId: string): Promise<void> {
		const connection = this.requireConnection();

		this.logger.log(
			`[AcpClient] Setting session mode to: ${modeId} for session: ${sessionId}`,
		);

		try {
			await connection.agent.request("session/set_mode", {
				sessionId,
				modeId,
			});
			this.logger.log(`[AcpClient] Session mode set to: ${modeId}`);
		} catch (error) {
			this.logger.error("[AcpClient] Failed to set session mode:", error);
			throw error;
		}
	}

	/**
	 * Set a session configuration option.
	 *
	 * Sends a config option change to the agent. The response contains the
	 * complete set of all config options with their current values, as changing
	 * one option may affect others.
	 */
	async setSessionConfigOption(
		sessionId: string,
		configId: string,
		value: string,
	): Promise<SessionConfigOption[]> {
		const connection = this.requireConnection();

		this.logger.log(
			`[AcpClient] Setting config option: ${configId}=${value} for session: ${sessionId}`,
		);

		try {
			const response = await connection.agent.request(
				"session/set_config_option",
				{
					sessionId,
					configId,
					value,
				},
			);
			this.logger.log(
				`[AcpClient] Config option set. Updated options:`,
				response.configOptions,
			);
			return AcpTypeConverter.toSessionConfigOptions(
				response.configOptions,
			);
		} catch (error) {
			this.logger.error(
				"[AcpClient] Failed to set config option:",
				error,
			);
			throw error;
		}
	}

	/**
	 * Register a callback to receive session updates from the agent.
	 *
	 * This unified callback receives all session update events:
	 * - agent_message_chunk: Text chunk from agent's response
	 * - agent_thought_chunk: Text chunk from agent's reasoning
	 * - tool_call: New tool call event
	 * - tool_call_update: Update to existing tool call
	 * - plan: Agent's task plan
	 * - available_commands_update: Slash commands changed
	 * - current_mode_update: Mode changed
	 */
	onSessionUpdate(callback: (update: SessionUpdate) => void): () => void {
		return this.handler.onSessionUpdate(callback);
	}

	/**
	 * Respond to a permission request from the agent.
	 */
	respondToPermission(requestId: string, optionId: string): Promise<void> {
		this.requireConnection();

		this.logger.log(
			"[AcpClient] Responding to permission request:",
			requestId,
			"with option:",
			optionId,
		);
		this.permissionManager.respond(requestId, optionId);
		return Promise.resolve();
	}

	// Helper methods

	/**
	 * Assert that the ACP connection is initialized and return it.
	 * @throws Error if connection is not available
	 */
	private requireConnection(): acp.ClientConnection {
		if (!this.connection) {
			throw new Error(
				"Connection not initialized. Call initialize() first.",
			);
		}
		return this.connection;
	}

	/**
	 * The prompt-injection instructions in the session's system prompt: those
	 * this client sent when it set the session up (session/new, load, resume
	 * or fork). Prompts carry the instructions it lacks (useAgentMessages).
	 * Every session in use went through one of those, which replaced what
	 * another agent with the same session id got.
	 */
	getSessionPromptInjection(sessionId: string): string[] {
		return this.sessionPromptInjection.get(sessionId)?.instructions ?? [];
	}

	/**
	 * Record the instructions a session got from the agent asked to set it
	 * up, taken before the request: another agent may start while it waits.
	 */
	private recordPromptInjection(
		sessionId: string,
		agentId: string | null,
		instructions: string[],
	): void {
		this.sessionPromptInjection.set(sessionId, { agentId, instructions });
	}

	/**
	 * The instructions recorded for a session of the current agent, for one
	 * restored or forked without saved ones (it is saved after its first
	 * turn). Not another agent's: custom agents may reuse session ids.
	 */
	private recordedPromptInjection(sessionId: string): string[] | undefined {
		const record = this.sessionPromptInjection.get(sessionId);
		return record && record.agentId === this.currentAgentId
			? record.instructions
			: undefined;
	}

	/**
	 * The prompt-injection instructions to put in the system prompt of a
	 * session being set up: none when the agent does not take a system
	 * prompt. Saved instructions come from data.json, so keep strings only.
	 */
	private systemPromptInstructions(instructions: unknown): string[] {
		if (!this.takesSystemPrompt || !Array.isArray(instructions)) return [];
		return instructions.filter((i): i is string => typeof i === "string");
	}

	/**
	 * `systemPrompt` for session/new, load, resume or fork: the instructions,
	 * appended to the agent's own system prompt, where they stay through
	 * compaction. Nothing for no instructions.
	 */
	private systemPromptParams(instructions: string[]): {
		systemPrompt?: acp.SystemPrompt;
	} {
		const systemPrompt =
			AcpTypeConverter.toAppendedSystemPrompt(instructions);
		return systemPrompt ? { systemPrompt } : {};
	}

	/**
	 * Convert working directory to WSL path if in WSL mode on Windows.
	 */
	private toSessionCwd(cwd: string): string {
		if (Platform.isWin && this.plugin.settings.windowsWslMode) {
			return convertWindowsPathToWsl(cwd);
		}
		return cwd;
	}

	private cancelAllOperations(): void {
		this.permissionManager.cancelAll();
		this.terminalManager.killAllTerminals();
	}

	/**
	 * Get terminal output for UI rendering.
	 */
	getTerminalOutput(terminalId: string): Promise<TerminalOutputResult> {
		const result = this.terminalManager.getOutput(terminalId);
		if (!result) {
			throw new Error(`Terminal ${terminalId} not found`);
		}
		return Promise.resolve(result);
	}

	// ========================================================================
	// Session Management Methods
	// ========================================================================

	/**
	 * List available sessions.
	 *
	 * Only available if session.agentCapabilities.sessionCapabilities?.list is defined.
	 *
	 * @param cwd - Optional filter by working directory
	 * @param cursor - Pagination cursor from previous call
	 * @returns Promise resolving to sessions array and optional next cursor
	 */
	async listSessions(
		cwd?: string,
		cursor?: string,
	): Promise<ListSessionsResult> {
		const connection = this.requireConnection();

		try {
			this.logger.log("[AcpClient] Listing sessions...");

			const filterCwd = cwd ? this.toSessionCwd(cwd) : undefined;

			const response = await connection.agent.request("session/list", {
				cwd: filterCwd ?? null,
				cursor: cursor ?? null,
			});

			this.logger.log(
				`[AcpClient] Found ${response.sessions.length} sessions`,
			);

			return {
				sessions: response.sessions.map((s) => ({
					sessionId: s.sessionId,
					cwd: normalizeSessionCwd(
						s.cwd,
						this.plugin.settings.windowsWslMode,
					),
					title: s.title ?? undefined,
					updatedAt: s.updatedAt ?? undefined,
				})),
				// An empty cursor can't be sent back: treat it as the end
				nextCursor: response.nextCursor || undefined,
			};
		} catch (error) {
			this.logger.error("[AcpClient] List Sessions Error:", error);
			throw error;
		}
	}

	/**
	 * Delete a session on the agent side, so session/list no longer returns
	 * it and it can't be loaded or resumed again.
	 *
	 * Only available if session.agentCapabilities.sessionCapabilities?.delete is defined.
	 *
	 * A -32002 (resource not found) answer counts as deleted, as ACP asks:
	 * the agent no longer has the session.
	 *
	 * @param sessionId - Session to delete
	 */
	async deleteSession(sessionId: string): Promise<void> {
		const connection = this.requireConnection();

		try {
			this.logger.log(`[AcpClient] Deleting session: ${sessionId}...`);
			await connection.agent.request("session/delete", { sessionId });
			this.logger.log(`[AcpClient] Session deleted: ${sessionId}`);
		} catch (error) {
			if (extractErrorCode(error) === AcpErrorCode.RESOURCE_NOT_FOUND) {
				this.logger.log(
					`[AcpClient] Session already gone on the agent: ${sessionId}`,
				);
				return;
			}
			this.logger.error("[AcpClient] Delete Session Error:", error);
			throw error;
		}
	}

	/**
	 * Load a previous session with history replay (stable).
	 *
	 * Conversation history is received via onSessionUpdate callback
	 * as user_message_chunk, agent_message_chunk, tool_call, etc.
	 *
	 * @param sessionId - Session to load
	 * @param cwd - Working directory
	 * @param promptInjection - The prompt-injection instructions the session
	 *   was set up with (saved with it), which go in its system prompt again:
	 *   ACP asks clients to send the value a session was created with
	 * @returns Promise resolving to session result with modes and models
	 */
	async loadSession(
		sessionId: string,
		cwd: string,
		promptInjection?: readonly string[],
	): Promise<SessionResult> {
		const connection = this.requireConnection();
		const agentId = this.currentAgentId;
		const instructions = this.systemPromptInstructions(
			promptInjection ?? this.recordedPromptInjection(sessionId),
		);

		// Set sessionId before await so replay updates pass the sessionId filter
		const switchSeq = ++this.sessionSwitchSeq;
		const previousSessionId = this.currentSessionId;
		this.currentSessionId = sessionId;

		try {
			this.logger.log(`[AcpClient] Loading session: ${sessionId}...`);

			const response = await connection.agent.request("session/load", {
				sessionId,
				cwd: this.toSessionCwd(cwd),
				mcpServers: [],
				...this.systemPromptParams(instructions),
			});
			this.recordPromptInjection(sessionId, agentId, instructions);

			this.logger.log(`[AcpClient] Session loaded: ${sessionId}`);
			const result = AcpTypeConverter.toSessionResult(
				sessionId,
				response,
			);
			if (this.sessionSwitchSeq === switchSeq) {
				this.currentSessionId = result.sessionId;
			}
			return result;
		} catch (error) {
			if (this.sessionSwitchSeq === switchSeq) {
				this.currentSessionId = previousSessionId;
			}
			this.logger.error("[AcpClient] Load Session Error:", error);
			throw error;
		}
	}

	/**
	 * Resume a session without history replay.
	 *
	 * Use when client manages its own history storage.
	 *
	 * @param sessionId - Session to resume
	 * @param cwd - Working directory
	 * @param promptInjection - The prompt-injection instructions the session
	 *   was set up with (see loadSession)
	 * @returns Promise resolving to session result with modes and models
	 */
	async resumeSession(
		sessionId: string,
		cwd: string,
		promptInjection?: readonly string[],
	): Promise<SessionResult> {
		const connection = this.requireConnection();
		const agentId = this.currentAgentId;
		const instructions = this.systemPromptInstructions(
			promptInjection ?? this.recordedPromptInjection(sessionId),
		);

		// Set sessionId before await so any updates pass the sessionId filter
		const switchSeq = ++this.sessionSwitchSeq;
		const previousSessionId = this.currentSessionId;
		this.currentSessionId = sessionId;

		try {
			this.logger.log(`[AcpClient] Resuming session: ${sessionId}...`);

			const response = await connection.agent.request("session/resume", {
				sessionId,
				cwd: this.toSessionCwd(cwd),
				mcpServers: [],
				...this.systemPromptParams(instructions),
			});
			this.recordPromptInjection(sessionId, agentId, instructions);

			this.logger.log(`[AcpClient] Session resumed: ${sessionId}`);
			const result = AcpTypeConverter.toSessionResult(
				sessionId,
				response,
			);
			if (this.sessionSwitchSeq === switchSeq) {
				this.currentSessionId = result.sessionId;
			}
			return result;
		} catch (error) {
			if (this.sessionSwitchSeq === switchSeq) {
				this.currentSessionId = previousSessionId;
			}
			this.logger.error("[AcpClient] Resume Session Error:", error);
			throw error;
		}
	}

	/**
	 * Fork a session to create a new branch (unstable).
	 *
	 * Creates a new session with inherited context from the original.
	 *
	 * @param sessionId - Session to fork from
	 * @param cwd - Working directory
	 * @param promptInjection - The prompt-injection instructions the source
	 *   session was set up with (see loadSession), which the fork gets too
	 * @returns Promise resolving to session result with new sessionId
	 */
	async forkSession(
		sessionId: string,
		cwd: string,
		promptInjection?: readonly string[],
	): Promise<SessionResult> {
		const connection = this.requireConnection();
		const agentId = this.currentAgentId;
		const switchSeq = ++this.sessionSwitchSeq;
		const instructions = this.systemPromptInstructions(
			promptInjection ?? this.recordedPromptInjection(sessionId),
		);

		try {
			this.logger.log(`[AcpClient] Forking session: ${sessionId}...`);

			// session/fork is still unstable in ACP, so the SDK's stable
			// entry point leaves it untyped.
			const response = await connection.agent.request<
				acpUnstable.ForkSessionResponse,
				acpUnstable.ForkSessionRequest
			>("session/fork", {
				sessionId,
				cwd: this.toSessionCwd(cwd),
				mcpServers: [],
				...this.systemPromptParams(instructions),
			});
			this.recordPromptInjection(
				response.sessionId,
				agentId,
				instructions,
			);

			this.logger.log(
				`[AcpClient] Session forked: ${sessionId} -> ${response.sessionId}`,
			);
			const result = AcpTypeConverter.toSessionResult(
				response.sessionId,
				response,
			);
			if (this.sessionSwitchSeq === switchSeq) {
				this.currentSessionId = result.sessionId;
			}
			return result;
		} catch (error) {
			this.logger.error("[AcpClient] Fork Session Error:", error);
			throw error;
		}
	}
}
