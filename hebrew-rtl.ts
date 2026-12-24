/**
 * Readable Hebrew in Ghostty, which draws every row left to right (ghostty-org/ghostty#1442).
 *
 * Reorders Hebrew rows into visual order (Unicode bidi, macOS system ICU) just before omp's frame
 * writer puts them on screen. Display only: the prompt, session and model keep the logical text.
 *
 * omp has no hook for this, so it wraps `FrameWriter.present`/`hold` (internal API, may move in an
 * omp update). Active only in Ghostty; a terminal with its own bidi would reverse the text again.
 * Remove this file and restart omp to uninstall.
 */
import { dlopen, ptr } from "bun:ffi";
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
const CACHE_ROWS = 4096;

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

interface Cell {
	text: string;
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
			cells.push({ text: segment, width, sgr, link, col, rtl: false });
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

/** Draws a styled row in visual order; `caret` is its column on the logical row, -1 for none. */
export type RowRenderer = (row: string, caret?: number) => Drawn;

/** Visual-order row renderer over the system ICU. */
export function createRenderer(): RowRenderer {
	const { symbols: icu } = dlopen("/usr/lib/libicucore.dylib", {
		ubidi_open: { args: [], returns: "ptr" },
		ubidi_setPara: { args: ["ptr", "ptr", "i32", "u8", "ptr", "ptr"], returns: "void" },
		ubidi_getVisualMap: { args: ["ptr", "ptr", "ptr"], returns: "void" },
		ubidi_getLevelAt: { args: ["ptr", "i32"], returns: "u8" },
		u_charMirror: { args: ["i32"], returns: "i32" },
	});
	const bidi = icu.ubidi_open();
	const cache = new Map<string, Drawn>();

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
		icu.ubidi_setPara(bidi, ptr(units), units.length, isRtl(text) ? 1 : 0, null, ptr(error));
		icu.ubidi_getVisualMap(bidi, ptr(map), ptr(error));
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
			visual.push(cell);
		}
		return visual;
	}

	function draw(row: string, caret: number): Drawn {
		const same = { row, caret };
		const cells = parse(row);
		if (!cells) return same;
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
			if (!visual) return same;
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
		return { row: serialize(out), caret: drawnCaret };

		/** Only blanks between `i` and the caret. */
		function trailing(i: number): boolean {
			for (; i < cells!.length && cells![i]!.col < caret; i++) if (!blank(i)) return false;
			return true;
		}
	}

	return (row, caret = -1) => {
		if (!HEBREW.test(row)) return { row, caret };
		const key = `${caret} ${row}`;
		let drawn = cache.get(key);
		if (!drawn) {
			drawn = draw(row, caret);
			if (cache.size >= CACHE_ROWS) cache.delete(cache.keys().next().value!);
			cache.set(key, drawn);
		}
		return drawn;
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
export function renderFrame(frame: FramePlan, columns: number, render: RowRenderer): FramePlan {
	const has = (rows: readonly (string | undefined)[] | undefined): boolean =>
		rows?.some(row => row !== undefined && HEBREW.test(row)) ?? false;
	const { history, viewport, fullscreen } = frame;
	if (!has(viewport) && !has(fullscreen) && !has(history?.rows) && !has(history?.originalRows)) return frame;

	let cursor = frame.cursor;
	const screen = (rows: readonly string[]): string[] =>
		rows.map((row, i) => {
			if (frame.cursor?.row !== i) return render(row).row;
			const drawn = render(row, frame.cursor.col);
			cursor = { row: i, col: Math.min(drawn.caret, columns - 1) };
			return drawn.row;
		});
	return {
		...frame,
		...(fullscreen ? { fullscreen: screen(fullscreen) } : { viewport: screen(viewport) }),
		...(history && {
			history: {
				...history,
				rows: history.rows.map(row => render(row).row),
				...(history.originalRows && {
					originalRows: history.originalRows.map(row => (row === undefined ? row : render(row).row)),
				}),
			},
		}),
		cursor,
	};
}

/** Unwrapped methods, kept on the prototype so a reload replaces the wrapper instead of stacking one. */
const ORIGINAL = Symbol.for("hebrew-rtl.original");
type Methods = Pick<FrameWriter, "present" | "hold">;

export default function hebrewRtl(_pi: ExtensionAPI): void {
	if (process.platform !== "darwin" || process.env.TERM_PROGRAM !== "ghostty") return;
	const prototype = FrameWriter.prototype as FrameWriter & { [ORIGINAL]?: Methods };
	const original = (prototype[ORIGINAL] ??= { present: prototype.present, hold: prototype.hold });
	const render = createRenderer();
	prototype.present = function (frame) {
		return original.present.call(this, renderFrame(frame, this.columns, render));
	};
	prototype.hold = function (frame) {
		original.hold.call(this, renderFrame(frame, this.columns, render));
	};
}
