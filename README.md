# pi-powershell-mini

Minimal PowerShell ergonomics for the [pi coding agent](https://pi.dev) on Windows. Four fixes for the built-in `powershell` tool, one fix for path completion in the input editor, plus a one-command quick terminal — no tool replacement, no runtime dependencies.

```
session_start  swap bash → powershell, probe pwsh 7 + Microsoft.Coreutils (cached 24 h),
               show the "🟦 pwsh" footer status while all of that is good,
               warn when the pwsh 7 profile lacks the two tunings
session_start  drive-letter path completion: C:/…, D:/…, S:/… complete on Tab
tool_call      English messages, no ANSI, default timeout when the model omits one
tool_result    strip escapes, fix line numbers, optional compaction, timeout note, parse rescue

/psmini                       usage
/psmini status                current settings and preflight
/psmini term                  PowerShell pane at the session cwd  (shortcut: ctrl+alt+t)
/psmini profile               profile paths + which tunings are present
/psmini profile-fix           append the missing tunings to the profile
/psmini format                pick clean | compact | native
/psmini timeout               type a default timeout (0 = off)
/psmini swap                  pick on | off
/psmini culture               type a BCP-47 tag (e.g. en-US)
/psmini preflight             re-probe pwsh 7 and coreutils now
```

All subcommands are one token; anything that needs a value opens a selection list or input dialog instead of taking a typed second word (pi's argument completion replaces the whole argument text, so two-token subcommands autocomplete badly).

## Why

The stock tool hands the model whatever pwsh prints: `ConciseView` frames full of ESC sequences, messages in the Windows UI language (Russian here), line numbers shifted by pi's own injected preamble, silent syntax errors, and no timeout unless the model remembers one.

| Problem | Fix |
|---|---|
| Messages in the OS display language | one-line preamble sets `CurrentUICulture` to `en-US` for pwsh's own resource lookups (verified: engine and provider messages switch, `.NET` messages were already English) |
| ANSI escapes in the model's context | `$PSStyle.OutputRendering='PlainText'` plus a defensive strip (native tools can still force color) |
| Wrong line numbers | pwsh reports absolute lines of the `-Command` string, so pi's preamble (+1) and ours (+1) shift them. Numbers are corrected by 2 — only when the echoed source line matches the model's own script, so file/module errors keep their own numbering |
| Silent syntax errors | parse errors abort the whole `-Command` before anything runs and pi reads nothing. On `exit ≠ 0` + empty output the script is re-parsed in a second process (sent as base64) and the English `At line:N char:M` message is surfaced |
| Unbounded calls | when the model omits `timeout`, the configured default is injected. If that default is what fired, the error says so — the model's own call record never shows the injected value |

## Formats

| mode | output |
|---|---|
| `clean` (default) | native `Line \|` layout, ANSI stripped, line numbers corrected |
| `compact` | one line per error: `Get-Item @line 1: A parameter cannot be found …` |
| `native` | escape sequences stripped only; numbers left as pwsh printed them (debugging) |

`clean` keeps the shape models were trained on and removes the noise. `compact` is ~55% smaller per error block — worth trying when context is tight; it drops the echoed source line, which the model already has in its own tool call.

## Timeout note

```
Command timed out after 120 seconds (default timeout applied — none was passed; rerun with an explicit timeout if it needs longer)
```

Injected only when `timeout` is absent, remembered per call id so the wording stays truthful (an explicit `timeout: 120` is never annotated). `0` disables injection.

## Footer status

When everything is in place — Windows, the `powershell` tool actually active, pwsh ≥ 7, Microsoft.Coreutils found — the extension adds one footer status:

```
🟦 pwsh   ⚡–pps –tps   proxy   🛡️ guard
```

It is cleared (`setStatus(key, undefined)`) otherwise: a session whose active tool set has no `powershell` tool — an explicit `--tools` selection that omitted it — a prerequisite missing, or `preflightHours: 0` (no probe, no evidence). An ordinary `bash` tool is swapped for `powershell` first, so it does not suppress the status. `/psmini preflight` re-evaluates it immediately, so a fresh install flips it on without a restart.

Two details are load-bearing:

- **The position comes from the status key, not the load order.** `footer.js` renders extension statuses with `Array.from(map.entries()).sort(([a], [b]) => a.localeCompare(b))`, i.e. alphabetically by the key passed to `setStatus`. `a-pwsh` is therefore guaranteed to sit before `pi-permission-system`, `pps-tps`, `z-proxy` and `zz-guard`. A future extension keyed with a digit or a punctuation prefix would sort ahead of it.
- **The glyph must be an RGI emoji.** pi measures a grapheme as 2 cells only when it matches `\p{RGI_Emoji}`; U+1F7E6 (🟦) qualifies. A bare text-presentation glyph (`⏱`, `🛡`) is measured as 1 cell while the terminal draws 2, and the text after it is drawn on top of the glyph.

## Config

`~/.pi/agent/powershell-mini.json`, read on every call, so edits apply without `/reload`.

| key | type | default | meaning |
|---|---|---|---|
| `format` | `clean` \| `compact` \| `native` | `clean` | error-block rendering |
| `timeoutSeconds` | number (`0` = off) | `120` | injected when the model passes no `timeout` |
| `timeoutNote` | boolean | `true` | annotate a timeout the injected default caused |
| `swapTools` | boolean | `true` | replace an active `bash` tool with `powershell` at session start |
| `preflightHours` | number (`<= 0` = off) | `24` | how long a pwsh/coreutils probe stays valid |
| `culture` | BCP-47 tag | `en-US` | `CurrentUICulture` used for pwsh's own messages |
| `parseRescue` | boolean | `true` | re-parse a failed script to surface syntax errors |
| `preflight` | object | — | probe cache, written by the extension (see below) |

Example:

```json
{
  "format": "clean",
  "timeoutSeconds": 120,
  "timeoutNote": true,
  "swapTools": true,
  "preflightHours": 24,
  "culture": "en-US",
  "parseRescue": true
}
```

### Default safety

- **No file is required.** A missing file, or any key missing from it, uses the defaults above. A partial config such as `{"format": "compact"}` changes exactly one thing.
- **Only explicit keys pin a value.** Defaults are computed at read time, so a key you never wrote follows future default changes; a key you wrote keeps your value.
- **`/psmini` writes only the key you name** and merges with the existing JSON, so keys you added by hand survive.
- **Invalid values fall back silently** — `"format": "pretty"`, `"timeoutSeconds": "60"` or `"culture": "english"` degrade to the default instead of erroring. A malformed JSON file is treated as an empty config, so one stray character reverts *everything* to defaults; check with `/psmini` when a setting seems ignored.
- **`timeoutSeconds: 0`** is the explicit off switch, not a fallback.
- **The extension does create this file on first run**, with only the `preflight` probe cache in it — no user setting is ever written unless you ask for it. Set `preflightHours: 0` to stop the probe; the cached block then simply goes stale and unused.

### Preflight cache

```json
{ "preflight": { "v": 2, "at": 1730000000000, "shell": "C:\\…\\pwsh.exe", "major": 7, "coreutils": "C:\\…\\coreutils\\bin\\ls.exe" } }
```

Written at session start when missing or older than `preflightHours`. `/psmini preflight` re-runs it on demand; the probe costs ~0.5 s.

`coreutils` records whatever proved the install, not a canonical path: the `ls.exe` from a coreutils directory that is on `PATH` (both `ls.exe` and `grep.exe` must resolve there, and their path must contain `coreutils`, so a stray MSYS/git `ls.exe` does not count), or, failing that, the `InstallLocation` of the first uninstall-registry entry whose `DisplayName` matches `*coreutils*` under `HKLM`, `HKLM\WOW6432Node` or `HKCU`. The registry leg is instant and fixes the false "not found" the PATH-only probe produced for an install whose `bin` was not on `PATH`. `winget list --id Microsoft.Coreutils` is deliberately not used: measured ~4.8 s where the registry answers in ~0 ms, and it also fails whenever winget itself is unhappy.

`v` is the probe-shape version. A cache without it — written before the registry leg existed — is treated as stale and re-probed once, so a schema change never leaves a wrong verdict in place for 24 h.

## Quick terminal

`/psmini term` — or `ctrl+alt+t` — opens a real interactive PowerShell at the session's current directory, without touching pi's transcript, so long output, colours, completion and history stay in their own pane.

| Where pi runs | What opens |
|---|---|
| Inside Windows Terminal (`WT_SESSION` set) | side-by-side split of the active tab: `wt.exe -w 0 split-pane -V -d <cwd> <resolved pwsh>` (`-V` = vertical divider, panes left/right) |
| Anywhere else (conhost, VS Code terminal, mintty) | a new console window running the resolved pwsh at the same directory |

The shell is the same one `getPowerShellConfig()` resolves for the tool, launched **without** `-NoProfile`/`-NonInteractive`, so the pane behaves like a normal shell (prompt, aliases, PSReadLine). Both paths are fired detached (`stdio: "ignore"`, `unref()`) — pi keeps no handle, waits for nothing, and needs no cleanup.

**Closing the pane is Windows Terminal's own business**, not the extension's:

- `exit` in the pane (WT closes a pane when its process ends) — the universal way, works in any shell;
- `Ctrl+Shift+W` in the pane (WT's `closePane`), or the pane's ✕ button;
- focus stays where WT puts it, i.e. on the new pane; `Alt+←` / `Alt+→` (or clicking) returns to pi.

Note: `Ctrl+D` on an empty line exits in pwsh 7 + PSReadLine but prints `^D` in Windows PowerShell 5.1 or where PSReadLine is inactive — that is the shell, not the extension.

## Profile check

Two PS 7 annoyances live in the user's PowerShell profile, and their path is not predictable across machines (Documents may or may not be redirected to OneDrive), so the extension asks pwsh for it — `$PROFILE.CurrentUserAllHosts` and `$PROFILE` are always resolved by pwsh itself, whatever the redirection.

| Tuning | Detected by | Appended block |
|---|---|---|
| folder tinting | a non-comment line assigning `$PSStyle.FileInfo.Directory` | `$PSStyle.FileInfo.Directory = $PSStyle.Foreground.Blue` |
| Ctrl+D binding | a non-comment line with `Ctrl+d` and `DeleteCharOrExit` | `Set-PSReadLineKeyHandler -Chord Ctrl+d -Function DeleteCharOrExit` |

- **Startup warning** — while any tuning is missing from the profile files that exist, one warning fires: `pi-powershell-mini: PowerShell profile is missing … → /psmini profile-fix`. Silent once both are present. The check reads the paths cached by the preflight probe (so `preflightHours: 0` turns it off too).
- **`/psmini profile`** — prints both resolved paths (AllHosts and CurrentHost) with exists/missing, and each tuning's ok/missing. Paths are re-resolved live via pwsh, never guessed.
- **`/psmini profile-fix`** — appends only the missing blocks (each with a one-line comment) to `$PROFILE.CurrentUserAllHosts` (the file that applies to every PowerShell host), creating the `PowerShell\` folder and the file if they do not exist. Existing lines are never rewritten, commented-out tunings do not count, and a second run is a no-op. It does not touch the CurrentHost file.

Why Ctrl+D needs a binding at all: in PSReadLine's default **Windows** edit mode `Ctrl+d` is unbound, so it inserts the raw U+0004 character (the `^D` you see). `DeleteCharOrExit` is only bound to it in Emacs edit mode; the profile line restores the Unix behaviour (exit on an empty line, delete the char at the cursor otherwise).

## Drive-letter path completion (Windows)

On Windows the built-in autocomplete provider cannot handle drive-letter paths: `D:/Temp`, `C:/` and `S:/` all complete to nothing. It only understands relative paths, `~/…` and `/…` — and `/…` resolves against the *current* drive, so `/Temp` "works" (completes to `/Temp/`) only for the drive the session runs on. The cause is the absolute-path check in the provider: it starts with neither `~` nor `/`, so the token is treated as cwd-relative, the directory read fails, and the suggestion list comes back empty.

`extensions/powershell-mini/drive-autocomplete.ts` stacks a wrapper on top of the built-in provider (via `ctx.ui.addAutocompleteProvider` at session start) and serves suggestions for drive-letter tokens only. Everything else — relative paths, `~/…`, `/…`, `@`-attachments, slash commands — delegates to the built-in provider unchanged. The wrapper only intercepts what the built-in cannot do, in the same shape:

| token | result |
|---|---|
| `C:` | single completion `C:/` (auto-applied on Tab) |
| `D:/` | the drive root (`D:/Backups/`, `D:/Temp/`, …), directories first |
| `D:/Temp` | the matching directory itself (`D:/Temp/`) |
| `D:/Temp/` | the contents of `D:/Temp` |
| `D:/Temp/sub` | items inside `D:/Temp` matching `sub` |
| `"D:/Temp` | quoted prefix — same behavior, values stay quoted |
| `(D:/Temp` | wrapper preserved — completions keep the `(` |

Details:

- **Tab-only.** The editor rejects `/` as a trigger character and `:` cannot match the trigger pattern, so there is no natural auto-trigger for drive paths — Tab works exactly like relative paths, which also rely on Tab.
- **Forward slashes in values**, matching the built-in display convention (`/Temp/`). The typed drive-letter case is preserved (`d:/temp` completes to `d:/Temp/`).
- **Quoted values** when the completion contains whitespace or CJK punctuation (e.g. `"D:/Temp/Test Rotation/"`).
- **`@`-attachments are not fixed.** The fuzzy fd-based completion path has the same drive-letter gap, but it was left out of scope — a plain path is the common case, and the attachment form (`@D:/…`) is not load-bearing today.
- **A missing drive or directory completes to nothing** (no error), same as the built-in for a missing directory.
- **No drive menu.** Bare `C:` completes to `C:/`; picking another drive means typing its letter, not listing the available drives.

## Install

```bash
pi install D:/Home/pi-powershell-mini
```

Once installed, `"defaultTools": ["-bash", "+powershell"]` in `settings.json` is redundant — the extension swaps the tool itself and leaves an explicit `--tools` selection alone. The swap only removes `bash` when `powershell` is not already active.

## Limits

- `!` / `!!` commands use Git Bash and are untouched.
- `/psmini term` cannot tell which Windows Terminal window is running pi: `-w 0` targets the most recently used WT window, so with several WT windows open the pane may land in a different one. It also cannot track or close the pane afterwards — use `exit` / `Ctrl+Shift+W` there.
- Profile detection is textual (non-comment lines of the two pwsh 7 profile files). A tuning that is dot-sourced from another file, set through a variable/loop, or living in a pwsh 5.1 profile is not recognised.
- Wrong by design for commands that print their own `N |` blocks, and for output that pi truncated (a block cut in half loses its header, so the guard skips it).
- Number correction assumes one injected preamble line; if pi ever changes its own prefix, `PI_PREAMBLE_LINES` needs updating.
- Inert on non-Windows.
- Drive-letter completion is Tab-only (see above); the fuzzy `@`-attachment path still cannot complete drive-letter paths.
