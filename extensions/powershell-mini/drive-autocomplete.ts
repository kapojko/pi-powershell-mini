/**
 * Drive-letter path completion for Windows (`C:/…`, `D:/…`, `S:/…`).
 *
 * The built-in `CombinedAutocompleteProvider` (pi-tui) handles relative paths,
 * `~/…` and `/…` only. A drive-letter token fails its absolute-path check —
 * it starts with neither `~` nor `/` — so it is treated as cwd-relative, the
 * readdir throws, and nothing completes. `/…` resolves against the *current*
 * drive, which is why only `/Temp` "works" today, and only for the drive the
 * session started on.
 *
 * This module is stacked on top of the built-in provider via
 * `ctx.ui.addAutocompleteProvider` at session start. It serves suggestions for
 * drive-letter tokens and delegates everything else unchanged.
 *
 * Tab-only by design: the editor rejects `/` as a trigger character and `:`
 * cannot match the trigger pattern, so natural auto-triggering is not
 * achievable without editor-level changes. A bare drive (`C:`) completes to
 * the drive root; `C:/` lists the drive root; `C:/A/…` lists inside the
 * directory. No drive menu is offered.
 */
import { readdirSync, statSync } from "node:fs";
import type { AutocompleteProviderFactory } from "@earendil-works/pi-coding-agent";

// ── Token extraction ───────────────────────────────────────────────────
// Mirrors the built-in provider's `extractPathPrefix`/`extractAtPrefix` for
// plain (unquoted, non-@) path tokens, including the quoted-prefix case.
const PATH_DELIMITERS = new Set([" ", "\t", '"', "'", "="]);
/** Opening wrappers that may precede a path, mapped to their closer. */
const PATH_WRAPPERS: Record<string, string> = { "(": ")", "[": "]", "{": "}", "<": ">", "`": "`" };
/** Whitespace plus CJK punctuation, matching the built-in separator regex. */
const SEPARATOR_RE = /[\s，．：；！？（）［］｛｝“”‘’…—]/u;
const BOUNDARY_AT_END = /(?:^|[\s，．：；！？（）［］｛｝“”‘’…—])$/u;

function findUnclosedQuoteStart(text: string): number | null {
	let inQuotes = false;
	let quoteStart = -1;
	for (let i = 0; i < text.length; i += 1) {
		const char = text[i]!;
		if (char === '"') {
			if (inQuotes) inQuotes = false;
			else {
				inQuotes = true;
				quoteStart = i;
			}
		}
	}
	return inQuotes ? quoteStart : null;
}

function findLastDelimiter(text: string): number {
	let lastDelimiter = -1;
	let index = 0;
	for (const character of text) {
		index += character.length;
		if (PATH_DELIMITERS.has(character) || SEPARATOR_RE.test(character)) lastDelimiter = index - 1;
	}
	return lastDelimiter;
}

function stripLeadingWrappers(token: string): string {
	let result = token;
	while (result.length > 0) {
		const closer = PATH_WRAPPERS[result[0]!];
		if (!closer || result.includes(closer, 1)) break;
		result = result.slice(1);
	}
	return result;
}

function isTokenStart(text: string, index: number): boolean {
	let start = index;
	while (start > 0 && PATH_WRAPPERS[text[start - 1]!]) start -= 1;
	return PATH_DELIMITERS.has(text[start - 1] ?? "") || BOUNDARY_AT_END.test(text.slice(0, start));
}

/** The path-like token immediately before the cursor (without `@`), or "". */
function extractToken(text: string): string {
	const quoteStart = findUnclosedQuoteStart(text);
	if (quoteStart !== null && isTokenStart(text, quoteStart)) return text.slice(quoteStart);
	const lastDelimiterIndex = findLastDelimiter(text);
	return stripLeadingWrappers(lastDelimiterIndex === -1 ? text : text.slice(lastDelimiterIndex + 1));
}

// ── Suggestions ────────────────────────────────────────────────────────
const DRIVE_TOKEN_RE = /^([A-Za-z]):(.*)$/;

interface DriveSuggestions {
	items: { value: string; label: string }[];
	prefix: string;
}

function needsQuotes(path: string, isQuotedPrefix: boolean): boolean {
	return isQuotedPrefix || SEPARATOR_RE.test(path);
}

