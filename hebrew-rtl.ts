/**
 * Readable Hebrew in terminals that draw rows left to right: Ghostty (ghostty-org/ghostty#1442) and
 * Orca's xterm.js (stablyai/orca#11350).
 *
 * Reorders Hebrew rows into visual order (Unicode bidi, macOS system ICU) just before omp's frame
 * writer puts them on screen. Display only: the prompt, session and model keep the logical text.
 * The terminal copies what is on screen, so Hebrew copied from omp is put back in logical order on
 * the clipboard.
 *
 * omp has no hook for this, so it wraps `FrameWriter.present`/`hold` (internal API, may move in an
 * omp update). Off in every other terminal: one with its own bidi would reverse the text again.
 * Installs once per process: restart omp after changing or removing this file.
 */
import { dlopen, type Pointer } from "bun:ffi";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import type { FramePlan } from "@oh-my-pi/pi-tui/driver/contract";
import { FrameWriter } from "@oh-my-pi/pi-tui/driver/output/writer";
import { SgrState, sgrParams, tokens } from "@oh-my-pi/pi-tui/text/ansi";
import { visibleWidth } from "@oh-my-pi/pi-tui/text/width";

const HEBREW = /[\u0590-\u05ff\ufb1d-\ufb4f]/;
const LETTER = /\p{L}/u;
const BIDI_CONTROL = /^[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]$/;
/** Borders and blocks separate cells of the layout; text never moves across them. */
const BORDER = /^[\u2500-\u259f]$/;
/** The caret omp draws after the last character (also its quote rail, at the start of a row). */
const CARET_BAR = "▏";
/** Indentation and list/status markers stay at the left edge. */
const LEAD = /^\s*(?:(?:[-*+•‣◦»›❯>]|\p{So}|\p{Co}|\d+[.)])\s+)*/u;
/** This many blanks in a row separate two columns. */
const COLUMN_GAP = 3;
const LINK_CLOSE = "\x1b]8;;\x1b\\";
/** Rows kept, drawn and logical: how far back a copied row is still recognized. */
const CACHE_ROWS = 8192;
/** How often the clipboard's change counter is read (about a microsecond). */
const CLIPBOARD_POLL_MS = 150;
/** The marks of {@link TerminalProfile}, only after Hebrew: emoji hold joiners of their own. */
const MARKS = /(?<=[\u0590-\u05ff\ufb1d-\ufb4f]\p{M}*)[\u200d\u200e]+/gu;
/** A character of {@link HEBREW} without its mark: text that was not (only) drawn here. */
const UNMARKED = /[\u0590-\u05ff\ufb1d-\ufb4f](?!\p{M}*[\u200d\u200e])/u;

interface TerminalProfile {
	/** Bundle id: the clipboard is read only while this app is in front. */
	readonly app: string;
	/**
	 * Invisible character after each drawn Hebrew letter, in the letter's cell. It comes along when the
	 * text is copied, which tells drawn text from any other.
	 */
	readonly mark: string;
}

/** Supported terminals by `TERM_PROGRAM`. */
const TERMINALS: Readonly<Record<string, TerminalProfile | undefined>> = {
	// A zero-width joiner: Ghostty drops direction marks, and skips this one when it picks a font.
	ghostty: { app: "com.mitchellh.ghostty", mark: "\u200d" },
	// A left-to-right mark: Orca hands runs of Hebrew to the browser, which reorders them, but only away
	// from the cursor and within one color. The mark ends the run at every letter, so the order sent is
	// the order drawn.
	Orca: { app: "com.stablyai.orca", mark: "\u200e" },
};

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

interface Cell {
	/** What is drawn; `source` is the same cell in the logical row. */
	text: string;
	readonly source: string;
	/** Position in the logical row. */
	readonly index: number;
	readonly width: number;
	readonly sgr: string;
	readonly link: string;
	/** Column on the logical row, then on the visual one. */
	col: number;
	rtl: boolean;
}

interface Drawn {
	readonly row: string;
	/** Caret column on the drawn row. */
	readonly caret: number;
}

/** A drawn row with what it takes to get its logical text back. */
interface CachedRow extends Drawn {
	readonly source: string;
	readonly sourceCaret: number;
	/** The drawn text without escapes and marks, as a terminal copies it. */
	readonly plain: string;
}

