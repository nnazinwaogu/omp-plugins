/**
 * `/peek` — a read-only transcript browser for the current session branch.
 *
 * `/branch` and `/tree` both move the session leaf; this overlay only reads. It
 * touches nothing on `ctx` beyond `hasUI`, `ui.notify`, `ui.custom` and
 * `sessionManager.getBranch()`, so opening, navigating and closing it leaves the
 * session file, the leaf and the editor exactly as they were.
 *
 * Listed, one row per unit: the user's message, each thinking block, each tool
 * call (with its result merged in when the branch has one), and the assistant's
 * answer text. Displayed `custom_message` entries and `branch_summary`/
 * `compaction` summaries keep their single row. Entries come from `getBranch()`,
 * so an assistant turn still streaming appears once it is persisted at turn end.
 *
 * Folding, because a long agentic branch is thousands of rows otherwise: tool
 * and thinking rows are hidden until `t`/`k`, consecutive calls to one tool
 * collapse into `name ×N`, and the preview shows `MAX_PREVIEW_LINES` lines until
 * `Enter` expands the selected row.
 */
import { copyToClipboard } from "@oh-my-pi/pi-coding-agent";
import type {
	ExtensionAPI,
	ExtensionContext,
	ExtensionRows,
	ExtensionTheme,
} from "@oh-my-pi/pi-coding-agent";
import { replaceTabs, truncate, visibleWidth, wrap } from "@oh-my-pi/pi-tui/text/width";

/**
 * omp resolves an extension's `@oh-my-pi/pi-coding-agent` import to its
 * compatibility shim, which re-exports `copyToClipboard`; the canonical type
 * surface omits it, so declare the export the runtime import uses.
 */
declare module "@oh-my-pi/pi-coding-agent" {
	export function copyToClipboard(
		text: string,
		options?: { terminalOnly?: boolean; passthrough?: boolean; html?: string; richText?: string },
	): Promise<void>;
}

/** Characters kept from one row before it is abbreviated. */
const MAX_ROW_CHARS = 40_000;
const COMMAND_NAME = "peek";
/** Frame rows outside the body: top border, subtitle, rule, rule, hint, bottom border. */
const CHROME_ROWS = 6;
/** Narrowest preview pane worth drawing; the list yields width to keep it. */
const MIN_PREVIEW_WIDTH = 10;
/** Preview lines shown for one row before `Enter` expands it. */
const MAX_PREVIEW_LINES = 8;

/**
 * Kinds folded away when the overlay opens. Module state, so a second `/peek`
 * in the same process keeps the last choice instead of resetting.
 */
let showTools = false;
let showThinking = false;

type PeekRole = "user" | "assistant" | "custom" | "summary" | "thinking" | "tool";

/** Role colours, as the transcript cards use them. */
const ROLE_STYLE: Readonly<Record<PeekRole, string>> = {
	user: "accent strong",
	assistant: "strong",
	tool: "muted",
	thinking: "dim",
	custom: "accent",
	summary: "muted",
};

/**
 * Key-hint rows, longest first. The widest one that fits the frame's inner row
 * is drawn; even the compact row keeps `Esc close` and `c copy`.
 */
const HINT_ROWS = [
	"↑↓ move · PgUp/PgDn page · [ ] jump · Enter expand · c copy · / filter · t/k kinds · Esc close",
	"↑↓ PgUp/PgDn · [ ] jump · Enter · c copy · / filter · t/k · Esc close",
	"↑↓ PgUp/PgDn · [ ] jump · c copy · / filter · Esc close",
] as const;

/**
 * Pick the key-hint row that fits an inner width.
 *
 * @param inner Columns inside the frame's vertical borders.
 */
function hintFor(inner: number): string {
	for (const row of HINT_ROWS) {
		if (visibleWidth(row) <= inner) return row;
	}
	return HINT_ROWS[HINT_ROWS.length - 1] ?? "";
}

type KeyName = "escape" | "enter" | "backspace" | "up" | "down" | "pageUp" | "pageDown" | "home" | "end";

/** Final bytes of `CSI`/`SS3` sequences that name a navigation key. */
const FINAL_KEYS: Readonly<Record<string, KeyName>> = { A: "up", B: "down", H: "home", F: "end" };

/** `CSI n ~` numbers. */
const TILDE_KEYS: Readonly<Record<number, KeyName>> = {
	1: "home",
	4: "end",
	5: "pageUp",
	6: "pageDown",
	7: "home",
	8: "end",
};

