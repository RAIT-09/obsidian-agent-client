import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, expect, beforeEach } from "vitest";
import { Platform } from "obsidian";
import {
	convertWindowsPathToWsl,
	convertWslPathToWindows,
	normalizeSessionCwd,
	escapeShellArgBash,
	escapeShellArgWindows,
	buildWslArgvScript,
	buildWslShellWrapper,
	buildWslTerminalScript,
	wrapCommandForWsl,
	prepareShellCommand,
	buildWslEnv,
	isSameDirectory,
} from "../src/utils/platform";

const WSL_EXE = "C:\\Windows\\System32\\wsl.exe";

function resetPlatform(): void {
	Platform.isWin = false;
	Platform.isMacOS = false;
	Platform.isLinux = false;
	Platform.isDesktopApp = true;
}

beforeEach(resetPlatform);

describe("normalizeSessionCwd", () => {
	it.each([
		["/C:/Work/Vault", "C:\\Work\\Vault"],
		["/c%3A/Work/Vault", "C:\\Work\\Vault"],
		["file:///D:/My%20Vault", "D:\\My Vault"],
		["/d%3a/", "D:\\"],
		["/C:/%E3%81%82", "C:\\\u3042"],
		["/C:/100%2520", "C:\\100%20"],
	])("normalizes %s only once", (raw, expected) => {
		Platform.isWin = true;
		const actual = normalizeSessionCwd(raw, false);
		expect(actual).toBe(expected);
		expect(normalizeSessionCwd(actual, false)).toBe(expected);
	});

	it.each([
		"C:\\Work\\100%20",
		"C:/Work/Vault",
		"\\\\host\\share",
		"/mnt/c/Vault",
		"/home/me",
		"relative",
		"file://host/C:/Work",
		"/C:/bad%ZZ",
		"/C:/%00",
		"/C:/a%2Fb",
		"/C:/a%5Cb",
		"/C:/%2E%2E/dir",
		"file:///C:/Work#part",
		"/C:/Work?key",
	])("preserves %s", (raw) => {
		Platform.isWin = true;
		expect(normalizeSessionCwd(raw, false)).toBe(raw);
	});

	it("leaves other platforms and WSL sessions alone", () => {
		const raw = "/C:/Work/Vault";
		expect(normalizeSessionCwd(raw, false)).toBe(raw);
		Platform.isWin = true;
		expect(normalizeSessionCwd(raw, true)).toBe(raw);
	});
});

describe("convertWindowsPathToWsl", () => {
	it("converts a Windows drive path", () => {
		expect(convertWindowsPathToWsl("C:\\Users\\me")).toBe(
			"/mnt/c/Users/me",
		);
	});
	it("lowercases the drive letter and normalizes slashes", () => {
		expect(convertWindowsPathToWsl("D:/Foo/Bar")).toBe("/mnt/d/Foo/Bar");
	});
	it("is idempotent on already-WSL paths", () => {
		expect(convertWindowsPathToWsl("/mnt/c/x")).toBe("/mnt/c/x");
	});
	it("passes through non-drive paths unchanged", () => {
		expect(convertWindowsPathToWsl("relative/dir")).toBe("relative/dir");
	});
});

describe("convertWslPathToWindows", () => {
	it("converts a /mnt path", () => {
		expect(convertWslPathToWindows("/mnt/c/Users/me")).toBe(
			"C:\\Users\\me",
		);
	});
	it("passes through non-/mnt paths unchanged", () => {
		expect(convertWslPathToWindows("/home/me")).toBe("/home/me");
	});
	it("round-trips with convertWindowsPathToWsl", () => {
		const win = "C:\\Users\\me\\vault";
		expect(convertWslPathToWindows(convertWindowsPathToWsl(win))).toBe(win);
	});
});

describe("escapeShellArgBash", () => {
	it("wraps plain args in single quotes", () => {
		expect(escapeShellArgBash("foo")).toBe("'foo'");
	});
	it("preserves spaces inside quotes", () => {
		expect(escapeShellArgBash("foo bar")).toBe("'foo bar'");
	});
	it("escapes embedded single quotes", () => {
		expect(escapeShellArgBash("it's")).toBe("'it'\\''s'");
	});
});

describe("escapeShellArgWindows", () => {
	it("leaves simple args unquoted", () => {
		expect(escapeShellArgWindows("foo")).toBe("foo");
	});
	it("quotes args with spaces", () => {
		expect(escapeShellArgWindows("foo bar")).toBe('"foo bar"');
	});
	it("doubles percent signs", () => {
		expect(escapeShellArgWindows("%PATH%")).toBe("%%PATH%%");
	});
});