/** Styled row to cells; undefined when it carries anything but text, colors and links (images). */
function parse(row: string): Cell[] | undefined {
	const cells: Cell[] = [];
	const state = new SgrState();
	let link = "";
	let col = 0;
	for (const token of tokens(row)) {
		if (token.escape) {
			const params = sgrParams(token.text);
			if (params !== undefined) state.apply(params);
			else if (token.text.startsWith("\x1b]8;")) link = /^\x1b\]8;[^;]*;(?:\x07|\x1b\\)$/.test(token.text) ? "" : token.text;
			else return undefined;
			continue;
		}
		const sgr = state.open();
		for (const { segment } of graphemes.segment(token.text)) {
			const width = visibleWidth(segment);
			cells.push({ text: segment, source: segment, index: cells.length, width, sgr, link, col, rtl: false });
			col += width;
		}
	}
	return cells;
}

function serialize(cells: readonly Cell[]): string {
	let out = "";
	let sgr = "";
	let link = "";
	for (const cell of cells) {
		if (cell.link !== link) {
			out += cell.link || LINK_CLOSE;
			link = cell.link;
		}
		if (cell.sgr !== sgr) {
			out += `\x1b[0m${cell.sgr}`;
			sgr = cell.sgr;
		}
		out += cell.text;
	}
	if (link) out += LINK_CLOSE;
	if (sgr) out += "\x1b[0m";
	return out;
}

/**
 * Direction of a run: that of most words, else of the first. Rows are already wrapped, so the first
 * word alone would flip a Hebrew paragraph's line that happens to start with an English term.
 */
function isRtl(text: string): boolean {
	let balance = 0;
	let first = 0;
	for (const word of text.split(/\s+/)) {
		const letter = LETTER.exec(word);
		if (!letter) continue;
		const direction = HEBREW.test(letter[0]) ? 1 : -1;
		first ||= direction;
		balance += direction;
	}
	return (balance || first) > 0;
}

/** The Hebrew rows of one terminal. */
export interface HebrewRows {
	/** A styled row in visual order; `caret` is its column on the logical row, -1 for none. */
	draw(row: string, caret?: number): Drawn;
	/**
	 * Text copied off the screen in logical order, or undefined when it was not drawn here: every
	 * Hebrew character drawn has a mark, and none returned has one. So other text is left alone, and a
	 * result is never restored again.
	 */
	restore(copied: string): string | undefined;
}

