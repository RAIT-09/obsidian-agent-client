import * as React from "react";
const { useEffect, useState } = React;
import { setIcon } from "obsidian";
import type { ErrorInfo, OverlayVariant } from "../types/errors";
import type { AuthenticationMethod } from "../types/session";
import { LucideIcon } from "./shared/IconButton";
import type { IChatViewHost } from "./view-host";

export interface ErrorBannerProps {
	/** Error information to display */
	errorInfo: ErrorInfo;
	/** Callback to close/clear the error */
	onClose: () => void;
	/** Whether to show emojis */
	showEmojis: boolean;
	/** View instance for event registration */
	view: IChatViewHost;
	/** Visual variant. Defaults to "error" for backward compatibility. */
	variant?: OverlayVariant;
	/** Advertised ACP authentication methods (shown when errorInfo.requiresAuth is true) */
	authMethods?: AuthenticationMethod[];
	/** Whether ACP authentication is currently in progress */
	isAuthenticating?: boolean;
	/** Callback invoked when the user chooses an authentication method */
	onAuthenticate?: (methodId: string) => Promise<void>;
}

/**
 * Banner component displayed above the input field.
 *
 * Supports visual variants:
 * - "error" (default): Red border/title — for process errors and failures
 * - "info": Subtle border/title — for update notifications
 *
 * Design decisions:
 * - Uses same positioning pattern as SuggestionPopup (position: absolute; bottom: 100%)
 * - Closes on Escape key or close button
 * - Does not block chat messages from being visible
 */
export function ErrorBanner({
	errorInfo,
	onClose,
	showEmojis,
	view,
	variant = "error",
	authMethods,
	isAuthenticating = false,
	onAuthenticate,
}: ErrorBannerProps) {
	const [activeMethodId, setActiveMethodId] = useState<string | null>(null);

	useEffect(() => {
		if (!isAuthenticating) {
			setActiveMethodId(null);
		}
	}, [isAuthenticating]);

	// Handle Escape key to close
	useEffect(() => {
		const handleKeyDown = (event: KeyboardEvent) => {
			if (event.key === "Escape") {
				onClose();
				event.preventDefault();
			}
		};

		view.registerDomEvent(activeDocument, "keydown", handleKeyDown);
	}, [onClose, view]);

	const effectiveVariant: OverlayVariant = isAuthenticating
		? "info"
		: variant;
	const showAuthActions =
		Boolean(errorInfo.requiresAuth) &&
		Boolean(onAuthenticate) &&
		(authMethods?.length ?? 0) > 0;

	return (
		<div
			className={`agent-client-error-overlay agent-client-error-overlay--${effectiveVariant}`}
		>
			<div className="agent-client-error-overlay-header">
				<h4 className="agent-client-error-overlay-title">
					{errorInfo.title}
				</h4>
				<button
					className="agent-client-error-overlay-close"
					onClick={onClose}
					aria-label="Close"
					type="button"
					ref={(el) => {
						if (el) {
							setIcon(el, "x");
						}
					}}
				/>
			</div>
			<p className="agent-client-error-overlay-message">
				{errorInfo.message}
			</p>
			{errorInfo.suggestion && (
				<div className="agent-client-error-overlay-suggestion">
					{showEmojis && effectiveVariant === "error" && (
						<LucideIcon
							name="circle-alert"
							className="agent-client-error-overlay-suggestion-icon"
						/>
					)}
					{effectiveVariant !== "error" ? (
						<code className="agent-client-error-overlay-code">
							{errorInfo.suggestion}
						</code>
					) : (
						errorInfo.suggestion
					)}
				</div>
			)}
			{errorInfo.link && (
				<a
					className="agent-client-error-overlay-link"
					href={errorInfo.link.url}
					target="_blank"
					rel="noopener noreferrer"
				>
					{errorInfo.link.text}
				</a>
			)}
			{showAuthActions && authMethods && onAuthenticate && (
				<div className="agent-client-error-overlay-actions">
					{authMethods.map((method) => {
						const isPending =
							isAuthenticating &&
							(activeMethodId === method.id ||
								(activeMethodId === null &&
									authMethods.length === 1));
						return (
							<button
								key={method.id}
								type="button"
								className="agent-client-error-overlay-action-button mod-cta"
								title={method.description || undefined}
								disabled={isAuthenticating}
								onClick={() => {
									setActiveMethodId(method.id);
									void onAuthenticate(method.id);
								}}
							>
								{showEmojis && (
									<LucideIcon
										name="log-in"
										className="agent-client-error-overlay-action-icon"
									/>
								)}
								<span>
									{isPending ? "Signing in..." : method.name}
								</span>
							</button>
						);
					})}
				</div>
			)}
		</div>
	);
}