describe("WSL profile loading (#462)", () => {
	const scripts = [
		["agent", buildWslArgvScript()],
		["terminal", buildWslTerminalScript()],
		["lookup", buildWslShellWrapper("which node")],
	] as const;

	for (const [name, script] of scripts) {
		it(name + " checks the profile before sourcing it", () => {
			expect(script).toContain("[ -f ~/.profile ]");
			expect(script).toContain("[ -r ~/.profile ]");
		});

		it.skipIf(!existsSync("/bin/dash")).each([
			["missing", "inherited"],
			["directory", "inherited"],
			["regular", "loaded"],
		])("%s profile with " + name, (kind, expected) => {
			const home = mkdtempSync(join(tmpdir(), "wsl profile "));
			try {
				const profile = join(home, ".profile");
				if (kind === "directory") mkdirSync(profile);
				if (kind === "regular") {
					writeFileSync(profile, "export PROFILE_MARKER=loaded\n");
				}
				// Stand in for the login shell without reading host startup files.
				writeFileSync(
					join(home, "probe-shell"),
					'#!/bin/sh\nprintf "%s" "$PROFILE_MARKER"\n',
					{ mode: 0o700 },
				);
				const result = spawnSync(
					"/bin/dash",
					["-c", script, "sh", "unused"],
					{
						cwd: home,
						env: {
							HOME: home,
							SHELL: "probe-shell",
							PATH: home,
							PROFILE_MARKER: "inherited",
						},
						encoding: "utf8",
						timeout: 5000,
					},
				);
				expect(result.error).toBeUndefined();
				expect(result.status).toBe(0);
				expect(result.stdout).toBe(expected);
			} finally {
				rmSync(home, { recursive: true, force: true });
			}
		});
	}
});

describe("buildWslArgvScript", () => {
	const script = buildWslArgvScript();
	it("runs a login shell so ~/.profile is sourced (env preserved)", () => {
		expect(script).toContain(" -l ");
	});
	it("execs the forwarded argv", () => {
		expect(script).toContain('exec "$@"');
	});
	it("references $SHELL directly with a /bin/sh fallback", () => {
		expect(script).toContain("${SHELL:-/bin/sh}");
		expect(script).toContain("*/fish");
	});
	it("sources ~/.profile (bash -l skips it when ~/.bash_profile exists)", () => {
		expect(script).toContain(". ~/.profile");
	});
	it("fails fast if cd to the working dir fails (no run in wrong dir)", () => {
		expect(script).toContain('cd "$1" || exit');
	});
	it("does not bake in any command/args (pure constant)", () => {
		// Sanity: the script must not contain a placeholder that implies
		// string interpolation of user data.
		expect(script).not.toContain("undefined");
	});
});

describe("wrapCommandForWsl — agent (useArgvExec)", () => {
	it("uses --exec + /bin/sh -c <script>, forwarding command/args as ordered argv", () => {
		const { command, args } = wrapCommandForWsl(
			"/home/u/agent",
			["acp"],
			"C:\\vault",
			undefined,
			undefined,
			true,
		);
		expect(command).toBe(WSL_EXE);
		// header: --exec /bin/sh -c <launcher script>
		expect(args.slice(0, 3)).toEqual(["--exec", "/bin/sh", "-c"]);
		// launcher keeps a login shell so the environment is preserved
		expect(args[3]).toContain(" -l ");
		// and sources ~/.profile (regression guard: bash -l skips it when
		// ~/.bash_profile exists; linuxbrew/nvm/mise/bare-commands need it)
		expect(args[3]).toContain(". ~/.profile");
		// positionals: sh <pathDir> <cwd> <command> <args...> — ORDER matters
		// ("" pathDir must be present so $1..$N line up with the script)
		expect(args.slice(4)).toEqual([
			"sh",
			"",
			"/mnt/c/vault",
			"/home/u/agent",
			"acp",
		]);
	});

	it("keeps a command path with spaces as a single, correctly-positioned argv element", () => {
		const { args } = wrapCommandForWsl(
			"/home/u/my agent",
			[],
			"C:\\vault",
			undefined,
			undefined,
			true,
		);
		expect(args.slice(4)).toEqual([
			"sh",
			"",
			"/mnt/c/vault",
			"/home/u/my agent",
		]);
	});

	it("forwards the additionalPath dir as the first positional (before cwd)", () => {
		const { args } = wrapCommandForWsl(
			"/home/u/agent",
			[],
			"C:\\vault",
			undefined,
			"C:\\node\\bin",
			true,
		);
		expect(args.slice(4)).toEqual([
			"sh",
			"/mnt/c/node/bin",
			"/mnt/c/vault",
			"/home/u/agent",
		]);
	});

	it("passes -d <distribution> before the launcher header", () => {
		const { args } = wrapCommandForWsl(
			"/home/u/agent",
			[],
			"C:\\vault",
			"Ubuntu",
			undefined,
			true,
		);
		expect(args.slice(0, 5)).toEqual([
			"-d",
			"Ubuntu",
			"--exec",
			"/bin/sh",
			"-c",
		]);
		// positionals (index 5 is the launcher script)
		expect(args.slice(6)).toEqual([
			"sh",
			"",
			"/mnt/c/vault",
			"/home/u/agent",
		]);
	});
});