/** Visual-order rows over the system ICU; `mark` follows every Hebrew letter that is drawn. */
export function createRows(mark: string): HebrewRows {
	const { symbols: icu } = dlopen("/usr/lib/libicucore.dylib", {
		ubidi_open: { args: [], returns: "ptr" },
		ubidi_setPara: { args: ["ptr", "ptr", "i32", "u8", "ptr", "ptr"], returns: "void" },
		ubidi_getVisualMap: { args: ["ptr", "ptr", "ptr"], returns: "void" },
		ubidi_getLevelAt: { args: ["ptr", "i32"], returns: "u8" },
		u_charMirror: { args: ["i32"], returns: "i32" },
	});
	const bidi = icu.ubidi_open();
	const cache = new Map<string, CachedRow>();

	/** `run` in visual order; undefined if ICU refuses it. */
	function reorder(run: readonly Cell[]): Cell[] | undefined {
		const text = run.map(cell => cell.text).join("");
		const units = new Uint16Array(text.length);
		const owner = new Uint32Array(text.length);
		const starts: number[] = [];
		let at = 0;
		for (let i = 0; i < run.length; i++) {
			starts.push(at);
			for (let k = 0; k < run[i]!.text.length; k++, at++) {
				units[at] = text.charCodeAt(at);
				owner[at] = i;
			}
		}
		const error = new Int32Array(1);
		const map = new Int32Array(text.length);
		icu.ubidi_setPara(bidi, units, units.length, isRtl(text) ? 1 : 0, null, error);
		icu.ubidi_getVisualMap(bidi, map, error);
		if (error[0]! > 0) return undefined;
		const visual: Cell[] = [];
		const seen = new Set<number>();
		for (const unit of map) {
			const index = owner[unit]!;
			if (seen.has(index)) continue;
			seen.add(index);
			const cell = run[index]!;
			cell.rtl = (icu.ubidi_getLevelAt(bidi, starts[index]!) & 1) === 1;
			if (BIDI_CONTROL.test(cell.text)) cell.text = "";
			else if (cell.rtl && cell.text.length === 1) {
				cell.text = String.fromCharCode(icu.u_charMirror(cell.text.charCodeAt(0)));
			}
			if (HEBREW.test(cell.text)) cell.text += mark;
			visual.push(cell);
		}
		return visual;
	}

	/** The cells of `row` in visual order and its caret there; undefined for rows left as they are. */
	function layout(row: string, caret: number): { readonly cells: readonly Cell[]; readonly caret: number } | undefined {
		const cells = parse(row);
		if (!cells) return undefined;
		const blank = (i: number): boolean => cells[i]!.text === " ";
		const border = (i: number): boolean => {
			const { text, col } = cells[i]!;
			if (!BORDER.test(text)) return false;
			return text !== CARET_BAR || (col !== caret && (i === 0 || blank(i - 1)));
		};

		const out: Cell[] = [];
		let drawnCaret = caret;
		for (let from = 0; from < cells.length; ) {
			if (border(from)) {
				out.push(cells[from++]!);
				continue;
			}
			// A run ends at a border or a column gap; `end` is past its last nonblank cell.
			let to = from;
			let end = from;
			for (; to < cells.length && !border(to); to++) {
				if (!blank(to)) end = to + 1;
				else if (end > from && to - end + 1 >= COLUMN_GAP) break;
			}
			// Blanks typed before the caret belong to the text, not to the padding.
			while (end > from && end < cells.length && blank(end) && cells[end]!.col < caret && trailing(end)) end++;
			to = Math.max(to, end);
			const lead = LEAD.exec(
				cells
					.slice(from, end)
					.map(cell => cell.text)
					.join(""),
			)![0].length;
			let start = from;
			for (let length = 0; start < end && length < lead; start++) length += cells[start]!.text.length;
			const run = cells.slice(start, end);
			const visual = run.some(cell => HEBREW.test(cell.text)) ? reorder(run) : run;
			if (!visual) return undefined;
			out.push(...cells.slice(from, start));
			if (visual !== run) {
				const first = run[0]!.col;
				const last = run.at(-1)!;
				const logicalEnd = last.col + last.width;
				const index = caret >= first && caret <= logicalEnd ? run.findIndex(cell => cell.col >= caret) : -2;
				let col = first;
				for (const cell of visual) {
					cell.col = col;
					col += cell.width;
				}
				if (index !== -2) drawnCaret = caretColumn(run, index === -1 ? run.length : index);
			}
			out.push(...visual, ...cells.slice(end, to));
			from = to;
		}
		return { cells: out, caret: drawnCaret };

		/** Only blanks between `i` and the caret. */
		function trailing(i: number): boolean {
			for (; i < cells!.length && cells![i]!.col < caret; i++) if (!blank(i)) return false;
			return true;
		}
	}

	/** Logical text of `line` if it is (part of) a drawn row. */
	function lookup(line: string): string | undefined {
		for (const row of cache.values()) {
			const from = row.plain.indexOf(line);
			if (from === -1) continue;
			const picked: Cell[] = [];
			let at = 0;
			for (const cell of layout(row.source, row.sourceCaret)?.cells ?? []) {
				if (at >= from && at < from + line.length) picked.push(cell);
				at += cell.text.replace(MARKS, "").length;
			}
			return picked
				.sort((a, b) => a.index - b.index)
				.map(cell => cell.source)
				.join("");
		}
		return undefined;
	}

	return {
		draw(row, caret = -1) {
			if (!HEBREW.test(row)) return { row, caret };
			const key = `${caret} ${row}`;
			let drawn = cache.get(key);
			if (!drawn) {
				const visual = layout(row, caret);
				drawn = {
					row: visual ? serialize(visual.cells) : row,
					caret: visual ? visual.caret : caret,
					source: row,
					sourceCaret: caret,
					plain: visual ? visual.cells.map(cell => cell.text).join("").replace(MARKS, "") : "",
				};
				if (cache.size >= CACHE_ROWS) cache.delete(cache.keys().next().value!);
				cache.set(key, drawn);
			}
			return drawn;
		},
		restore(copied) {
			if (!HEBREW.test(copied) || UNMARKED.test(copied)) return undefined;
			// Another omp in this terminal may have drawn it: only one that knows part of it answers.
			let ours = false;
			const restored = copied
				.split("\n")
				.map(raw => {
					if (!HEBREW.test(raw)) return raw;
					const line = raw.replace(MARKS, "");
					const logical = lookup(line);
					if (logical !== undefined) {
						ours = true;
						return logical;
					}
					// Drawn too long ago: reordering a visual row gives its logical one back, bar rare mixes.
					return layout(line, -1)!.cells.map(cell => cell.text).join("").replace(MARKS, "");
				})
				.join("\n");
			return ours ? restored.replace(MARKS, "") : undefined;
		},
	};
}

/** Visual column of the caret before `run[index]`: the edge where the next typed letter appears. */
function caretColumn(run: readonly Cell[], index: number): number {
	const after = run[index];
	const before = run[index - 1];
	if (after?.text === CARET_BAR) return after.col;
	if (after?.rtl) return after.col + after.width;
	if (before?.rtl) return before.col;
	return after ? after.col : before!.col + before!.width;
}

