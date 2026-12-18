/**
 * pi-powershell-mini — minimal PowerShell ergonomics for the pi coding agent.
 *
 * Four fixes for the built-in `powershell` tool, no tool replacement, plus
 * one fix for the input editor (drive-letter path completion):
 *
 *   session_start — swap `bash` for the built-in `powershell` tool (unless the
 *                   user explicitly picked tools), then probe the machine for
 *                   PowerShell 7 and Microsoft.Coreutils and warn with a winget
 *                   hint when either is missing. Result cached for 24 h. When
 *                   everything is in place, add the `🟦 pwsh` footer status.
 *   session_start — register an autocomplete wrapper (see drive-autocomplete.ts)
 *                   so Windows drive-letter paths (`C:/…`, `D:/…`) complete on Tab.
 *   tool_call     — prepend a one-line preamble (English messages, no ANSI) and
 *                   apply the configured default timeout when the model omits
 *                   one, remembering that the value was injected.
 *   tool_result   — strip escape sequences, correct the line numbers that pi's
 *                   own preamble shifts, optionally compact error blocks,
 *                   annotate a timeout that the injected default caused, and
 *                   rescue parse errors (which pi otherwise reports as silence).
 *
 *   /psmini <status|term|profile|profile-fix|format|timeout|swap|culture|preflight>
 *                   — one-token subcommands; subcommands that need a value open a
 *                     picker. Bare `/psmini` prints usage. `term` (and the
 *                     ctrl+alt+t shortcut) splits a PowerShell pane next to pi
 *                     in Windows Terminal at the session cwd, or opens a new
 *                     console window there when pi is not inside WT. The pane
 *                     is fire-and-forget: close it with `exit` or Ctrl+Shift+W.
 *                     `profile` reports whether the pwsh 7 profile has the two
 *                     tunings (folder tinting, Ctrl+D binding); `profile-fix`
 *                     appends the missing ones, and a startup warning fires
 *                     while any is missing.
 *
 * Config: ~/.pi/agent/powershell-mini.json, read on every call.
 */
