import { expect, it, vi } from "vitest";
import { AcpClient } from "../src/acp/acp-client";

vi.mock("obsidian", () => ({ Platform: { isWin: true } }));

it("uses native Windows paths from every history page in session requests", async () => {
	const plugin = {
		settings: {
			windowsWslMode: false,
			promptInjection: { enabled: false },
		},
	};
	const client = new AcpClient(
		plugin as ConstructorParameters<typeof AcpClient>[0],
	);
	const request = vi
		.fn()
		.mockResolvedValueOnce({
			sessions: [{ sessionId: "a", cwd: "/C:/Vault" }],
			nextCursor: "page2",
		})
		.mockResolvedValueOnce({
			sessions: [{ sessionId: "b", cwd: "/d%3A/My%20Project" }],
		})
		.mockResolvedValue({ sessionId: "created" });
	Object.assign(client, { connection: { agent: { request } } });

	const first = await client.listSessions();
	const next = await client.listSessions(undefined, first.nextCursor);
	expect(request).toHaveBeenNthCalledWith(2, "session/list", {
		cwd: null,
		cursor: "page2",
	});
	for (const [page, expected] of [
		[first, "C:\\Vault"],
		[next, "D:\\My Project"],
	] as const) {
		const { sessionId, cwd } = page.sessions[0];
		expect(cwd).toBe(expected);
		await client.loadSession(sessionId, cwd);
		await client.resumeSession(sessionId, cwd);
		await client.forkSession(sessionId, cwd);
		await client.newSession(cwd);
		for (const method of ["load", "resume", "fork", "new"]) {
			expect(request).toHaveBeenCalledWith(
				"session/" + method,
				expect.objectContaining({ cwd: expected }),
			);
		}
	}
});