/**
 * Codepoints behind `CSI <code>u` (the kitty keyboard protocol, which omp turns
 * on where the terminal supports it) and the kitty keypad navigation keys. omp
 * drops the functional key block (57344-57357) before rows see it, so none of
 * it belongs here.
 */
const CODEPOINT_KEYS: Readonly<Record<number, KeyName>> = {
	8: "backspace",
	13: "enter",
	27: "escape",
	127: "backspace",
	57403: "pageDown",
	57408: "pageUp",
	57419: "up",
	57420: "down",
	57421: "pageUp",
	57422: "pageDown",
	57423: "home",
	57424: "end",
};

/**
 * Name the key in one `handleInput` payload.
 *
 * The host hands a rows object the raw bytes of exactly one key, but those bytes
 * differ by terminal and protocol: legacy `CSI`/`SS3` sequences, `CSI n ~`, and
 * the enhanced `CSI <codepoint> u` form all arrive here, with modifier
 * parameters (`\x1b[1;2A`) that this view ignores.
 */
function keyName(data: string): KeyName | undefined {
	if (data === "\x1b") return "escape";
	if (data === "\r" || data === "\n") return "enter";
	if (data === "\x7f" || data === "\b") return "backspace";
	const match = /^\x1b(?:\[|O)([0-9;:]*)([A-Za-z~])$/.exec(data);
	if (!match) return undefined;
	const params = match[1] ?? "";
	const final = match[2] ?? "";
	const code = Number.parseInt(params.split(/[;:]/)[0] ?? "", 10);
	if (final === "u") return CODEPOINT_KEYS[code];
	if (final === "~") return TILDE_KEYS[code];
	return FINAL_KEYS[final];
}

/**
 * Paging aliases a terminal reports like any other chord: `Ctrl+U`/`Ctrl+D` as
 * their control bytes, or as `CSI 117;5u` / `CSI 100;5u` under the kitty
 * keyboard protocol.
 */
function pagerKey(data: string): "up" | "down" | undefined {
	if (data === "\x15") return "up";
	if (data === "\x04") return "down";
	const match = /^\x1b\[(117|100);5(?::[13])?u$/.exec(data);
	if (!match) return undefined;
	return match[1] === "117" ? "up" : "down";
}

interface PeekMessage {
	id: string;
	role: PeekRole;
	time: string;
	text: string;
	/** Lower-cased `role time text`, matched against every filter token. */
	search: string;
	/** Tool name, set on tool rows so consecutive calls can be folded. */
	tool?: string;
	/** Calls folded into this `name ×N` row, restored when it is expanded. */
	members?: PeekMessage[];
	/** Tool and thinking calls in a user row's turn, for the folded summary. */
	detail?: { tool: number; thinking: number };
}

/**
 * The structural slice of a session entry this plugin reads. Kept structural so
 * the plugin does not depend on the host's `SessionEntry` union.
 */
interface BranchEntry {
	id: string;
	type: string;
	timestamp: string;
	message?: {
		role?: string;
		content?: unknown;
		toolCallId?: unknown;
		toolName?: unknown;
		isError?: unknown;
	};
	content?: unknown;
	customType?: string;
	display?: boolean;
	summary?: string;
}

/**
 * Flatten message content to displayable text.
 *
 * @param content Raw entry content: a string, or an array of content blocks.
 * @returns Joined text, `"[image]"` placeholders for images, or `undefined`
 * when the value carries no text at all.
 */
function contentText(content: unknown): string | undefined {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return undefined;
	const parts: string[] = [];
	for (const block of content) {
		if (!block || typeof block !== "object") continue;
		const { type, text } = block as { type?: unknown; text?: unknown };
		if (type === "text" && typeof text === "string") parts.push(text);
		else if (type === "image") parts.push("[image]");
	}
	return parts.join("\n");
}

/** Result text folded into the row of the tool call it answers. */
interface ToolResultSummary {
	text: string;
	isError: boolean;
}

/**
 * Abbreviate a row that exceeds the pane budget.
 *
 * @param text Composed row text.
 * @returns The text, or its first `MAX_ROW_CHARS` characters plus a marker.
 */
function capRow(text: string): string {
	return text.length > MAX_ROW_CHARS ? `${text.slice(0, MAX_ROW_CHARS)}\n[truncated]` : text;
}

/**
 * Fields read from one content block of a persisted message. Everything is
 * optional and `unknown`: entries are JSON on disk, so each read is narrowed.
 */
interface ContentBlock {
	type?: unknown;
	text?: unknown;
	thinking?: unknown;
	id?: unknown;
	name?: unknown;
	arguments?: unknown;
	intent?: unknown;
}

/**
 * One-line label for a tool call: its reported intent, else the parsed `i`
 * argument, else the arguments text.
 *
 * @param block `toolCall` content block.
 */
function toolSummary(block: ContentBlock): string {
	const { intent } = block;
	if (typeof intent === "string" && intent.trim()) return intent.trim();
	if (typeof block.arguments === "string") {
		try {
			const parsed: unknown = JSON.parse(block.arguments);
			const i = typeof parsed === "object" && parsed !== null && "i" in parsed ? parsed.i : undefined;
			if (typeof i === "string" && i.trim()) return i.trim();
		} catch {
			// Older providers persist a Python repr, which is not JSON; fall through to the raw text.
		}
	}
	return String(block.arguments ?? "").replace(/\s+/g, " ").slice(0, 80);
}

/**
 * Arguments pretty-printed for the preview pane. JSON is indented; anything
 * else (a Python repr, for example) is shown verbatim.
 *
 * @param args Raw `arguments` value from a `toolCall` block.
 */
function prettyArguments(args: unknown): string {
	if (typeof args === "string") {
		try {
			return JSON.stringify(JSON.parse(args), null, 2);
		} catch {
			return args;
		}
	}
	return JSON.stringify(args, null, 2) ?? String(args);
}

/**
 * One tool call as a row: head line, arguments, then the merged result.
 *
 * @param block `toolCall` content block.
 * @param result Result entry that answers this call, when the branch has one.
 */
function toolRowText(block: ContentBlock, result: ToolResultSummary | undefined): string {
	const text = `${String(block.name)} · ${toolSummary(block)}\n\n${prettyArguments(block.arguments)}`;
	if (!result) return text;
	const body = result.text.trim();
	// NOTE: literal markers are matched by the list's filter (`result error`).
	return result.isError ? `${text}\n\n[result error] ${body}` : `${text}\n\n[result] ${body}`;
}

/**
 * Rows for one branch entry, in block order.
 *
 * @param entry Persisted branch entry.
 * @param results Tool results on the branch, keyed by `toolCallId`.
 * @param callIds Tool call ids present on the branch, for orphan detection.
 * @returns The rows this entry contributes; empty for entries the browser hides.
 */
function toMessages(
	entry: BranchEntry,
	results: Map<string, ToolResultSummary>,
	callIds: Set<string>,
): PeekMessage[] {
	// ISO 8601 `YYYY-MM-DDTHH:MM:SS...`: columns 11..18 are the UTC wall clock.
	const time = entry.timestamp.slice(11, 19);
	const rows: PeekMessage[] = [];
	const makeRow = (id: string, role: PeekRole, raw: string | undefined): PeekMessage | undefined => {
		const text = raw?.trim();
		if (!text) return undefined;
		const clipped = capRow(text);
		return { id, role, time, text: clipped, search: `${role} ${time} ${clipped}`.toLowerCase() };
	};
	const push = (id: string, role: PeekRole, raw: string | undefined): void => {
		const row = makeRow(id, role, raw);
		if (row) rows.push(row);
	};
	const pushTool = (id: string, raw: string | undefined, tool: string): void => {
		const row = makeRow(id, "tool", raw);
		if (!row) return;
		row.tool = tool;
		rows.push(row);
	};

	switch (entry.type) {
		case "message": {
			const message = entry.message;
			const messageRole = message?.role;
			if (messageRole === "user") {
				push(entry.id, "user", contentText(message?.content));
				return rows;
			}
			if (messageRole === "assistant") {
				const blocks = Array.isArray(message?.content) ? message.content : [];
				const texts: string[] = [];
				let textSlot = -1;
				let textBlock = -1;
				blocks.forEach((block, index) => {
					if (typeof block !== "object" || block === null) return;
					// Persisted JSON: object-ness is checked above, fields are narrowed at each read.
					const typed = block as ContentBlock;
					if (typed.type === "thinking") {
						push(`${entry.id}#${index}`, "thinking", typeof typed.thinking === "string" ? typed.thinking : undefined);
					} else if (typed.type === "toolCall") {
						pushTool(`${entry.id}#${index}`, toolRowText(typed, results.get(String(typed.id))), String(typed.name));
					} else if (typed.type === "text") {
						if (textSlot < 0) {
							textSlot = rows.length;
							textBlock = index;
						}
						if (typeof typed.text === "string") texts.push(typed.text);
					}
				});
				// The answer lands at its first text block, so a turn that reasons, calls a
				// tool and then answers keeps the answer after the tool rows.
				if (textSlot >= 0) {
					const row = makeRow(`${entry.id}#${textBlock}`, "assistant", texts.join("\n"));
					if (row) rows.splice(textSlot, 0, row);
				}
				return rows;
			}
			if (messageRole === "toolResult") {
				// A result whose call is on the branch is folded into that call's row.
				const callId = typeof message?.toolCallId === "string" ? String(message.toolCallId) : "";
				if (callIds.has(callId)) return rows;
				const body = contentText(message?.content)?.trim();
				if (!body) return rows;
				const name = String(message?.toolName ?? "");
				const marker = message?.isError === true ? `[result error ${name}]` : `[result ${name}]`;
				pushTool(entry.id, `${marker} ${body}`, name);
				return rows;
			}
			return rows;
		}
		case "custom_message":
			if (entry.display === false) return rows;
			push(entry.id, "custom", contentText(entry.content));
			return rows;
		case "branch_summary":
		case "compaction":
			push(entry.id, "summary", entry.summary);
			return rows;
		default:
			return rows;
	}
}

/**
 * Collapse each run of consecutive calls to one tool into a `name ×N` row.
 *
 * @param rows Branch rows, oldest first.
 * @returns Rows in order, where a same-tool run is one row holding its members.
 */
function mergeToolRuns(rows: readonly PeekMessage[]): PeekMessage[] {
	const merged: PeekMessage[] = [];
	let run: PeekMessage[] = [];
	const flush = (): void => {
		const first = run[0];
		if (!first) return;
		if (run.length === 1) merged.push(first);
		else {
			const tool = first.tool ?? "tool";
			merged.push({
				id: `${first.id}+${run.length}`,
				role: "tool",
				time: first.time,
				tool,
				text: `${tool} ×${run.length}\n\n${run.map(row => row.text).join("\n\n")}`,
				search: run.map(row => row.search).join("\n"),
				members: run,
			});
		}
		run = [];
	};
	for (const row of rows) {
		if (row.role === "tool" && row.tool) {
			if (run.length > 0 && run[0]?.tool !== row.tool) flush();
			run.push(row);
			continue;
		}
		flush();
		merged.push(row);
	}
	flush();
	return merged;
}

/**
 * Attach each turn's tool and thinking counts to its user row.
 *
 * @param rows Rows to annotate in place. Rows before the first user row belong
 * to no turn and keep `detail` unset.
 */
function annotateTurns(rows: readonly PeekMessage[]): void {
	let current: PeekMessage | undefined;
	let tool = 0;
	let thinking = 0;
	const flush = (): void => {
		if (current) current.detail = { tool, thinking };
	};
	for (const row of rows) {
		if (row.role === "user") {
			flush();
			current = row;
			tool = 0;
			thinking = 0;
			continue;
		}
		if (!current) continue;
		if (row.role === "tool") tool += row.members?.length ?? 1;
		else if (row.role === "thinking") thinking += 1;
	}
	flush();
}

/**
 * Filter a branch's entries down to the browser's message list.
 *
 * @param entries Entries from `sessionManager.getBranch()`, root first.
 */
function collectMessages(entries: readonly BranchEntry[]): PeekMessage[] {
	// Pass 1 indexes tool results and call ids so pass 2 can pair them by id
	// regardless of where the result sits relative to its call.
	const results = new Map<string, ToolResultSummary>();
	const callIds = new Set<string>();
	for (const entry of entries) {
		if (entry.type !== "message") continue;
		const message = entry.message;
		if (message?.role === "toolResult") {
			if (typeof message.toolCallId === "string") {
				results.set(message.toolCallId, {
					text: contentText(message.content) ?? "",
					isError: message.isError === true,
				});
			}
			continue;
		}
		if (!Array.isArray(message?.content)) continue;
		for (const block of message.content) {
			if (typeof block !== "object" || block === null) continue;
			// Persisted JSON: object-ness is checked above, fields are narrowed at each read.
			const typed = block as ContentBlock;
			if (typed.type === "toolCall" && typeof typed.id === "string") callIds.add(typed.id);
		}
	}
	const rows: PeekMessage[] = [];
	for (const entry of entries) rows.push(...toMessages(entry, results, callIds));
	const merged = mergeToolRuns(rows);
	annotateTurns(merged);
	return merged;
}

/** Two-pane read-only viewer: message list on the left, full text on the right. */
class TranscriptBrowser implements ExtensionRows {
	#items: PeekMessage[];
	#visible: PeekMessage[] = [];
	#selected: number;
	#listTop = 0;
	#previewTop = 0;
	#query = "";
	#filtering = false;
	/** Burst ids whose members are listed individually. */
	#exploded = new Set<string>();
	/** Row ids whose full text is shown instead of the elided preview. */
	#expanded = new Set<string>();
	/** Wrapped preview rows, keyed by message id, wrap width and expansion. */
	#cache = new Map<string, string[]>();
	/** Copy feedback shown in the hint row until the next key. */
	#notice: { text: string; error: boolean } | undefined;
	/** Set when the host drops the view, so a late clipboard promise stops repainting. */
	#disposed = false;
	#width: number;

	readonly #theme: ExtensionTheme;
	readonly #done: (value: undefined) => void;
	readonly #requestRender: () => void;
	readonly #getHeight: () => number;

	constructor(
		items: PeekMessage[],
		theme: ExtensionTheme,
		done: (value: undefined) => void,
		requestRender: () => void,
		getHeight: () => number,
	) {
		this.#items = items;
		// Replaced by the first `render(width)`; nothing reads it before that.
		this.#width = 100;
		this.#theme = theme;
		this.#done = done;
		this.#requestRender = requestRender;
		this.#getHeight = getHeight;
		this.#applyFilter(true);
		// Newest message first: that is what a user opening this usually wants.
		this.#selected = Math.max(0, this.#visible.length - 1);
	}

	dispose(): void {
		this.#disposed = true;
		this.#cache.clear();
	}

	#applyFilter(resetSelection: boolean): void {
		const tokens = this.#query
			.toLowerCase()
			.split(/\s+/)
			.filter(token => token.length > 0);
		// A search is an explicit ask, so it looks past the folded kinds; `t`/`k`
		// only govern browsing.
		const folded = tokens.length === 0;
		const rows: PeekMessage[] = [];
		for (const item of this.#items) {
			if (folded) {
				if (!showTools && item.role === "tool") continue;
				if (!showThinking && item.role === "thinking") continue;
			}
			const members = item.members;
			// The `name ×N` row stays above its members: it is the only handle that
			// collapses them again.
			if (members && this.#exploded.has(item.id)) rows.push(item, ...members);
			else rows.push(item);
		}
		this.#visible = tokens.length === 0 ? rows : rows.filter(m => tokens.every(token => m.search.includes(token)));
		if (resetSelection || this.#selected >= this.#visible.length) this.#selected = 0;
		this.#selected = Math.max(0, Math.min(this.#selected, this.#visible.length - 1));
		this.#previewTop = 0;
		this.#listTop = 0;
	}

	/** Rows the list would hold with no folds and no filter. */
	#total(): number {
		let total = this.#items.length;
		for (const item of this.#items) {
			if (item.members && this.#exploded.has(item.id)) total += item.members.length;
		}
		return total;
	}

	/** Rows currently folded away by the `t` and `k` toggles. */
	#hidden(): { tool: number; thinking: number } {
		let tool = 0;
		let thinking = 0;
		for (const item of this.#items) {
			if (item.role === "tool" && !showTools) tool += 1;
			else if (item.role === "thinking" && !showThinking) thinking += 1;
		}
		return { tool, thinking };
	}

	/** `· 3t·2k` for a user row whose turn carried tool calls or thinking. */
	#detailSuffix(message: PeekMessage): string {
		const detail = message.detail;
		if (!detail) return "";
		const parts: string[] = [];
		if (detail.tool > 0) parts.push(`${detail.tool}t`);
		if (detail.thinking > 0) parts.push(`${detail.thinking}k`);
		return parts.length > 0 ? ` · ${parts.join("·")}` : "";
	}

	/** `<role> [<tool> ×N] · <time>[ · 3 tool · 2 thinking][ · expanded]`. */
	#paneTitle(message: PeekMessage): string {
		let title = message.role;
		if (message.members) title += ` ${message.tool} ×${message.members.length}`;
		title += ` · ${message.time}`;
		const detail = message.detail;
		if (detail?.tool) title += ` · ${detail.tool} tool`;
		if (detail?.thinking) title += ` · ${detail.thinking} thinking`;
		if (this.#expanded.has(message.id)) title += " · expanded";
		if (this.#exploded.has(message.id)) title += " · exploded";
		return title;
	}

	#current(): PeekMessage | undefined {
		return this.#visible[this.#selected];
	}

	#move(delta: number): void {
		if (this.#visible.length === 0) return;
		this.#selected = (this.#selected + delta + this.#visible.length) % this.#visible.length;
		this.#previewTop = 0;
	}

	/**
	 * Move to the nearest `user` or `assistant` row past the selection, skipping
	 * whatever trace rows the toggles are showing.
	 *
	 * @param step `-1` for the previous anchor, `1` for the next. Stops at the
	 * ends rather than wrapping, so a jump never teleports across the transcript.
	 */
	#jump(step: -1 | 1): void {
		for (let index = this.#selected + step; index >= 0 && index < this.#visible.length; index += step) {
			const row = this.#visible[index];
			if (row?.role === "user" || row?.role === "assistant") {
				this.#selected = index;
				this.#previewTop = 0;
				return;
			}
		}
	}

	#scroll(delta: number): void {
		const max = Math.max(0, this.#wrapped().length - this.#bodyHeight());
		this.#previewTop = Math.max(0, Math.min(max, this.#previewTop + delta));
	}

	/**
	 * Page the selected row: scroll its preview when that has lines below the
	 * fold, otherwise move the list by a page. A short message would otherwise
	 * swallow the key, which reads as broken paging.
	 *
	 * @param delta `-1` up, `1` down.
	 */
	#page(delta: -1 | 1): void {
		const step = Math.max(1, this.#bodyHeight());
		if (this.#wrapped().length > step) {
			this.#scroll(delta * step);
			return;
		}
		if (this.#visible.length === 0) return;
		this.#selected = Math.max(0, Math.min(this.#visible.length - 1, this.#selected + delta * step));
		this.#previewTop = 0;
	}

	#wrapped(): string[] {
		const message = this.#current();
		if (!message) return [];
		const width = this.#previewWidth();
		const expanded = this.#expanded.has(message.id);
		const key = `${message.id}:${width}:${expanded ? "full" : "cut"}`;
		const cached = this.#cache.get(key);
		if (cached) return cached;
		const lines = wrap(replaceTabs(message.text), width);
		// Trace rows are the ones that flood the pane; answers are the content, so
		// they are never cut. Wrapped lines, because a trace is often one paragraph.
		const cut = !expanded && (message.role === "tool" || message.role === "thinking");
		const shown = cut && lines.length > MAX_PREVIEW_LINES
			? [...lines.slice(0, MAX_PREVIEW_LINES), `… ${lines.length - MAX_PREVIEW_LINES} more lines`]
			: lines;
		this.#cache.set(key, shown);
		return shown;
	}

	#listWidth(): number {
		const inner = Math.max(0, this.#width - 3);
		const preferred = Math.min(48, Math.max(18, Math.floor(inner * 0.36)));
		// Give width to the preview on terminals too narrow for both panes.
		return Math.min(preferred, Math.max(0, inner - MIN_PREVIEW_WIDTH));
	}

	#previewWidth(): number {
		return Math.max(0, this.#width - 3 - this.#listWidth());
	}

	#bodyHeight(): number {
		// A terminal shorter than the chrome still gets a frame of exactly its own height (see render).
		return Math.max(0, this.#getHeight() - CHROME_ROWS);
	}

	/** Pad a plain row to `width` columns, so the frame edges line up. */
	#pad(row: string, width: number): string {
		const clipped = truncate(row, width);
		return clipped + " ".repeat(Math.max(0, width - visibleWidth(clipped)));
	}

	/** `╭─ title ── right ─╮`: the title bold accent, the right side muted. */
	#frameTop(width: number, title: string, right: string): string {
		const box = this.#theme.symbols.box;
		const border = (text: string): string => this.#theme.style("border", text);
		if (width <= 1) return border(box.topLeft.repeat(Math.max(0, width)));
		const room = width - 2;
		const left = truncate(` ${title} `, Math.max(0, room - 2), "…");
		const rightText = right.length > 0 ? truncate(` ${right} `, Math.max(0, room - visibleWidth(left) - 2), "…") : "";
		const fill = Math.max(0, room - 2 - visibleWidth(left) - visibleWidth(rightText));
		return (
			border(box.topLeft + box.horizontal) +
			this.#theme.style("strong accent", left) +
			border(box.horizontal.repeat(fill)) +
			(rightText.length > 0 ? this.#theme.style("muted", rightText) : "") +
			border(box.horizontal + box.topRight)
		);
	}

	/** `├─────┤` between chrome and body, and above the hint row. */
	#frameRule(width: number): string {
		const box = this.#theme.symbols.box;
		if (width <= 1) return this.#theme.style("border", box.horizontal.repeat(Math.max(0, width)));
		return this.#theme.style("border", box.teeRight + box.horizontal.repeat(Math.max(0, width - 2)) + box.teeLeft);
	}

	/** `╰─────╯`. */
	#frameBottom(width: number): string {
		const box = this.#theme.symbols.box;
		if (width <= 1) return this.#theme.style("border", box.bottomLeft.repeat(Math.max(0, width)));
		return this.#theme.style("border", box.bottomLeft + box.horizontal.repeat(Math.max(0, width - 2)) + box.bottomRight);
	}

	/** `│ content │`, content padded to the inner width. */
	#line(content: string, width: number): string {
		const vertical = this.#theme.style("border", this.#theme.symbols.box.vertical);
		return vertical + this.#pad(content, Math.max(0, width - 2)) + vertical;
	}

	render(width: number): readonly string[] {
		this.#width = width;
		const height = this.#getHeight();
		const listWidth = this.#listWidth();
		const previewWidth = this.#previewWidth();
		const bodyHeight = this.#bodyHeight();
		const theme = this.#theme;

		// Keep the selected row inside the visible window, then the preview offset legal.
		const maxListTop = Math.max(0, this.#visible.length - bodyHeight);
		this.#listTop = Math.min(Math.max(0, this.#selected - bodyHeight + 1), maxListTop);
		const wrapped = this.#wrapped();
		this.#previewTop = Math.max(0, Math.min(this.#previewTop, Math.max(0, wrapped.length - bodyHeight)));

		const current = this.#current();
		const title = `Transcript · ${this.#visible.length}/${this.#total()}`;
		const right = current ? this.#paneTitle(current) : "No matches";
		const cursor = this.#theme.symbols.symbol("nav.cursor") || ">";

		const hidden = this.#hidden();
		const caret = this.#filtering ? theme.style("inverse", " ") : "";
		const subtitle =
			this.#filtering || this.#query.length > 0
				? theme.style("muted", "Search: ") + this.#query + caret
				: hidden.tool > 0 || hidden.thinking > 0
					? theme.style(
							"muted",
							[
								hidden.tool > 0 ? `${hidden.tool} tool hidden (t)` : "",
								hidden.thinking > 0 ? `${hidden.thinking} thinking hidden (k)` : "",
							]
								.filter(part => part.length > 0)
								.join(" · "),
						)
					: theme.style("dim", "all rows shown");

		const hint = this.#notice
			? theme.style(this.#notice.error ? "error" : "success", this.#notice.text)
			: theme.style("dim", hintFor(Math.max(0, width - 2)));

		const vertical = theme.style("border", this.#theme.symbols.box.vertical);
		const overflow = wrapped.length > bodyHeight;
		const textWidth = Math.max(0, previewWidth - (overflow ? 1 : 0));
		const thumb = overflow ? Math.max(1, Math.round((bodyHeight * bodyHeight) / wrapped.length)) : 0;
		const start = overflow
			? Math.min(bodyHeight - thumb, Math.floor((this.#previewTop * bodyHeight) / wrapped.length))
			: 0;

		const bodyRows: string[] = [];
		for (let row = 0; row < bodyHeight; row++) {
			const index = this.#listTop + row;
			const message = this.#visible[index];
			let left = " ".repeat(listWidth);
			if (message) {
				const role = message.role.padEnd(9);
				const suffix = this.#detailSuffix(message);
				const room = Math.max(0, listWidth - 21 - visibleWidth(suffix));
				const label = truncate(replaceTabs(message.text.split("\n")[0] ?? ""), room);
				if (index === this.#selected) {
					const cell = this.#pad(`${cursor} ${role} ${message.time} ${label}${suffix}`, listWidth);
					left = theme.style("accent strong", cell);
				} else {
					const styled =
						`${"  "}${theme.style(ROLE_STYLE[message.role], role)} ` +
						`${theme.style("dim", message.time)} ${label}${theme.style("dim", suffix)}`;
					left = this.#pad(styled, listWidth);
				}
			}
			const preview = this.#pad(truncate(wrapped[this.#previewTop + row] ?? "", textWidth), textWidth);
			const bar = overflow
				? row >= start && row < start + thumb
					? theme.style("accent", "█")
					: theme.style("muted", "│")
				: "";
			bodyRows.push(vertical + left + vertical + preview + bar + vertical);
		}

		const lines = [
			this.#frameTop(width, title, right),
			this.#line(subtitle, width),
			this.#frameRule(width),
			...bodyRows,
			this.#frameRule(width),
			this.#line(hint, width),
			this.#frameBottom(width),
		];
		// Only bites on a terminal shorter than the six chrome rows.
		return lines.length > height ? lines.slice(0, height) : lines;
	}

	/**
	 * Copy the selected row's full stored text to the clipboard. Raw `text` is
	 * used instead of the preview, so elision and folding never shorten it.
	 */
	async #copySelected(): Promise<void> {
		const message = this.#current();
		if (!message) return;
		let notice: { text: string; error: boolean };
		try {
			await copyToClipboard(message.text);
			notice = { text: `Copied ${message.text.length} chars`, error: false };
		} catch (error) {
			const reason = error instanceof Error ? error.message : String(error);
			notice = { text: `Copy failed: ${reason}`, error: true };
		}
		if (this.#disposed) return;
		this.#notice = notice;
		this.#requestRender();
	}

	handleInput(data: string): void {
		const hadNotice = this.#notice !== undefined;
		if (hadNotice) this.#notice = undefined;
		const key = keyName(data);
		if (key === "escape") {
			if (this.#query.length > 0) {
				this.#query = "";
				this.#filtering = false;
				this.#applyFilter(false);
				this.#requestRender();
				return;
			}
			if (this.#filtering) {
				this.#filtering = false;
				this.#requestRender();
				return;
			}
			this.#done(undefined);
			return;
		}

		if (this.#filtering) {
			if (key === "backspace") {
				this.#query = this.#query.slice(0, -1);
				this.#applyFilter(true);
				this.#requestRender();
				return;
			}
			if (key === "enter") {
				this.#filtering = false;
				this.#requestRender();
				return;
			}
			// Printable only: control and escape sequences never reach the query.
			if (data.length === 1 && data.charCodeAt(0) >= 32) {
				this.#query += data;
				this.#applyFilter(true);
				this.#requestRender();
				return;
			}
			if (hadNotice) this.#requestRender();
			return;
		}

		const pager = pagerKey(data);
		if (pager) {
			this.#page(pager === "down" ? 1 : -1);
			this.#requestRender();
			return;
		}

		switch (key) {
			case "up":
				this.#move(-1);
				this.#requestRender();
				return;
			case "down":
				this.#move(1);
				this.#requestRender();
				return;
			case "pageUp":
				this.#page(-1);
				this.#requestRender();
				return;
			case "pageDown":
				this.#page(1);
				this.#requestRender();
				return;
			case "home":
				this.#selected = 0;
				this.#previewTop = 0;
				this.#requestRender();
				return;
			case "end":
				this.#selected = Math.max(0, this.#visible.length - 1);
				this.#previewTop = 0;
				this.#requestRender();
				return;
			case "enter": {
				const current = this.#current();
				if (!current) return;
				const burst = current.members;
				const toggled = burst ? this.#exploded : this.#expanded;
				if (toggled.has(current.id)) toggled.delete(current.id);
				else toggled.add(current.id);
				if (burst) this.#applyFilter(false);
				this.#previewTop = 0;
				this.#requestRender();
				return;
			}
		}

		if (data === "c") {
			void this.#copySelected();
			return;
		}
		if (data === "[" || data === "]") {
			this.#jump(data === "[" ? -1 : 1);
			this.#requestRender();
			return;
		}
		if (data === "/") {
			this.#filtering = true;
			this.#query = "";
			this.#applyFilter(false);
			this.#requestRender();
			return;
		}
		if (data === "t" || data === "k") {
			if (data === "t") showTools = !showTools;
			else showThinking = !showThinking;
			this.#applyFilter(false);
			this.#requestRender();
			return;
		}
		if (data === "q") {
			this.#done(undefined);
			return;
		}
		if (hadNotice) this.#requestRender();
	}
}

/**
 * Mount the browser over the current branch.
 *
 * @param ctx Extension context of the `/peek` invocation.
 */
async function openPeek(ctx: ExtensionContext): Promise<void> {
	if (!ctx.hasUI) return;
	const items = collectMessages(ctx.sessionManager.getBranch() as unknown as BranchEntry[]);
	if (items.length === 0) {
		ctx.ui.notify("No messages in this session yet", "info");
		return;
	}
	await ctx.ui.custom<undefined>(
		(ui, theme, _keybindings, done) =>
			new TranscriptBrowser(items, theme, done, () => ui.requestRender(), () => ui.size().rows),
		{
			overlay: true,
			// /tree opens on the alternate screen; Esc returns to the transcript.
			fullscreen: true,
			mouse: "off",
		},
	);
}

export default function transcriptPeek(pi: ExtensionAPI): void {
	pi.registerCommand(COMMAND_NAME, {
		description: "Browse this session's transcript read-only",
		handler: async (_args, ctx) => {
			await openPeek(ctx);
		},
	});
}