import {
	getPowerShellConfig,
	isPowerShellToolResult,
	isToolCallEventType,
	type ExtensionAPI,
	type ExtensionCommandContext,
	type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { createDriveAutocompleteProvider } from "./drive-autocomplete";
import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

// ── Tunables ────────────────────────────────────────────────────────────
const AGENT_DIR = join(homedir(), ".pi", "agent");
const CONFIG_PATH = join(AGENT_DIR, "powershell-mini.json");
/** pi prepends `[Console]::OutputEncoding=…` as one line; we prepend one more. */
const PI_PREAMBLE_LINES = 1;
const PROBE_TIMEOUT_MS = 20_000;
const STATUS_NOTE = "Command timed out after";
/**
 * Footer status. The footer sorts extension statuses by KEY (localeCompare), not
 * by the order extensions set them, so the key is what puts this first:
 * "a-pwsh" < "pi-permission-system" < "pps-tps" < "z-proxy" < "zz-guard".
 * The glyph (U+1F7E6) is RGI_Emoji, so pi measures it as 2 cells and the
 * terminal draws 2 — see the FE0F notes in pi-pps-tps-mini / pi-guard-mini.
 */
const STATUS_KEY = "a-pwsh";
const STATUS_TEXT = "🟦 pwsh";
const TERM_SHORTCUT = "ctrl+alt+t";
/** Bumped when the probe's output shape changes; older caches are re-probed once. */
const PREFLIGHT_VERSION = 3;

/** One-token subcommands. Values are picked from a list, never typed as a second token. */
const SUBCOMMANDS = [
	{ value: "status", label: "status", description: "Current settings and preflight" },
	{ value: "term", label: "term", description: "PowerShell pane next to pi at the session cwd (ctrl+alt+t)" },
	{ value: "profile", label: "profile", description: "PowerShell profile paths and PS 7 tunings" },
	{ value: "profile-fix", label: "profile-fix", description: "Append the missing tunings to the profile" },
	{ value: "format", label: "format", description: "Error-block rendering: clean, compact or native" },
	{ value: "timeout", label: "timeout", description: "Default timeout injected when the model omits one" },
	{ value: "swap", label: "swap", description: "Replace the bash tool with the powershell tool" },
	{ value: "culture", label: "culture", description: "CurrentUICulture for pwsh's own messages" },
	{ value: "preflight", label: "preflight", description: "Re-probe pwsh 7 and Microsoft.Coreutils now" },
];

const USAGE = [
	"usage: /psmini <subcommand>",
	"  status       — current settings and preflight",
	"  term         — PowerShell pane next to pi at the session cwd (ctrl+alt+t)",
	"  profile      — PowerShell profile paths and PS 7 tunings",
	"  profile-fix  — append missing tunings to the profile",
	"  format       — error-block rendering (pick from a list)",
	"  timeout      — default injected timeout (typed value, 0 = off)",
	"  swap         — bash → powershell tool replacement (pick from a list)",
	"  culture      — pwsh message culture (typed value, e.g. en-US)",
	"  preflight    — re-probe pwsh 7 and Microsoft.Coreutils",
].join("\n");

interface ProfileTuning {
	label: string;
	/** true when any non-comment line of a profile file already sets this */
	detect: (lines: string[]) => boolean;
	/** appended verbatim by /psmini profile-fix */
	block: string;
}

const PROFILE_TUNINGS: ProfileTuning[] = [
	{
		label: "folder tinting",
		detect: (lines) => lines.some((line) => /\$PSStyle\s*\.\s*FileInfo\s*\.\s*Directory\s*=/i.test(line)),
		block: [
			"# pi-powershell-mini: PS 7 draws folders with a block ANSI-blue background; use foreground blue instead",
			"$PSStyle.FileInfo.Directory = $PSStyle.Foreground.Blue",
		].join("\n"),
	},
	{
		label: "Ctrl+D binding",
		detect: (lines) => lines.some((line) => /ctrl\s*\+\s*d/i.test(line) && /DeleteCharOrExit/i.test(line)),
		block: [
			"# pi-powershell-mini: Ctrl+D exits on an empty line (unbound in PSReadLine's Windows edit mode)",
			"Set-PSReadLineKeyHandler -Chord Ctrl+d -Function DeleteCharOrExit",
		].join("\n"),
	},
];

/** Profile lines without blanks and comment-only lines, so a commented-out tuning does not count. */
function codeLines(text: string): string[] {
	return text
		.replace(/\r\n/g, "\n")
		.split("\n")
		.map((line) => line.trim())
		.filter((line) => line !== "" && !line.startsWith("#"));
}

type Format = "clean" | "compact" | "native";

// ── Config ──────────────────────────────────────────────────────────────
interface Preflight {
	/** probe-shape version; a cache without it predates a probe change */
	v?: number;
	/** epoch ms of the probe */
	at: number;
	shell: string;
	major: number;
	/** what proved coreutils is installed (ls.exe, else the registry InstallLocation), null if missing */
	coreutils: string | null;
	/** resolved pwsh 7 profiles: CurrentUserAllHosts and CurrentUserCurrentHost (paths only; the files may not exist) */
	allHostsProfile?: string;
	currentHostProfile?: string;
}

interface PsMiniConfig {
	format?: Format;
	/** injected when the model passes no timeout; 0 disables the injection */
	timeoutSeconds?: number;
	timeoutNote?: boolean;
	swapTools?: boolean;
	/** hours a preflight result stays valid; <= 0 disables the probe */
	preflightHours?: number;
	culture?: string;
	parseRescue?: boolean;
	preflight?: Preflight;
}

const DEFAULTS = {
	format: "clean" as Format,
	timeoutSeconds: 120,
	timeoutNote: true,
	swapTools: true,
	preflightHours: 24,
	culture: "en-US",
	parseRescue: true,
};

async function readConfig(): Promise<PsMiniConfig> {
	try {
		return JSON.parse(await readFile(CONFIG_PATH, "utf8")) as PsMiniConfig;
	} catch {
		return {};
	}
}

async function writeConfig(patch: Partial<PsMiniConfig>): Promise<void> {
	const merged = { ...(await readConfig()), ...patch };
	await mkdir(AGENT_DIR, { recursive: true });
	await writeFile(CONFIG_PATH, JSON.stringify(merged, null, "\t") + "\n", "utf8");
}

const CULTURE_RE = /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/;

function cultureOf(config: PsMiniConfig): string {
	const culture = config.culture ?? DEFAULTS.culture;
	return CULTURE_RE.test(culture) ? culture : DEFAULTS.culture;
}

function formatOf(config: PsMiniConfig): Format {
	return config.format === "compact" || config.format === "native" ? config.format : "clean";
}

function timeoutSecondsOf(config: PsMiniConfig): number {
	const value = config.timeoutSeconds;
	if (value === 0) return 0;
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : DEFAULTS.timeoutSeconds;
}

// ── Preamble ────────────────────────────────────────────────────────────
/** One line, so the error-output line offset stays a known constant (2). */
function preambleLine(culture: string): string {
	return `$PSStyle.OutputRendering='PlainText';[System.Threading.Thread]::CurrentThread.CurrentUICulture='${culture}'`;
}

const PREAMBLE_MARKER = "[System.Threading.Thread]::CurrentThread.CurrentUICulture";

/** Split a (mutated) command into the script the model wrote and its offset. */
function splitCommand(command: string, culture: string): { script: string; offset: number } {
	const normalized = command.replace(/\r\n/g, "\n");
	const lines = normalized.split("\n");
	const ours = lines[0]?.includes(PREAMBLE_MARKER) && lines[0].includes(preambleLine(culture)) ? 1 : 0;
	return { script: ours ? lines.slice(1).join("\n") : normalized, offset: PI_PREAMBLE_LINES + ours };
}

// ── Output cleaning ─────────────────────────────────────────────────────
const ANSI_RE = /\u001B\[[0-9;?:]*[ -/]*[@-~]|\u001B\][^\u0007]*(?:\u0007|\u001B\\)/g;
const NUMBERED = /^(\s*)(\d+)( \|)(?: |$)/;
const NUMBER_TOKEN = /^(\s*)(\d+)( \|)/;
const PLAIN = /^(\s*)\|(?: |$)/;
const DECORATION = /^[~^ ]+$/;

function stripAnsi(text: string): string {
	return text.replace(ANSI_RE, "");
}

/**
 * Rewrite error blocks. Line numbers in PowerShell's `Line |` frames are absolute
 * positions in the `-Command` string, so both pi's preamble and ours shift them.
 * Numbers are corrected only when the echoed source line matches the model's own
 * script — file and module errors carry their own numbering and must be left alone.
 */
function formatResult(text: string, script: string | undefined, offset: number, format: Format): string {
	const scriptLines = script?.replace(/\r\n/g, "\n").split("\n");
	const lines = text.split("\n");
	const out: string[] = [];

	for (let i = 0; i < lines.length; i += 1) {
		const line = lines[i]!;
		if (line !== "Line |") {
			out.push(line);
			continue;
		}

		const header = out.length > 0 ? out[out.length - 1]! : "";
		const headerMatch = /^(\S[^:]*):(\s*)(.*)$/.exec(header);
		const name = headerMatch ? headerMatch[1]! : "";
		// `Get-Item: C:\p\x.ps1:2` — a file error. Its numbers belong to the file.
		const suffix = headerMatch ? headerMatch[3]!.trim() : "";

		const body: string[] = [];
		let j = i + 1;
		while (j < lines.length) {
			const candidate = lines[j]!;
			if (NUMBERED.test(candidate) || PLAIN.test(candidate)) {
				body.push(candidate);
				j += 1;
				continue;
			}
			break;
		}
		if (body.length === 0) {
			out.push(line);
			continue;
		}
		i = j - 1;

		let numberedAt = -1;
		let digits = "";
		let source = "";
		const messages: string[] = [];
		for (let k = 0; k < body.length; k += 1) {
			const entry = body[k]!;
			const numbered = NUMBERED.exec(entry);
			if (numbered && numberedAt === -1) {
				numberedAt = k;
				digits = numbered[2]!;
				source = entry.replace(NUMBERED, "").trim();
				continue;
			}
			const plain = PLAIN.exec(entry);
			const payload = plain ? entry.replace(PLAIN, "") : "";
			if (payload && DECORATION.test(payload)) continue;
			if (payload.trim()) messages.push(payload.trim());
		}

		const original = numberedAt >= 0 ? Number(digits) : NaN;
		let corrected: number | undefined;
		if (Number.isFinite(original) && suffix === "" && scriptLines && original - offset >= 1) {
			const expected = scriptLines[original - offset - 1];
			if (expected !== undefined && matchesSource(expected, source)) corrected = original - offset;
		}

		if (format === "compact" && name) {
			out.pop(); // the header line becomes part of the single compact line
			const where = suffix
				? suffix.replace(/^.*[\\/]/, "")
				: corrected !== undefined
					? `line ${corrected}`
					: `pwsh line ${original}`;
			out.push(`${name} @${where}: ${messages.join(" ").trim() || "(error)"}`);
			continue;
		}

		if (format !== "native" && corrected !== undefined && numberedAt >= 0) {
			body[numberedAt] = body[numberedAt]!.replace(
				NUMBER_TOKEN,
				(_match, pad: string, width: string, tail: string) => pad + String(corrected).padStart(width.length) + tail,
			);
		}
		out.push(line, ...body);
	}

	return out.join("\n");
}

/** pwsh truncates long source lines with ` …`, so compare the visible prefix. */
function matchesSource(expected: string, echoed: string): boolean {
	const want = expected.trim();
	const got = echoed.trim().replace(/\s*(?:…|\.\.\.)$/, "").trim();
	return want === got || (got.length > 0 && want.startsWith(got));
}

/** Tell the model that the timeout it never passed was ours. */
function annotateInjectedTimeout(text: string, injected: number): string {
	const pattern = /Command timed out after ([\d.]+) seconds\s*$/;
	return text.replace(pattern, (match, seconds: string) =>
		Number(seconds) === injected
			? `${match} (default timeout applied — none was passed; rerun with an explicit timeout if it needs longer)`
			: match,
	);
}

const STATUS_LINE =
	/\n*(?:Command (?:exited with code -?\d+|timed out after [\d.]+ seconds|aborted|terminated without an exit code))\s*$/;

/** True when the only content left is pi's own status line (plus its empty-output placeholder). */
function isStatusOnly(text: string): boolean {
	const residual = text.replace(STATUS_LINE, "").trim().toLowerCase();
	return residual === "" || residual === "(no output)";
}

// ── External terminal ───────────────────────────────────────────────────
interface LaunchResult {
	ok: boolean;
	message: string;
}

/**
 * Fire-and-forget launch: the child outlives pi. A launcher that neither errors
 * nor reports exit within 2 s is assumed to have started (wt.exe hands off to
 * the already-running terminal and returns at once). `windowsHide` must stay
 * off for the new-window fallback — it would hide the very window we open.
 */
function spawnDetached(
	command: string,
	args: string[],
	options: { cwd?: string; hide?: boolean } = {},
): Promise<LaunchResult> {
	return new Promise((resolve) => {
		const child = spawn(command, args, {
			cwd: options.cwd,
			detached: true,
			stdio: "ignore",
			windowsHide: options.hide ?? false,
		});
		let settled = false;
		const finish = (result: LaunchResult) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			resolve(result);
		};
		const timer = setTimeout(() => finish({ ok: true, message: "" }), 2_000);
		child.on("error", (error) => finish({ ok: false, message: error.message }));
		child.on("close", () => finish({ ok: true, message: "" }));
		child.unref();
	});
}

