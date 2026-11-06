/**
 * `/peek` — a read-only transcript browser for the current session branch.
 *
 * `/branch` and `/tree` both move the session leaf; this overlay only reads. It
 * touches nothing on `ctx` beyond `hasUI`, `ui.notify`, `ui.custom` and
 * `sessionManager.getBranch()`, so opening, navigating and closing it leaves the
 * session file, the leaf and the editor exactly as they were.
 *
 * Listed: `user`/`assistant` text messages, displayed `custom_message` entries,
 * and `branch_summary`/`compaction` summaries. Tool calls and tool results are
 * not listed. Entries come from `getBranch()`, so an assistant turn still
 * streaming appears once it is persisted at turn end.
 */
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import type { Component, Theme } from "@oh-my-pi/pi-tui";
import { matchesKey, replaceTabs, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@oh-my-pi/pi-tui";

const MAX_TEXT_CHARS = 20_000;
const COMMAND_NAME = "peek";
/** Rows the frame spends outside the body: header, pane header, footer. */
const CHROME_ROWS = 3;
/** Narrowest preview pane worth drawing; the list yields width to keep it. */
const MIN_PREVIEW_WIDTH = 10;

type PeekRole = "user" | "assistant" | "custom" | "summary";

interface PeekMessage {
	id: string;
	role: PeekRole;
	time: string;
	text: string;
	/** Lower-cased `role time text`, matched against every filter token. */
	search: string;
}

/**
 * The structural slice of a session entry this plugin reads. Kept structural so
 * the plugin does not depend on the host's `SessionEntry` union.
 */
interface BranchEntry {
	id: string;
	type: string;
	timestamp: string;
	message?: { role?: string; content?: unknown };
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

/**
 * Project one branch entry onto the browser's message model.
 *
 * @param entry Persisted branch entry.
 * @returns The listable message, or `undefined` for entries the browser hides
 * (tool traffic, bookkeeping entries, empty text, `display: false` custom text).
 */
function toMessage(entry: BranchEntry): PeekMessage | undefined {
	let role: PeekRole;
	let raw: string | undefined;
	switch (entry.type) {
		case "message": {
			const messageRole = entry.message?.role;
			if (messageRole !== "user" && messageRole !== "assistant") return undefined;
			role = messageRole;
			raw = contentText(entry.message?.content);
			break;
		}
		case "custom_message":
			if (entry.display === false) return undefined;
			role = "custom";
			raw = contentText(entry.content);
			break;
		case "branch_summary":
		case "compaction":
			role = "summary";
			raw = entry.summary;
			break;
		default:
			return undefined;
	}
	const text = raw?.trim();
	if (!text) return undefined;
	const clipped = text.length > MAX_TEXT_CHARS ? `${text.slice(0, MAX_TEXT_CHARS)}\n[truncated]` : text;
	// ISO 8601 `YYYY-MM-DDTHH:MM:SS...`: columns 11..18 are the UTC wall clock.
	const time = entry.timestamp.slice(11, 19);
	return { id: entry.id, role, time, text: clipped, search: `${role} ${time} ${clipped}`.toLowerCase() };
}

/**
 * Filter a branch's entries down to the browser's message list.
 *
 * @param entries Entries from `sessionManager.getBranch()`, root first.
 */
function collectMessages(entries: readonly BranchEntry[]): PeekMessage[] {
	const messages: PeekMessage[] = [];
	for (const entry of entries) {
		const message = toMessage(entry);
		if (message) messages.push(message);
	}
	return messages;
}

/** Two-pane read-only viewer: message list on the left, full text on the right. */
class TranscriptBrowser implements Component {
	#items: PeekMessage[];
	#visible: PeekMessage[];
	#selected: number;
	#listTop = 0;
	#previewTop = 0;
	#query = "";
	#filtering = false;
	/** Wrapped preview rows, keyed by message id and wrap width. */
	#cache = new Map<string, string[]>();
	#width: number;

	readonly #theme: Theme;
	readonly #done: (value: undefined) => void;
	readonly #requestRender: () => void;
	readonly #getHeight: () => number;

	constructor(
		items: PeekMessage[],
		theme: Theme,
		done: (value: undefined) => void,
		requestRender: () => void,
		getHeight: () => number,
	) {
		this.#items = items;
		this.#visible = items;
		// Newest message first: that is what a user opening this usually wants.
		this.#selected = items.length - 1;
		this.#width = process.stdout.columns ?? 100;
		this.#theme = theme;
		this.#done = done;
		this.#requestRender = requestRender;
		this.#getHeight = getHeight;
	}

	invalidate(): void {
		this.#cache.clear();
	}

	dispose(): void {
		this.#cache.clear();
	}

	#applyFilter(resetSelection: boolean): void {
		const tokens = this.#query
			.toLowerCase()
			.split(/\s+/)
			.filter(token => token.length > 0);
		this.#visible =
			tokens.length === 0 ? this.#items : this.#items.filter(m => tokens.every(token => m.search.includes(token)));
		if (resetSelection || this.#selected >= this.#visible.length) this.#selected = 0;
		this.#selected = Math.max(0, Math.min(this.#selected, this.#visible.length - 1));
		this.#previewTop = 0;
		this.#listTop = 0;
	}

	#current(): PeekMessage | undefined {
		return this.#visible[this.#selected];
	}

	#move(delta: number): void {
		if (this.#visible.length === 0) return;
		this.#selected = (this.#selected + delta + this.#visible.length) % this.#visible.length;
		this.#previewTop = 0;
	}

	#scroll(delta: number): void {
		const max = Math.max(0, this.#wrapped().length - this.#bodyHeight());
		this.#previewTop = Math.max(0, Math.min(max, this.#previewTop + delta));
	}

	#wrapped(): string[] {
		const message = this.#current();
		if (!message) return [];
		const width = this.#previewWidth();
		const key = `${message.id}:${width}`;
		const cached = this.#cache.get(key);
		if (cached) return cached;
		const lines = wrapTextWithAnsi(replaceTabs(message.text), width);
		this.#cache.set(key, lines);
		return lines;
	}

	#listWidth(): number {
		const preferred = Math.min(48, Math.max(18, Math.floor(this.#width * 0.36)));
		// Give width to the preview on terminals too narrow for both panes.
		return Math.min(preferred, Math.max(8, this.#width - MIN_PREVIEW_WIDTH - 1));
	}

	#previewWidth(): number {
		return Math.max(MIN_PREVIEW_WIDTH, this.#width - this.#listWidth() - 1);
	}

	#bodyHeight(): number {
		// A terminal shorter than the chrome still gets a frame of exactly its own height (see render).
		return Math.max(0, this.#getHeight() - CHROME_ROWS);
	}

	/** Pad a plain row to `width` columns, so the pane separator stays aligned. */
	#pad(row: string, width: number): string {
		const clipped = truncateToWidth(row, width);
		return clipped + " ".repeat(Math.max(0, width - visibleWidth(clipped)));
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

		let header = `Transcript · ${this.#visible.length}/${this.#items.length}`;
		if (this.#query.length > 0) header += ` · filter: "${this.#query}"`;
		else if (this.#filtering) header += " · filter: (type to search)";

		const current = this.#current();
		const paneTitle = current ? `${current.role} · ${current.time}` : "No matches";
		const paneHeader = `${this.#pad("Messages", listWidth)}|${truncateToWidth(paneTitle, previewWidth)}`;

		const lines: string[] = [];
		lines.push(this.#pad(header, width));
		lines.push(this.#pad(paneHeader, width));
		for (let row = 0; row < bodyHeight; row++) {
			const index = this.#listTop + row;
			const message = this.#visible[index];
			let left = "";
			if (message) {
				const marker = index === this.#selected ? "> " : "  ";
				left = `${marker}${message.role.padEnd(9)} ${message.time} ${message.text.split("\n")[0]}`;
			}
			// Truncate before styling so the colour wraps exactly the drawn columns.
			const cell = this.#pad(left, listWidth);
			const styled = index === this.#selected ? theme.bold(theme.fg("accent", cell)) : cell;
			lines.push(`${styled}|${truncateToWidth(wrapped[this.#previewTop + row] ?? "", previewWidth)}`);
		}
		lines.push(
			this.#pad(this.#filtering ? "Type to filter · Backspace · Esc clear" : "Up/Down move · PgUp/PgDn scroll · / filter · Esc close", width),
		);

		const frame = lines.map(line => truncateToWidth(replaceTabs(line), width));
		// Only bites on a terminal shorter than the three chrome rows.
		return frame.length > height ? frame.slice(0, height) : frame;
	}

	handleInput(data: string): void {
		if (matchesKey(data, "escape")) {
			if (this.#filtering && this.#query.length > 0) {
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
			if (matchesKey(data, "backspace")) {
				this.#query = this.#query.slice(0, -1);
				this.#applyFilter(true);
				this.#requestRender();
				return;
			}
			if (matchesKey(data, "enter")) {
				this.#filtering = false;
				this.#requestRender();
				return;
			}
			// Printable only: control and escape sequences never reach the query.
			if (data.length === 1 && data.charCodeAt(0) >= 32) {
				this.#query += data;
				this.#applyFilter(true);
				this.#requestRender();
			}
			return;
		}

		if (matchesKey(data, "up")) {
			this.#move(-1);
			this.#requestRender();
			return;
		}
		if (matchesKey(data, "down")) {
			this.#move(1);
			this.#requestRender();
			return;
		}
		if (matchesKey(data, "pageUp")) {
			this.#scroll(-this.#bodyHeight());
			this.#requestRender();
			return;
		}
		if (matchesKey(data, "pageDown")) {
			this.#scroll(this.#bodyHeight());
			this.#requestRender();
			return;
		}
		if (matchesKey(data, "home")) {
			this.#selected = 0;
			this.#previewTop = 0;
			this.#requestRender();
			return;
		}
		if (matchesKey(data, "end")) {
			this.#selected = Math.max(0, this.#visible.length - 1);
			this.#previewTop = 0;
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
		if (data === "q") this.#done(undefined);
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
		(tui, theme, _keybindings, done) =>
			new TranscriptBrowser(items, theme, done, () => tui.requestRender(), () => tui.terminal.rows),
		{
			overlay: true,
			overlayOptions: {
				anchor: "bottom-center",
				width: "100%",
				maxHeight: "100%",
				margin: 0,
				fullscreen: true,
				// A read-only viewer: keep native terminal drag-selection usable.
				mouseTracking: false,
			},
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
