/**
 * What is typed of a slash command: from the `/` that starts `text` to the
 * cursor. Null when the cursor is not in a command, such as in its arguments.
 */
export function slashCommandQuery(text: string, cursor: number): string | null {
	if (cursor < 1 || !text.startsWith("/")) return null;
	const query = text.slice(1, cursor);
	return query.includes(" ") ? null : query;
}

/** Whether a command is suggested for a query (see slashCommandQuery) */
export function matchesSlashCommand(
	commandName: string,
	query: string,
): boolean {
	return commandName.toLowerCase().includes(query.toLowerCase());
}

/**
 * Replace what is typed of a slash command with the one picked. What follows
 * the cursor stays, as its arguments. Null when the command is no longer one
 * suggested there: the text or the cursor changed since.
 */
export function completeSlashCommand(
	text: string,
	cursor: number,
	commandName: string,
): { newText: string; newCursorPos: number } | null {
	const query = slashCommandQuery(text, cursor);
	if (query === null || !matchesSlashCommand(commandName, query)) return null;

	// Agents tell the name from its arguments by the space, so it is there
	// even before a line break, and only once
	const command = `/${commandName} `;
	const after = text.slice(cursor).replace(/^ /, "");
	return { newText: command + after, newCursorPos: command.length };
}