/** `wt.exe` is a WindowsApps execution alias; spawn it by full path when present. */
function wtPath(): string {
	const localAppData = process.env.LOCALAPPDATA;
	const alias = localAppData ? join(localAppData, "Microsoft", "WindowsApps", "wt.exe") : undefined;
	return alias && existsSync(alias) ? alias : "wt.exe";
}

/**
 * Inside Windows Terminal (WT_SESSION set) → vertical split (panes side-by-side)
 * of the active tab, so pi stays visible beside a PowerShell at the session cwd.
 * `-w 0` targets the most recently used window: a detached wt.exe without it
 * would open a new window instead of splitting the one running pi.
 * Anywhere else → a new console window running PowerShell at the same directory.
 * The shell is the resolved pwsh (no `-NoProfile`, so the pane behaves like a
 * normal interactive shell: prompt, aliases, PSReadLine).
 */
async function openPowerShellTerminal(cwd: string): Promise<LaunchResult> {
	if (process.platform !== "win32") return { ok: false, message: "Windows only" };
	const { shell } = getPowerShellConfig();

	if (process.env.WT_SESSION) {
		const launch = await spawnDetached(wtPath(), ["-w", "0", "split-pane", "-V", "-d", cwd, shell], { hide: true });
		return launch.ok
			? { ok: true, message: `pwsh pane at ${cwd}` }
			: { ok: false, message: `could not split a pane: ${launch.message}` };
	}

	const launch = await spawnDetached(shell, [], { cwd });
	return launch.ok
		? { ok: true, message: `pwsh window at ${cwd}` }
		: { ok: false, message: `could not open a window: ${launch.message}` };
}