/** `frame` with its Hebrew rows in visual order; the same object when it has none. */
export function renderFrame(frame: FramePlan, columns: number, hebrew: HebrewRows): FramePlan {
	const has = (rows: readonly (string | undefined)[] | undefined): boolean =>
		rows?.some(row => row !== undefined && HEBREW.test(row)) ?? false;
	const { history, viewport, fullscreen } = frame;
	if (!has(viewport) && !has(fullscreen) && !has(history?.rows) && !has(history?.originalRows)) return frame;

	let cursor = frame.cursor;
	const screen = (rows: readonly string[]): string[] =>
		rows.map((row, i) => {
			if (frame.cursor?.row !== i) return hebrew.draw(row).row;
			const drawn = hebrew.draw(row, frame.cursor.col);
			cursor = { row: i, col: Math.min(drawn.caret, columns - 1) };
			return drawn.row;
		});
	return {
		...frame,
		...(fullscreen ? { fullscreen: screen(fullscreen) } : { viewport: screen(viewport) }),
		...(history && {
			history: {
				...history,
				rows: history.rows.map(row => hebrew.draw(row).row),
				...(history.originalRows && {
					originalRows: history.originalRows.map(row => (row === undefined ? row : hebrew.draw(row).row)),
				}),
			},
		}),
		cursor,
	};
}

/** Output of a system command. UTF-8 whatever the session's locale. */
async function run(...command: string[]): Promise<string> {
	const child = Bun.spawn(command, {
		stdin: "ignore",
		stdout: "pipe",
		stderr: "ignore",
		env: { ...process.env, LC_ALL: "en_US.UTF-8" },
	});
	return new Response(child.stdout).text();
}

/** Put Hebrew copied off the screen of `app` back in logical order. */
function watchClipboard(app: string, hebrew: HebrewRows): void {
	// Loading AppKit registers NSPasteboard; the function itself is not called.
	dlopen("/System/Library/Frameworks/AppKit.framework/AppKit", { NSApplicationLoad: { args: [], returns: "bool" } });
	const { symbols: objc } = dlopen("/usr/lib/libobjc.A.dylib", {
		objc_getClass: { args: ["ptr"], returns: "ptr" },
		sel_registerName: { args: ["ptr"], returns: "ptr" },
		objc_msgSend: { args: ["ptr", "ptr", "ptr", "ptr"], returns: "ptr" },
		objc_autoreleasePoolPush: { args: [], returns: "ptr" },
		objc_autoreleasePoolPop: { args: ["ptr"], returns: "void" },
	});
	const c = (text: string) => Buffer.from(`${text}\0`);
	const send = (target: Pointer | null, selector: string, a: Pointer | Buffer | null = null, b: Pointer | null = null) =>
		objc.objc_msgSend(target, objc.sel_registerName(c(selector)), a, b);
	const nsString = (text: string) => send(objc.objc_getClass(c("NSString")), "stringWithUTF8String:", c(text));
	const board = send(objc.objc_getClass(c("NSPasteboard")), "generalPasteboard");

	let seen = send(board, "changeCount");
	setInterval(async () => {
		const count = send(board, "changeCount");
		if (count === seen) return;
		seen = count;
		const front = await run("lsappinfo", "info", "-only", "bundleid", (await run("lsappinfo", "front")).trim());
		if (!front.includes(`"${app}"`)) return;
		const logical = hebrew.restore(await run("pbpaste"));
		// No await from this check to the write: a newer copy is left alone and gets its own turn.
		if (logical === undefined || send(board, "changeCount") !== count) return;
		const pool = objc.objc_autoreleasePoolPush();
		send(board, "clearContents");
		send(board, "setString:forType:", nsString(logical), nsString("public.utf8-plain-text"));
		objc.objc_autoreleasePoolPop(pool);
	}, CLIPBOARD_POLL_MS).unref();
}

const INSTALLED = Symbol.for("hebrew-rtl.installed");

export default function hebrewRtl(_pi: ExtensionAPI): void {
	const terminal = TERMINALS[process.env.TERM_PROGRAM ?? ""];
	const prototype = FrameWriter.prototype as FrameWriter & { [INSTALLED]?: true };
	if (process.platform !== "darwin" || !terminal || prototype[INSTALLED]) return;
	prototype[INSTALLED] = true;
	const hebrew = createRows(terminal.mark);
	const { present, hold } = prototype;
	prototype.present = function (frame) {
		return present.call(this, renderFrame(frame, this.columns, hebrew));
	};
	prototype.hold = function (frame) {
		hold.call(this, renderFrame(frame, this.columns, hebrew));
	};
	watchClipboard(terminal.app, hebrew);
}