describe("wrapCommandForWsl — terminal (shell string via hybrid)", () => {
	it("uses --exec + login shell, command line as a single positional (pipes preserved)", () => {
		const { command, args } = wrapCommandForWsl(
			"ls -la | grep foo",
			[],
			"C:\\vault",
			undefined,
			undefined,
			false,
		);
		expect(command).toBe(WSL_EXE);
		// header: --exec /bin/sh -c <launcher script>
		expect(args.slice(0, 3)).toEqual(["--exec", "/bin/sh", "-c"]);
		// launcher runs the command line under the user's login shell
		const script = args[3];
		expect(script).toContain(" -l ");
		expect(script).toContain("${SHELL:-/bin/sh}");
		expect(script).toContain('-c "$1"');
		expect(script).toContain(". ~/.profile"); // regression guard

		// positionals: sh <innerCommand> — the command line is ONE intact element
		expect(args).toHaveLength(6);
		expect(args[4]).toBe("sh");
		const innerCommand = args[5];
		expect(innerCommand).toContain("ls -la | grep foo"); // raw pipe preserved
		expect(innerCommand).toContain("cd '/mnt/c/vault'");
	});

	it("includes the PATH export and cd in the command line when additionalPath is set", () => {
		const { args } = wrapCommandForWsl(
			"node x.js",
			[],
			"C:\\v",
			undefined,
			"C:\\node\\bin",
			false,
		);
		const innerCommand = args[args.length - 1];
		expect(innerCommand).toContain('export PATH="/mnt/c/node/bin:$PATH"');
		expect(innerCommand).toContain("node x.js");
	});
});

describe("buildWslTerminalScript", () => {
	const s = buildWslTerminalScript();
	it("runs the command line under the user's login shell via -c", () => {
		expect(s).toContain(" -l ");
		expect(s).toContain('-c "$1"');
		expect(s).toContain("${SHELL:-/bin/sh}");
	});
	it("falls back to /bin/sh for non-POSIX shells", () => {
		expect(s).toContain("*/fish");
	});
	it("sources ~/.profile (bash -l skips it when ~/.bash_profile exists)", () => {
		expect(s).toContain(". ~/.profile");
	});
	it("is a pure constant (no baked-in user data)", () => {
		expect(s).not.toContain("undefined");
	});
});

describe("wrapCommandForWsl — validation", () => {
	it("rejects UNC working directories", () => {
		expect(() => wrapCommandForWsl("/x", [], "\\\\server\\share")).toThrow(
			/UNC/,
		);
	});
	it("rejects invalid distribution names", () => {
		expect(() => wrapCommandForWsl("/x", [], "C:\\v", "bad;name")).toThrow(
			/distribution/i,
		);
	});
});