async function notifyTerminal(ctx: ExtensionContext): Promise<void> {
	const result = await openPowerShellTerminal(ctx.cwd);
	ctx.ui.notify(`pi-powershell-mini: ${result.message}`, result.ok ? "info" : "warning");
}

// ── Child processes ─────────────────────────────────────────────────────
function runCommand(command: string, args: string[], timeoutMs: number): Promise<{ code: number; out: string }> {
	return new Promise((resolve) => {
		execFile(command, args, { encoding: "utf8", windowsHide: true, timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 }, (error, stdout, stderr) => {
			const code = error && typeof (error as { code?: unknown }).code === "number" ? (error as { code: number }).code : error ? -1 : 0;
			resolve({ code, out: `${stdout ?? ""}${stderr ?? ""}` });
		});
	});
}

/**
 * Parse errors abort the whole `-Command` before anything runs, so they cannot be
 * caught inline; pwsh then prints them to a stream pi never reads, and the model
 * sees "exit 1" with no output. Re-parse the model's script in a separate process
 * (passed as base64 to dodge every quoting rule) and surface the message.
 */
async function rescueParseError(script: string, culture: string): Promise<string | undefined> {
	const { shell, args } = getPowerShellConfig();
	const encoded = Buffer.from(script, "utf8").toString("base64");
	const probe = [
		preambleLine(culture),
		`$t = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encoded}'))`,
		"try { [void][scriptblock]::Create($t) } catch { $e = $_.Exception.InnerException; if (-not $e) { $e = $_.Exception }; [Console]::Error.WriteLine($e.Message); exit 1 }",
	].join("\n");
	const { out } = await runCommand(shell, [...args, probe], PROBE_TIMEOUT_MS);
	return out.trim() || undefined;
}