function completeDriveToken(token: string): DriveSuggestions | null {
	const isQuotedPrefix = token.startsWith('"');
	const raw = isQuotedPrefix ? token.slice(1) : token;
	const match = DRIVE_TOKEN_RE.exec(raw);
	if (!match) return null;
	const drive = match[1]! + ":";
	const rest = match[2]!.replace(/\\/g, "/");

	if (rest === "") {
		// Bare drive — complete it to the drive root.
		const value = `${drive}/`;
		return {
			items: [{ value: needsQuotes(value, isQuotedPrefix) ? `"${value}"` : value, label: value }],
			prefix: token,
		};
	}

	let dirPart: string;
	let namePrefix: string;
	if (rest.endsWith("/")) {
		// Trailing separator — list the directory at `rest`.
		dirPart = rest.slice(0, -1);
		namePrefix = "";
	} else {
		const lastSlash = rest.lastIndexOf("/");
		if (lastSlash === -1) return null; // `C:Temp` — not a path yet, not ours
		dirPart = rest.slice(0, lastSlash);
		namePrefix = rest.slice(lastSlash + 1);
	}
	const searchDir = dirPart === "" ? `${drive}/` : `${drive}${dirPart}`;

	let entries;
	try {
		entries = readdirSync(searchDir, { withFileTypes: true });
	} catch {
		// Drive not ready, directory gone, permission denied — nothing to offer.
		return null;
	}

	const items: { value: string; label: string }[] = [];
	for (const entry of entries) {
		if (!entry.name.toLowerCase().startsWith(namePrefix.toLowerCase())) continue;
		let isDirectory = entry.isDirectory();
		if (!isDirectory && entry.isSymbolicLink()) {
			try {
				isDirectory = statSync(`${searchDir}/${entry.name}`).isDirectory();
			} catch {
				// Broken symlink or permission error — treat as a file.
			}
		}
		const displayPath = `${drive}${dirPart}/${entry.name}`;
		const path = isDirectory ? `${displayPath}/` : displayPath;
		const value = needsQuotes(path, isQuotedPrefix) ? `"${path}"` : path;
		items.push({ value, label: entry.name + (isDirectory ? "/" : "") });
	}
	if (items.length === 0) return null;

	// Directories first, then alphabetical — same ordering as the built-in.
	items.sort((a, b) => {
		const aIsDir = a.label.endsWith("/");
		const bIsDir = b.label.endsWith("/");
		if (aIsDir && !bIsDir) return -1;
		if (!aIsDir && bIsDir) return 1;
		return a.label.localeCompare(b.label);
	});

	return { items, prefix: token };
}

// ── Registration ─────────────────────────────────────────────────────────
/**
 * Wrap a provider to serve drive-letter completions, delegating everything else.
 * Registered via `ctx.ui.addAutocompleteProvider(...)` — the factory receives the
 * current provider and returns the replacement.
 */
export const createDriveAutocompleteProvider: AutocompleteProviderFactory = (current) => ({
	async getSuggestions(lines, cursorLine, cursorCol, options) {
		const textBeforeCursor = (lines[cursorLine] ?? "").slice(0, cursorCol);
		const token = extractToken(textBeforeCursor);
		if (token === "") return current.getSuggestions(lines, cursorLine, cursorCol, options);
		// File-attachment fuzzy completion owns @-tokens.
		if (token.startsWith("@")) return current.getSuggestions(lines, cursorLine, cursorCol, options);
		// Slash commands own their argument position — the built-in checks this
		// only on natural triggers; Tab (forced) falls through to path completion.
		if (!options.force && textBeforeCursor.trimStart().startsWith("/")) {
			return current.getSuggestions(lines, cursorLine, cursorCol, options);
		}
		const suggestions = completeDriveToken(token);
		return suggestions ?? current.getSuggestions(lines, cursorLine, cursorCol, options);
	},
	applyCompletion(lines, cursorLine, cursorCol, item, prefix) {
		return current.applyCompletion(lines, cursorLine, cursorCol, item, prefix);
	},
	shouldTriggerFileCompletion(lines, cursorLine, cursorCol) {
		return current.shouldTriggerFileCompletion?.(lines, cursorLine, cursorCol) ?? true;
	},
});
