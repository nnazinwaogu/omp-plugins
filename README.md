# omp-plugins

A personal [omp](https://omp.sh) plugin marketplace. It holds one plugin so far: `transcript-peek`, which adds a read-only `/peek` browser for the session transcript.

Release history is in [`plugins/transcript-peek/CHANGELOG.md`](plugins/transcript-peek/CHANGELOG.md).

## Install

```sh
omp plugin marketplace add nnazinwaogu/omp-plugins
omp plugin install transcript-peek@nnazm-omp-plugins
```

The same two steps from inside a session: `/marketplace add nnazinwaogu/omp-plugins`, then `/marketplace install transcript-peek@nnazm-omp-plugins`.

`transcript-peek` ships an extension module (`package.json` → `omp.extensions`), so restart the session after installing; a running session will not pick it up.

It is built against the omp 19 extension API (`@oh-my-pi/pi-tui` subpath imports, `ExtensionRows`, `ui.size()`). omp 19.4 or newer is required; on omp 18 the module fails to load and the session reports a missing export.

Version 1.0 is the first stable release; keys, row roles and the catalog schema follow Semantic Versioning.

## `/peek`

`/peek` opens a full-screen sheet in the style of `/tree` on the current branch: the row list on the left, the selected row's full text on the right, all inside a themed frame; `Esc` returns to the transcript. It is strictly read-only. The overlay reads `sessionManager.getBranch()` and touches nothing else on the context, so opening, navigating, filtering and closing it leaves the session file, the leaf and the editor exactly as they were.

### Rows

One row per unit, in branch order:

| Role | Comes from |
| --- | --- |
| `user` | One row per user message, with a summary of what follows it: `· 171t·98k` (tool calls and thinking blocks in that turn) |
| `thinking` | One row per `thinking` block, labelled with its first line |
| `tool` | One row per tool call: `name · intent`, pretty-printed arguments, then `[result]` or `[result error]` merged from the matching result |
| `assistant` | One row per assistant answer, placed at the entry's first text block so a turn that reasons, calls a tool and then answers keeps the answer in order |
| `custom` | A `custom_message` entry whose `display` is not `false` |
| `summary` | A `branch_summary` or `compaction` entry |

A tool result whose call is not on the branch (its call predates a compaction, for example) becomes its own `tool` row reading `[result <name>] …` instead of disappearing. Rows are capped at 40 000 characters each and end with `[truncated]` past that. Times are the entry timestamp's UTC wall clock.

### Folding

A long agentic branch is thousands of rows, so both trace kinds start folded:

- `t` shows or hides tool rows, `k` shows or hides thinking rows. Module state, so the choice survives until the process exits.
- Consecutive calls to one tool collapse into a single `bash ×4` row. `Enter` on it explodes the calls beneath it; the header row stays, and `Enter` again folds them back.
- A selected `tool` or `thinking` row previews its first 8 wrapped lines plus `… 214 more lines`; `Enter` shows the rest. Answers are never cut, since they are what the overlay is for.
- The header reports what is hidden: `Transcript · 9/341 · 196 tool hidden (t) · 136 thinking hidden (k)`, and the total counts any exploded members.

### Keys

| Key | Effect |
| --- | --- |
| `Up` / `Down` | Move one row, wrapping at the ends |
| `PgUp` / `PgDn` | Scroll the preview pane by a page; when the selected message fits, move the list instead |
| `Ctrl+U` / `Ctrl+D` | Same paging, for terminals whose `PgUp`/`PgDn` omp does not decode |
| `Home` / `End` | First / last row |
| `[` / `]` | Jump to the previous / next `user` or `assistant` row, skipping trace rows; stops at the ends instead of wrapping |
| `Enter` | Explode a `×N` burst, or expand and collapse a trace row's preview |
| `c` | Copy the selected row's full stored text to the clipboard, even when the preview is elided; a burst copies its header and all its members. The hint row confirms the copied size until the next key |
| `/` | Filter. Every whitespace-separated token must appear in `role time text`; a query looks past the folded kinds, so `/thing` finds a thinking trace even while `k` is off |
| `Backspace` | Delete a filter character |
| `Esc` | Clear the filter, then close the overlay |
| `q` | Close the overlay |

## Development

This repository is both the marketplace and the plugin's source. Working on the plugin means linking the working tree, not installing from the catalog:

```sh
omp plugin link <repo>/plugins/transcript-peek
omp plugin marketplace add <repo>
```

`plugin link` symlinks the plugin directory into `~\.omp\plugins\node_modules`, so every edit is what the next session loads. Extension modules are imported at process start: edit, then restart omp, then run `/peek`.

Two consequences worth knowing:

- Installing the marketplace copy (`omp plugin install transcript-peek@nnazm-omp-plugins`) refuses while a link of the same package name exists, with `Runtime package name "omp-transcript-peek" conflicts with installed package`. Uninstall the link first if you want the published build instead; `omp plugin link` puts the working tree back.
- A marketplace registered from a GitHub source caches a clone in `~\.omp\plugins\cache\marketplaces\<name>` and does not see uncommitted code. Register the local path while developing, or run `omp plugin marketplace update` after pushing.

To publish: commit and push. Consumers pick the change up with `omp plugin marketplace update` (catalogs older than 24 hours also refresh on startup).

## Layout

```
.omp-plugin/marketplace.json          marketplace catalog: name, owner, pluginRoot, plugin entries
plugins/transcript-peek/package.json  plugin manifest, omp.extensions -> ./src/index.ts
plugins/transcript-peek/CHANGELOG.md version history for the plugin
plugins/transcript-peek/src/index.ts  /peek: row model, folding, viewport
```

## License

[MIT](LICENSE)