async function preflightNow(culture: string): Promise<Preflight> {
	const { shell, args } = getPowerShellConfig();
	const probe = [
		preambleLine(culture),
		// Registry first: instant, and it still finds an install whose bin/ is not on
		// PATH (where Get-Command would report a false "missing"). PATH second.
		"$k = 'HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*','HKLM:\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*','HKCU:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*'",
		"$r = (Get-ItemProperty $k -ErrorAction Ignore | Where-Object { $_.DisplayName -like '*coreutils*' } | Select-Object -First 1).InstallLocation",
		'"$($PSVersionTable.PSVersion.Major)|$((Get-Command ls.exe -ErrorAction Ignore).Source)|$((Get-Command grep.exe -ErrorAction Ignore).Source)|$r|$($PROFILE.CurrentUserAllHosts)|$($PROFILE)"',
	].join("\n");
	const { out } = await runCommand(shell, [...args, probe], PROBE_TIMEOUT_MS);
	const [major, ls, grep, registry, allHosts, currentHost] = out.trim().split("|");
	// Both ls.exe and grep.exe must come from a coreutils directory: a stray ls.exe
	// (git, MSYS) is not the package we want the model to reach for.
	const onPath = [ls, grep].every((path) => !!path && path.toLowerCase().includes("coreutils")) ? ls! : null;
	return {
		v: PREFLIGHT_VERSION,
		at: Date.now(),
		shell,
		major: Number(major) || 0,
		coreutils: onPath ?? (registry?.trim() || null),
		allHostsProfile: allHosts?.trim() || undefined,
		currentHostProfile: currentHost?.trim() || undefined,
	};
}

/**
 * Footer text for "good mode": Windows, the powershell tool actually active, and
 * both prerequisites present. Anything else shows nothing at all.
 */
function statusTextFor(preflight: Preflight | undefined, activeTools: readonly string[]): string | undefined {
	if (process.platform !== "win32" || !preflight) return undefined;
	if (preflight.major < 7 || !preflight.coreutils) return undefined;
	return activeTools.includes("powershell") ? STATUS_TEXT : undefined;
}

function problemsOf(preflight: Preflight): string[] {
	const problems: string[] = [];
	if (preflight.major < 7) {
		problems.push(
			`PowerShell 7 required (found ${preflight.shell}${preflight.major ? ` v${preflight.major}` : ""}) — winget install --id Microsoft.PowerShell`,
		);
	}
	if (!preflight.coreutils) {
		problems.push("Microsoft.Coreutils not found (ls.exe/grep.exe) — winget install --id Microsoft.Coreutils");
	}
	return problems;
}

function ageLabel(at: number): string {
	const minutes = Math.round((Date.now() - at) / 60_000);
	if (minutes < 1) return "just now";
	if (minutes < 120) return `${minutes} min ago`;
	return `${Math.round(minutes / 60)} h ago`;
}

// ── Profile tunings ─────────────────────────────────────────────────────
interface ProfilePaths {
	allHosts?: string;
	currentHost?: string;
}

/** Live probe: ask pwsh where its profiles live (never guess a Documents path). */
async function resolveProfiles(culture: string): Promise<ProfilePaths> {
	const { shell, args } = getPowerShellConfig();
	const probe = [preambleLine(culture), '"$($PROFILE.CurrentUserAllHosts)|$($PROFILE)"'].join("\n");
	const { out } = await runCommand(shell, [...args, probe], PROBE_TIMEOUT_MS);
	const [allHosts, currentHost] = out.trim().split("|");
	return { allHosts: allHosts?.trim() || undefined, currentHost: currentHost?.trim() || undefined };
}

