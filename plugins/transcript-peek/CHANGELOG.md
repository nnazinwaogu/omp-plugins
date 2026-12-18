# Changelog

All notable changes to `transcript-peek`. Entries are grouped per package version; the date and short hash in a heading identify the commit that set that version.

## 1.0.0 - 2026-12-17 ([fce1058](https://github.com/nnazinwaogu/omp-plugins/commit/fce1058c01dd15c7de9a21fb656c8f3fa3dbedae))

First stable release: the `/peek` sheet, its rows, folding, filtering, paging, jump keys and `c` copy are the 1.0 interface.

### Added

- MIT `LICENSE`, plus `license` and `repository` fields in the plugin manifest.

### Changed

- The key-hint row switches among full, medium and compact variants so `Esc close` and `c copy` stay visible down to 60 columns.

### Fixed

- `Esc` clears a committed filter before closing; the first press returns to the full list, the second closes.

## 0.4.0 - 2026-12-16 ([87108d0](https://github.com/nnazinwaogu/omp-plugins/commit/87108d00b4503e3954310b4e0b18310d2fe4389d))

### Added

- `c` copies the selected row's full stored text to the clipboard through omp's clipboard service (terminal OSC 52 plus the native clipboard), bypassing preview elision; a folded `×N` burst copies its header and every member. The hint row confirms `Copied <count> chars` until the next key.

## 0.3.0 - 2026-12-16 ([2a43fea](https://github.com/nnazinwaogu/omp-plugins/commit/2a43fea161d64dac35c1380a65d3ec74d4363421))

### Added

- Full-screen `/peek`: the browser opens on the alternate screen like `/tree`, and `Esc` returns to the transcript.
- A frame drawn from the active theme: the top border carries `Transcript · N/M` and the selected row's title, followed by a subtitle row (search query and caret, hidden-kind counts, or `all rows shown`), a rule, the two panes, a key-hint footer row and a bottom border. Glyphs come from `theme.symbols.box`, so every symbol preset draws its own box.
- An inset preview scrollbar (`█` thumb on a `│` track) when the selected row overflows the preview pane.

### Changed

- Rows are styled through `theme.style`: role colours, a `nav.cursor` pointer, accent and bold selection, and dim timestamps and turn details.
- The sheet reserves six chrome rows instead of three. Pane widths subtract the frame, clamp at zero on narrow terminals, and the hint row truncates instead of overflowing.

## 0.2.2 - 2026-12-05 ([6bb8424](https://github.com/nnazinwaogu/omp-plugins/commit/6bb84248590ea3dc20467534bc44944a47307fa8))

### Added

- `Ctrl+U` and `Ctrl+D` as paging aliases, in raw control-byte and `CSI 117;5u` / `CSI 100;5u` forms, for terminals whose paging keys omp does not decode.

### Changed

- The decoder no longer maps kitty functional-key codepoints (57344-57357); omp drops those before rows receive input.

### Fixed

- `PgUp` and `PgDn` now page the row list when the selected message fits the preview pane; previously the key had nothing to scroll and appeared dead.

## 0.2.1 - 2026-12-05 ([a63c5a1](https://github.com/nnazinwaogu/omp-plugins/commit/a63c5a179772cf43de26027cd2194bb450b41e62))

### Fixed

- `Esc`, `PgUp` and `PgDn` now fire on terminals that negotiate the kitty keyboard protocol: the decoder accepts the `CSI <codepoint> u` form (with modifier parameters) alongside legacy `CSI`/`SS3` sequences and `CSI n ~`.

## 0.2.0 - 2026-12-05 ([d879029](https://github.com/nnazinwaogu/omp-plugins/commit/d879029753c5416b7bb900900646d791c88061a4))

### Changed

- Ported to the omp 19 extension API: width helpers from `@oh-my-pi/pi-tui/text/width`, local raw-key decoding (omp 19 removed `matchesKey`), `ExtensionRows` in place of `Component`, `ExtensionTheme`, `ui.size()`, and the new overlay options.
- Requires omp 19.4 or newer. On omp 18 the extension module fails to load and the session reports a missing export.

## 0.1.0 - 2026-11-05 ([62505d5](https://github.com/nnazinwaogu/omp-plugins/commit/62505d5654101c83ae3d30cd3e621892a3d06905))

_First committed 2026-11-05; folding, `[`/`]` jumps and the README landed on 2026-11-10 under the same version._

### Added

- The `/peek` command: a read-only browser over the current branch (`sessionManager.getBranch()`). Opening, navigating, filtering and closing it leaves the session file, the leaf and the editor untouched.
- One row per unit in branch order: `user` messages, `thinking` blocks, tool calls (`name · intent`, pretty-printed arguments, merged `[result]` or `[result error]`; an orphan result becomes its own row), `assistant` answers, displayed `custom_message` rows, and `branch_summary`/`compaction` rows. Rows cap at 40,000 characters and end with `[truncated]`.
- Folding for long branches: `t` shows or hides tool rows and `k` shows or hides thinking rows; consecutive calls to one tool collapse into `name ×N`, with `Enter` exploding them and folding them back under a retained header; trace previews elide to 8 wrapped lines plus `… N more lines` until `Enter`; user rows carry the turn's `· 171t·98k` counts, and the header reports what is hidden.
- Navigation and filtering: `Up`/`Down` (wrapping), `PgUp`/`PgDn`, `Home`/`End`, `[`/`]` to jump between `user` and `assistant` rows, `Enter` to expand a trace or explode a burst, `/` for a token filter over `role time text` that searches past folded kinds, `Backspace`, `Esc` and `q`.
- The `nnazm-omp-plugins` marketplace catalog, the plugin manifest (`omp.extensions`), and a README covering install, rows, folding, keys and the development loop.