describe("prepareShellCommand", () => {
	it("WSL agent: wsl.exe via --exec, no shell", () => {
		Platform.isWin = true;
		const r = prepareShellCommand("/home/u/agent", ["acp"], "C:\\vault", {
			wslMode: true,
			alwaysEscape: true,
		});
		expect(r.command).toBe(WSL_EXE);
		expect(r.needsShell).toBe(false);
		expect(r.args).toContain("--exec");
	});

	it("WSL terminal: wsl.exe via --exec + login shell, command line as positional", () => {
		Platform.isWin = true;
		const r = prepareShellCommand("ls | grep x", [], "C:\\vault", {
			wslMode: true,
			alwaysEscape: false,
		});
		expect(r.command).toBe(WSL_EXE);
		expect(r.needsShell).toBe(false);
		expect(r.args.slice(0, 3)).toEqual(["--exec", "/bin/sh", "-c"]);
		// the command line (with the pipe) is the last positional, intact
		expect(r.args[r.args.length - 1]).toContain("ls | grep x");
	});

	it("macOS: wraps in a login shell (-l -c)", () => {
		Platform.isMacOS = true;
		const r = prepareShellCommand("agent", [], "/home/u", {
			wslMode: false,
		});
		expect(r.args[0]).toBe("-l");
		expect(r.args[1]).toBe("-c");
		expect(r.needsShell).toBe(false);
	});

	it("macOS: prepends an absolute command's own directory to PATH", () => {
		Platform.isMacOS = true;
		const r = prepareShellCommand(
			"/Users/u/.local/bin/pi-acp",
			[],
			"/home/u",
			{ wslMode: false },
		);
		expect(r.args[2]).toContain(
			`export PATH='/Users/u/.local/bin':"$PATH";`,
		);
	});

	it("macOS: a root-level command resolves / as its directory", () => {
		Platform.isMacOS = true;
		const r = prepareShellCommand("/pi-acp", [], "/home/u", {
			wslMode: false,
		});
		expect(r.args[2]).toContain(`export PATH='/':"$PATH";`);
	});

	it("macOS: bare command names get no PATH injection", () => {
		Platform.isMacOS = true;
		const r = prepareShellCommand("pi-acp", [], "/home/u", {
			wslMode: false,
		});
		expect(r.args[2]).not.toContain("export PATH");
	});

	it("macOS: combines nodeDir with the command directory", () => {
		Platform.isMacOS = true;
		const r = prepareShellCommand("/opt/agent/bin/agent", [], "/home/u", {
			wslMode: false,
			nodeDir: "/opt/node/bin",
		});
		expect(r.args[2]).toContain(
			`export PATH='/opt/node/bin:/opt/agent/bin':"$PATH";`,
		);
	});

	it("Windows non-WSL: needs cmd.exe shell", () => {
		Platform.isWin = true;
		const r = prepareShellCommand("agent", ["x"], "C:\\vault", {
			wslMode: false,
		});
		expect(r.needsShell).toBe(true);
	});
});

describe("buildWslEnv", () => {
	it("adds a forwarded key with the /u flag", () => {
		const out = buildWslEnv({ FOO: "bar" }, ["FOO"]);
		expect(out.WSLENV).toBe("FOO/u");
	});

	it("skips empty values (never clobbers a profile-set var)", () => {
		const base = { FOO: "" };
		const out = buildWslEnv(base, ["FOO"]);
		expect(out.WSLENV).toBeUndefined();
		expect(out).toBe(base); // unchanged reference when nothing to add
	});

	it("skips undefined values", () => {
		const out = buildWslEnv({}, ["MISSING"]);
		expect(out.WSLENV).toBeUndefined();
	});

	it("skips invalid key names", () => {
		const out = buildWslEnv({ "A:B": "x" }, ["A:B"]);
		expect(out.WSLENV).toBeUndefined();
	});

	it("merges with an existing WSLENV without clobbering", () => {
		const out = buildWslEnv({ FOO: "bar", WSLENV: "EXISTING/p" }, ["FOO"]);
		expect(out.WSLENV).toBe("EXISTING/p:FOO/u");
	});

	it("does not duplicate an already-listed key", () => {
		const out = buildWslEnv({ FOO: "bar", WSLENV: "FOO/p" }, ["FOO"]);
		expect(out.WSLENV).toBe("FOO/p");
	});

	it("does not mutate the input env", () => {
		const base: NodeJS.ProcessEnv = { FOO: "bar" };
		buildWslEnv(base, ["FOO"]);
		expect(base.WSLENV).toBeUndefined();
	});

	it("does not throw when WSLENV is present but not a string (defensive)", () => {
		const base = {
			FOO: "bar",
			WSLENV: 123 as unknown as string,
		};
		expect(() => buildWslEnv(base, ["FOO"])).not.toThrow();
		expect(buildWslEnv(base, ["FOO"]).WSLENV).toBe("FOO/u");
	});
});

describe("isSameDirectory", () => {
	it("treats equivalent WSL and Windows paths as the same", () => {
		expect(isSameDirectory("/mnt/c/x", "C:\\x")).toBe(true);
	});
	it("ignores trailing slashes", () => {
		expect(isSameDirectory("/mnt/c/x/", "/mnt/c/x")).toBe(true);
	});
	it("is case-insensitive on Windows", () => {
		Platform.isWin = true;
		expect(isSameDirectory("C:\\Foo", "C:\\foo")).toBe(true);
	});
	it("is case-sensitive off Windows", () => {
		Platform.isWin = false;
		expect(isSameDirectory("/mnt/c/Foo", "/mnt/c/foo")).toBe(false);
	});
});