async function readProfile(path: string | undefined): Promise<string> {
	if (!path) return "";
	try {
		return await readFile(path, "utf8");
	} catch {
		return "";
	}
}

/** Tunings absent from every profile file that exists. */
async function missingTunings(paths: ProfilePaths): Promise<ProfileTuning[]> {
	const texts = await Promise.all([readProfile(paths.allHosts), readProfile(paths.currentHost)]);
	const lines = texts.flatMap(codeLines);
	return PROFILE_TUNINGS.filter((tuning) => !tuning.detect(lines));
}

async function profileReport(paths: ProfilePaths): Promise<{ text: string; missing: ProfileTuning[] }> {
	const missing = await missingTunings(paths);
	const where = (path: string | undefined) =>
		path ? `${path} ${existsSync(path) ? "(exists)" : "(missing)"}` : "(not resolved)";
	const text = [
		`all hosts:    ${where(paths.allHosts)}`,
		`current host: ${where(paths.currentHost)}`,
		...PROFILE_TUNINGS.map((tuning) => `${tuning.label}: ${missing.includes(tuning) ? "missing" : "ok"}`),
		missing.length > 0 ? "fix: /psmini profile-fix" : "",
	]
		.filter((line) => line !== "")
		.join("\n");
	return { text, missing };
}

/** Append only the missing tunings to $PROFILE.CurrentUserAllHosts; existing lines are never rewritten. */
async function applyProfileFix(paths: ProfilePaths): Promise<string> {
	if (!paths.allHosts) return "could not resolve $PROFILE.CurrentUserAllHosts";
	const missing = await missingTunings(paths);
	if (missing.length === 0) return `nothing to do — both tunings are already in the profile\n${paths.allHosts}`;
	const existing = await readProfile(paths.allHosts);
	const sep = existing === "" ? "" : existing.endsWith("\n") ? "\n" : "\n\n";
	const appended = `${sep}${missing.map((tuning) => tuning.block).join("\n\n")}\n`;
	await mkdir(dirname(paths.allHosts), { recursive: true });
	await writeFile(paths.allHosts, `${existing}${appended}`, "utf8");
	return `appended ${missing.map((tuning) => tuning.label).join(", ")} to ${paths.allHosts}`;
}

/** Notify in TUI/RPC; in print mode ui.notify is a no-op, so fall back to stdout/stderr. */
function emit(ctx: ExtensionCommandContext, message: string, type: "info" | "warning" | "error" = "info"): void {
	if (ctx.hasUI) ctx.ui.notify(message, type);
	else if (type === "error") console.error(message);
	else console.log(message);
}

// ── Extension ───────────────────────────────────────────────────────────
export default function (pi: ExtensionAPI) {
	/** toolCallId → default timeout we injected for it, so the note is truthful. */
	const injected = new Map<string, number>();

	pi.on("session_start", async (_event, ctx) => {
		if (process.platform !== "win32") return;
		// Drive-letter path completion — the built-in provider cannot handle C:/… tokens.
		ctx.ui.addAutocompleteProvider(createDriveAutocompleteProvider);

		injected.clear();
		const config = await readConfig();

		if (config.swapTools ?? DEFAULTS.swapTools) {
			const active = pi.getActiveTools();
			// Leaving `bash` active but adding `powershell` only halves the problem:
			// the model would keep reaching for bash. Respect an explicit `--tools`.
			if (active.includes("bash") && !active.includes("powershell")) {
				pi.setActiveTools([...active.filter((name) => name !== "bash"), "powershell"]);
				ctx.ui.notify("pi-powershell-mini: bash tool replaced by the built-in powershell tool", "info");
			}
		}

		const hours = config.preflightHours ?? DEFAULTS.preflightHours;
		if (hours <= 0) {
			// No probe, no evidence: the status would be a guess, so keep it off.
			ctx.ui.setStatus(STATUS_KEY, undefined);
			return;
		}
		const cached = config.preflight;
		const fresh =
			cached !== undefined &&
			(cached.v ?? 0) >= PREFLIGHT_VERSION &&
			Date.now() - cached.at < hours * 3_600_000;
		const preflight = fresh ? cached : await preflightNow(cultureOf(config));
		if (!fresh) await writeConfig({ preflight });
		ctx.ui.setStatus(STATUS_KEY, statusTextFor(preflight, pi.getActiveTools()));
		const problems = problemsOf(preflight);
		if (problems.length > 0) ctx.ui.notify(`pi-powershell-mini: ${problems.join(" · ")}`, "warning");

		const report = await profileReport({ allHosts: preflight.allHostsProfile, currentHost: preflight.currentHostProfile });
		if (report.missing.length > 0) {
			ctx.ui.notify(
				`pi-powershell-mini: PowerShell profile is missing ${report.missing.map((tuning) => tuning.label).join(", ")} → /psmini profile-fix`,
				"warning",
			);
		}
	});

	pi.on("tool_call", async (event) => {
		if (!isToolCallEventType("powershell", event)) return;
		const config = await readConfig();
		const culture = cultureOf(config);

		const preamble = preambleLine(culture);
		if (!event.input.command.split("\n")[0]?.includes(PREAMBLE_MARKER)) {
			event.input.command = `${preamble}\n${event.input.command}`;
		}

		if (event.input.timeout === undefined || event.input.timeout === null) {
			const seconds = timeoutSecondsOf(config);
			if (seconds > 0) {
				event.input.timeout = seconds;
				injected.set(event.toolCallId, seconds);
			}
		}
	});

	pi.on("tool_result", async (event) => {
		if (!isPowerShellToolResult(event)) return;
		const config = await readConfig();
		const culture = cultureOf(config);
		const format = formatOf(config);
		const injectedSeconds = injected.get(event.toolCallId);
		if (injectedSeconds !== undefined) injected.delete(event.toolCallId);

		const command = typeof event.input.command === "string" ? event.input.command : undefined;
		const { script, offset } = command ? splitCommand(command, culture) : { script: undefined, offset: PI_PREAMBLE_LINES + 1 };

		let lastText = -1;
		event.content.forEach((part, index) => {
			if (part.type === "text") lastText = index;
		});

		const content = event.content.map((part, index) => {
			if (part.type !== "text") return part;
			let text = formatResult(stripAnsi(part.text.replace(/\r\n/g, "\n")), script, offset, format);
			if (index === lastText && injectedSeconds !== undefined && (config.timeoutNote ?? DEFAULTS.timeoutNote)) {
				text = annotateInjectedTimeout(text, injectedSeconds);
			}
			return text === part.text ? part : { ...part, text };
		});

		const joined = content
			.filter((part) => part.type === "text")
			.map((part) => (part as { text: string }).text)
			.join("");
		if ((config.parseRescue ?? DEFAULTS.parseRescue) && event.isError && script && isStatusOnly(joined)) {
			const rescued = await rescueParseError(script, culture);
			if (rescued) {
				const target = lastText >= 0 ? content[lastText] as { type: "text"; text: string } : undefined;
				if (target) content[lastText] = { ...target, text: `${rescued}\n\n${target.text.replace(/^\(no output\)\n+/, "")}` };
				else content.push({ type: "text", text: rescued });
			}
		}

		const changed = content.some((part, index) => part !== event.content[index]);
		if (!changed) return;
		// Keep structured content: programmatic callers get the unformatted text.
		return { content, structuredContent: event.structuredContent };
	});

	if (process.platform === "win32") {
		pi.registerShortcut(TERM_SHORTCUT, {
			description: "Open a PowerShell pane at the current directory",
			handler: notifyTerminal,
		});
	}

	pi.registerCommand("psmini", {
		description: "PowerShell ergonomics (status, term, profile, profile-fix, format, timeout, swap, culture, preflight)",
		getArgumentCompletions: (argumentText) => {
			const text = argumentText.trimStart().toLowerCase();
			// One token only: value choices are picked from a list, never typed, so
			// nothing is offered after the subcommand name.
			if (text.includes(" ")) return null;
			const matches = SUBCOMMANDS.filter((subcommand) => subcommand.value.startsWith(text));
			return matches.length > 0 ? matches : SUBCOMMANDS;
		},
		handler: async (args, ctx) => {
			const [sub, extra] = args.trim().toLowerCase().split(/\s+/).filter(Boolean);
			const config = await readConfig();

			if (!sub) {
				emit(ctx, USAGE, "info");
				return;
			}
			if (extra !== undefined) {
				emit(ctx, `unexpected argument "${extra}" — value subcommands open a picker\n${USAGE}`, "error");
				return;
			}

			switch (sub) {
				case "status": {
					const preflight = config.preflight;
					const lines = [
						`format: ${formatOf(config)} · timeout: ${timeoutSecondsOf(config) || "off"}${timeoutSecondsOf(config) ? " s (injected when omitted)" : ""} · swap: ${config.swapTools ?? DEFAULTS.swapTools ? "on" : "off"} · rescue: ${config.parseRescue ?? DEFAULTS.parseRescue ? "on" : "off"} · culture: ${cultureOf(config)}`,
						preflight
							? `preflight: pwsh ${preflight.major || "?"} · coreutils ${preflight.coreutils ? "ok" : "missing"} (${ageLabel(preflight.at)})`
							: "preflight: not run yet",
					];
					const problems = preflight ? problemsOf(preflight) : [];
					emit(ctx, lines.join("\n"), problems.length > 0 ? "warning" : "info");
					return;
				}
				case "term": {
					await notifyTerminal(ctx);
					return;
				}
				case "profile": {
					const paths = await resolveProfiles(cultureOf(config));
					const report = await profileReport(paths);
					emit(ctx, `PowerShell profile\n${report.text}`, report.missing.length > 0 ? "warning" : "info");
					return;
				}
				case "profile-fix": {
					const paths = await resolveProfiles(cultureOf(config));
					emit(ctx, await applyProfileFix(paths), "info");
					return;
				}
				case "format": {
					if (!ctx.hasUI) {
						emit(ctx, `format: ${formatOf(config)} (clean|compact|native; set format in the config file without a UI)`, "info");
						return;
					}
					const choice = await ctx.ui.select(`Error-block format (now: ${formatOf(config)})`, ["clean", "compact", "native"]);
					if (!choice) return;
					await writeConfig({ format: choice as Format });
					emit(ctx, `format set to ${choice}`, "info");
					return;
				}
				case "timeout": {
					if (!ctx.hasUI) {
						emit(ctx, `timeout: ${timeoutSecondsOf(config) || "off"} (set timeoutSeconds in the config file without a UI)`, "info");
						return;
					}
					const typed = (await ctx.ui.input("Default timeout in seconds (0 = off)", String(timeoutSecondsOf(config) || "off")))?.trim();
					if (!typed) return;
					if (typed === "off" || typed === "0") {
						await writeConfig({ timeoutSeconds: 0 });
						emit(ctx, "default timeout injection disabled", "warning");
						return;
					}
					const seconds = Number(typed);
					if (!Number.isFinite(seconds) || seconds <= 0) {
						emit(ctx, `"${typed}" is not a positive number of seconds`, "error");
						return;
					}
					await writeConfig({ timeoutSeconds: Math.floor(seconds) });
					emit(ctx, `default timeout set to ${Math.floor(seconds)} s`, "info");
					return;
				}
				case "swap": {
					const now = config.swapTools ?? DEFAULTS.swapTools;
					if (!ctx.hasUI) {
						emit(ctx, `swap: ${now ? "on" : "off"} (set swapTools in the config file without a UI)`, "info");
						return;
					}
					const choice = await ctx.ui.select(`Replace the bash tool with powershell (now: ${now ? "on" : "off"})`, ["on", "off"]);
					if (!choice) return;
					await writeConfig({ swapTools: choice === "on" });
					emit(ctx, `tool swap ${choice} (applies at next session start)`, "info");
					return;
				}
				case "culture": {
					if (!ctx.hasUI) {
						emit(ctx, `culture: ${cultureOf(config)} (set culture in the config file without a UI)`, "info");
						return;
					}
					const typed = (await ctx.ui.input("pwsh message culture (BCP-47)", cultureOf(config)))?.trim();
					if (!typed) return;
					if (!CULTURE_RE.test(typed)) {
						emit(ctx, `"${typed}" is not a BCP-47 tag like en-US`, "error");
						return;
					}
					await writeConfig({ culture: typed });
					emit(ctx, `culture set to ${typed}`, "info");
					return;
				}
				case "preflight": {
					const preflight = await preflightNow(cultureOf(config));
					await writeConfig({ preflight });
					// A re-probe can flip good mode either way, so refresh the footer too.
					ctx.ui.setStatus(STATUS_KEY, statusTextFor(preflight, pi.getActiveTools()));
					const problems = problemsOf(preflight);
					emit(
						ctx,
						`pwsh ${preflight.major || "?"} at ${preflight.shell} · coreutils ${preflight.coreutils ? "ok" : "missing"}${problems.length > 0 ? `\n${problems.join("\n")}` : ""}`,
						problems.length > 0 ? "warning" : "info",
					);
					return;
				}
				default:
					emit(ctx, `Unknown subcommand "${sub}"\n${USAGE}`, "error");
			}
		},
	});
}
