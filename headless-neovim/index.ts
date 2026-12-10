import {
  CustomEditor,
  type ExtensionAPI,
  type KeybindingsManager,
} from '@earendil-works/pi-coding-agent';
import { decodeMultiStream, encode } from '@msgpack/msgpack';
import {
  spawn,
  spawnSync,
  type ChildProcessWithoutNullStreams,
} from 'node:child_process';
import {
  CURSOR_MARKER,
  decodePrintableKey,
  matchesKey,
  parseKey,
  renderFakeCursor,
  truncateToWidth,
  type EditorTheme,
  type SelectList,
  type TUI,
  type TuiMouseEvent,
  type TuiMouseEventResult,
} from '@earendil-works/pi-tui';

/** Mirror the hard-coded 500ms ceiling Pi uses for the double-click latency. */
const DOUBLE_CLICK_DELAY_MS = 500;

/** Return true if there is an invocable program called `nvim` on the PATH. */
function hasNvim() {
  return spawnSync('nvim', ['--version'], { stdio: 'ignore' }).status === 0;
}

type Mode = 'NORMAL' | 'INSERT' | 'VISUAL' | 'LINE' | 'BLOCK';
type Pending = { resolve: (v: unknown) => void; reject: (e: unknown) => void };
type WarningLogger = (message: string) => void;
type Cell = readonly [text: string, highlight: number];
type Highlight = { ansi: string; endOfBuffer: boolean };

/** A single Neovim UI grid, with no knowledge of buffer lines or selections. */
export class NvimGrid {
  private cells: Cell[][] = [];
  private highlights = new Map<number, Highlight>();
  private cursor = [0, 0];
  private busy = false;
  private hiddenAbove = 0;
  private hiddenBelow = 0;
  // Publish only complete frames; RPC notifications can split a redraw across batches.
  frame = {
    cells: [] as Cell[][],
    highlights: new Map<number, Highlight>(),
    cursor: [0, 0], busy: false, hiddenAbove: 0, hiddenBelow: 0,
  };

  update(events: [string, ...unknown[][]][]): boolean {
    let flushed = false;
    for (const [event, ...calls] of events) {
      for (const args of calls) {
        switch (event) {
          case 'grid_resize': {
            const [, width, height] = args as number[];
            this.cells = Array.from({ length: height! }, () =>
              Array.from({ length: width! }, (): Cell => [' ', 0]));
            break;
          }
          case 'grid_clear':
            this.cells = this.cells.map(row => row.map((): Cell => [' ', 0]));
            break;
          case 'grid_line': {
            const [, row, start, cells] = args as [number, number, number,
              [string, number?, number?][]];
            let col = start;
            let highlight = 0;
            for (const [text, id, repeat = 1] of cells) {
              highlight = id ?? highlight;
              for (let i = 0; i < repeat; i++) this.cells[row]![col++] = [text, highlight];
            }
            break;
          }
          case 'grid_scroll': {
            const [, top, bottom, left, right, rows, cols] = args as number[];
            const old = this.cells.map(row => row.slice());
            for (let row = top!; row < bottom!; row++) {
              for (let col = left!; col < right!; col++) {
                const sourceRow = row + rows!;
                const sourceCol = col + cols!;
                if (sourceRow >= top! && sourceRow < bottom! &&
                    sourceCol >= left! && sourceCol < right!) {
                  this.cells[row]![col] = old[sourceRow]![sourceCol]!;
                }
              }
            }
            break;
          }
          case 'hl_attr_define': {
            const [id, attrs, , info] = args as [number,
              Record<string, number | boolean>, unknown, { ui_name?: string }[]];
            const codes = ['0'];
            for (const [name, code] of Object.entries({
              bold: 1, dim: 2, italic: 3, underline: 4, reverse: 7, strikethrough: 9,
            })) if (attrs[name]) codes.push(String(code));
            for (const [name, code] of [['foreground', 38], ['background', 48]] as const) {
              const color = attrs[name];
              if (typeof color === 'number' && color >= 0)
                codes.push(`${code};2;${color >> 16 & 255};${color >> 8 & 255};${color & 255}`);
            }
            this.highlights.set(id, {
              ansi: `\x1b[${codes.join(';')}m`,
              endOfBuffer: info.some(item => item.ui_name === 'EndOfBuffer'),
            });
            break;
          }
          case 'win_viewport': {
            const [, , top, bottom, , , count] = args as number[];
            this.hiddenAbove = top!;
            this.hiddenBelow = Math.max(0, count! - bottom!);
            break;
          }
          case 'grid_cursor_goto':
            this.cursor = (args as number[]).slice(1, 3);
            break;
          case 'busy_start': this.busy = true; break;
          case 'busy_stop': this.busy = false; break;
          case 'flush': {
            // Trim Neovim's filler, not whitespace: real trailing blank lines must remain.
            const end = this.cells.findIndex(row =>
              row.every(([, id]) => this.highlights.get(id)?.endOfBuffer));
            this.frame = {
              cells: this.cells.slice(0, end < 0 ? undefined : end).map(row => row.slice()),
              highlights: new Map(this.highlights),
              cursor: this.cursor, busy: this.busy,
              hiddenAbove: this.hiddenAbove, hiddenBelow: this.hiddenBelow,
            };
            flushed = true;
            break;
          }
        }
      }
    }
    return flushed;
  }

  /** Neovim's minimum width is 12; narrower components crop around its cursor. */
  leftColumn(width: number): number {
    return Math.max(0, this.frame.cursor[1]! - width + 1);
  }

  render(width: number, focused: boolean): string[] {
    const { cells, highlights, cursor: [cursorRow, cursorCol], busy } = this.frame;
    const left = this.leftColumn(width);
    return cells.map((row, y) => {
      let line = '';
      let prior = -1;
      for (let x = left; x < left + width; x++) {
        const [text, id] = row[x] ?? [' ', 0];
        if (id !== prior) line += highlights.get(id)?.ansi ?? '\x1b[0m';
        // Do not emit half a wide character at either edge of a cropped frame.
        const cell = (x === left && text === '') ||
          (x === left + width - 1 && row[x + 1]?.[0] === '') ? ' ' : text;
        if (!busy && y === cursorRow && x === cursorCol) {
          if (focused) line += CURSOR_MARKER;
          line += renderFakeCursor(cell);
          prior = -1;
        } else {
          line += cell;
          prior = id;
        }
      }
      return line + '\x1b[0m';
    });
  }
}

// Tmux surrounds pasted text with these CSI markers.
const BRACKETED_PASTE_START = '\x1b[200~';
const BRACKETED_PASTE_END = '\x1b[201~';

class Nvim {
  private process: ChildProcessWithoutNullStreams;
  private id = 1;
  private pending = new Map<number, Pending>();
  private ready: Promise<void>;
  private warn: WarningLogger;

  readonly grid = new NvimGrid();
  private redraw: () => void;

  constructor(warn: WarningLogger, redraw: () => void) {
    this.warn = warn;
    this.redraw = redraw;
    this.process = spawn('nvim', ['--clean', '-n', '--embed'], {
      stdio: 'pipe',
    });
    void this.readLoop();
    this.process.stderr.on('data', () => { });
    this.process.on('exit', () => {
      for (const p of this.pending.values()) p.reject(new Error('nvim exited'));
      this.pending.clear();
    });
    this.ready = this.init();
  }

  private async readLoop() {
    for await (const msg of decodeMultiStream(
      this.process.stdout as AsyncIterable<Uint8Array>,
    ))
      this.onMsg(msg);
  }

  private onMsg(msg: unknown) {
    if (!Array.isArray(msg)) return;
    if (msg[0] === 2 && msg[1] === 'redraw') {
      if (this.grid.update(msg[2])) this.redraw();
      return;
    }
    if (msg[0] !== 1) return;
    const p = this.pending.get(msg[1]);
    if (!p) return;
    this.pending.delete(msg[1]);
    if (msg[2]) p.reject(new Error(String(msg[2])));
    else p.resolve(msg[3]);
  }

  call(method: string, args: unknown[] = []) {
    const id = this.id++;
    this.process.stdin.write(encode([0, id, method, args]));
    return new Promise<unknown>((resolve, reject) =>
      this.pending.set(id, { resolve, reject }),
    );
  }

  async init() {
    await this.call('nvim_ui_attach', [80, 7, {
      ext_linegrid: true, ext_hlstate: true, ext_messages: true, ext_termcolors: true,
    }]);
    await this.call('nvim_command', [
      'set noswapfile undofile& viminfo= shada= virtualedit=block selection=inclusive ' +
      'laststatus=0 showtabline=0 noshowmode noruler noshowcmd cmdheight=0 ' +
      'wrap linebreak breakindent& showbreak= scrolloff=0',
    ]);
    await this.call('nvim_command', ['highlight Visual guifg=NONE guibg=NONE gui=reverse']);
    // Disable command-line entry and certain quit, suspend, file, and window-related commands
    // which don't make sense to support in a prompt editor.
    for (const key of [
      ':', '/', '?', 'q:', 'q/', 'q?',
      'ZZ', 'ZQ', '<C-Z>',
      'gf', 'gF', '[f', ']f', '<C-^>', 'K',
      ...[
        's', 'S', '<C-S>', 'v', '<C-V>', 'n', '<C-N>', '^', '<C-^>',
        'q', '<C-Q>',
        'f', 'F', '<C-F>', 'd', '<C-D>', 'i', '<C-I>', ']', '<C-]>', '}',
        'gf', 'gF', 'g]', 'g<C-]>', 'g}',
        '<C-G>f', '<C-G>F', '<C-G>]', '<C-G><C-]>', '<C-G>}',
      ].map(key => `<C-W>${key}`),
    ]) {
      await this.call('nvim_command', [`noremap ${key} <Nop>`]);
    }
    await this.call('nvim_command', ['enew']);
    await this.call('nvim_command', ['startinsert!']);
  }

  async setText(text: string, cursor?: { line: number; col: number }) {
    const lines = text.split('\n');
    await this.ready;
    // Cancel any command synchronously waiting for another key by sending Escape
    // before using deferred APIs.
    if (cursor || await this.wouldBlock()) {
      await this.call('nvim_input', ['\x1b']);
    }
    await this.call('nvim_buf_set_lines', [0, 0, -1, true, lines]);
    if (cursor) {
      const line = lines[cursor.line] ?? '';
      await this.call('nvim_win_set_cursor', [
        0, [cursor.line + 1, Buffer.byteLength(line.slice(0, cursor.col))],
      ]);
      await this.call('nvim_command', [cursor.col < line.length ? 'startinsert' : 'startinsert!']);
    }
  }

  private async wouldBlock(): Promise<boolean> {
    return ((await this.call('nvim_get_mode')) as { blocking: boolean }).blocking;
  }

  async input(data: string): Promise<boolean> {
    await this.ready;
    const printable = decodePrintableKey(data);
    const key = parseKey(data);
    if (printable !== undefined) {
      data = printable.replaceAll('<', '<LT>');
    } else if (key !== undefined) {
      // Keep a trailing '+' intact when it is the key itself.
      const parts = key.split(/\+(?=.)/);
      const name = parts.pop()!;
      const aliases: Record<string, string> = {
        escape: 'Esc',
        enter: 'CR',
        backspace: 'BS',
        delete: 'Del',
        '<': 'LT',
      };
      const modifiers = parts
        .map(part => `${part[0]!.toUpperCase()}-`)
        .join('');
      data =
        modifiers || name.length > 1
          ? `<${modifiers}${aliases[name] ?? name}>`
          : name.replaceAll('<', '<LT>');
    } else {
      // Unknown terminal sequences must never become Normal-mode commands.
      if (data.includes('\x1b')) return this.wouldBlock();
      data = data.replaceAll('<', '<LT>');
    }
    await this.call('nvim_input', [data]);
    return this.wouldBlock();
  }

  async paste(text: string): Promise<boolean> {
    await this.ready;
    await this.call('nvim_paste', [text, true, -1]);
    return this.wouldBlock();
  }

  async click(row: number, col: number): Promise<boolean> {
    await this.ready;
    for (const action of ['press', 'release'])
      await this.call('nvim_input_mouse', ['left', action, '', 1, row, col]);
    return this.wouldBlock();
  }

  async resize(width: number, height: number): Promise<boolean> {
    await this.ready;
    if (await this.wouldBlock()) return false;
    await this.call('nvim_ui_try_resize', [Math.max(12, width), height]);
    return true;
  }

  /**
   * Convert a Neovim mode indicator value to an extension-native {@link Mode} label.
   *
   * Neovim uses dozens of distinct indicators to provide detail
   * beyond the 5 modes users are familiar with.
   * For instance, `n` means "normal" Normal mode,
   * whereas `ntT` means Normal mode entered from Terminal mode with CTRL-\ CTRL-O.
   */
  private modeLabel(mode: string): Mode {
    if (mode.startsWith('n')) return 'NORMAL';
    if (mode.startsWith('i') || mode.startsWith('R')) return 'INSERT';
    if (mode.startsWith('v') || mode.startsWith('s')) return 'VISUAL';
    if (mode.startsWith('V') || mode.startsWith('S')) return 'LINE';
    if (mode.startsWith('\x16') || mode.startsWith('\x13')) return 'BLOCK';
    this.warn(`Unrecognized Neovim mode indicator: ${mode}`);
    return 'NORMAL';
  }

  async snapshot() {
    const [lines, cur, nvimMode] =
      await Promise.all([
        this.call('nvim_buf_get_lines', [0, 0, -1, true]),
        this.call('nvim_win_get_cursor', [0]),
        this.call('nvim_get_mode', []),
      ]);
    const mode = this.modeLabel((nvimMode as { mode: string }).mode);
    const text = (lines as string[]).join('\n');
    return {
      text,
      line: ((cur as number[])[0] ?? 1) - 1,
      col: (cur as number[])[1] ?? 0,
      mode,
    };
  }

  quit() {
    this.call('nvim_command', ['qa!']).catch(() => { });
  }
}

export class NvimEditor extends CustomEditor {
  private mode: Mode = 'INSERT';
  private lastEscapeTime = -Infinity;
  private nvim: Nvim;
  private kb: KeybindingsManager;
  private queue = Promise.resolve();
  // Invalidates a snapshot if Pi replaces the text while the snapshot is pending.
  private snapshotGeneration = 0;
  private nvimSize = '';
  private isPasting = false;
  private nvimPasteBuffer = '';

  constructor(
    tui: TUI,
    theme: EditorTheme,
    keybindings: KeybindingsManager,
    warn: WarningLogger = () => { },
  ) {
    super(tui, theme, keybindings, { embedWorkingStatus: true });
    this.kb = keybindings;
    this.nvim = new Nvim(warn, () => this.tui.requestRender());
    void this.enqueue(() => this.nvim.setText(this.getText(), this.getCursor()));
  }

  private enqueue(action: () => Promise<unknown>) {
    this.queue = this.queue.then(action).then(
      () => undefined,
      () => undefined,
    );
    return this.queue;
  }

  private syncText(text: string, startInsert = false) {
    this.snapshotGeneration++;
    const cursor = startInsert ? this.getCursor() : undefined;
    if (startInsert) this.mode = 'INSERT';
    void this.enqueue(() => this.nvim.setText(text, cursor));
  }

  override setText(text: string): void {
    super.setText(text);
    this.syncText(this.getText(), true);
  }

  override insertTextAtCursor(text: string): void {
    super.insertTextAtCursor(text);
    this.syncText(this.getText(), true);
  }

  override handleInput(data: string): void {
    if (!this.isPasting && matchesKey(data, 'escape')) {
      const previousEscapeTime = this.lastEscapeTime;
      this.lastEscapeTime = Date.now();
      // Only the first Esc in a rapid sequence belongs to Neovim.
      if (this.lastEscapeTime - previousEscapeTime < DOUBLE_CLICK_DELAY_MS) {
        super.handleInput('\x1b');
      } else {
        this.processNvim(() => this.nvim.input(data));
      }
      return;
    }
    this.lastEscapeTime = -Infinity;

    if (data.includes(BRACKETED_PASTE_START)) {
      this.isPasting = true;
      this.nvimPasteBuffer = '';
      data = data.replaceAll(BRACKETED_PASTE_START, '');
    }
    if (this.isPasting) {
      const priorBufferLength = this.nvimPasteBuffer.length;
      this.nvimPasteBuffer += data;
      const endIndex = this.nvimPasteBuffer.indexOf(
        BRACKETED_PASTE_END,
        Math.max(priorBufferLength - BRACKETED_PASTE_END.length, 0),
      );
      if (endIndex === -1) return;
      const pasteText = this.nvimPasteBuffer.slice(0, endIndex);
      const remaining = this.nvimPasteBuffer.slice(
        endIndex + BRACKETED_PASTE_END.length,
      );
      this.isPasting = false;
      this.nvimPasteBuffer = '';
      if (pasteText.length > 0) {
        this.processNvim(() => this.nvim.paste(pasteText));
      }
      if (remaining.length > 0) this.handleInput(remaining);
      return;
    }

    if (this.onExtensionShortcut?.(data)) return;

    // Normally in Vim:
    // - Ctrl+o:
    //   * Normal mode: jump backward through the jumplist
    //   * Insert mode: temporarily switch to Normal mode
    // - Ctrl+t:
    //   * Normal mode: jump backward through the tag stack (i.e. "ctags")
    //   * Insert mode: indent the current line
    //
    // All these key combinations are preserved in Normal mode,
    // but overridden in Insert mode to be passed as-is to pi,
    // which by default:
    // - Ctrl+o: toggle tool output expansion
    // - Ctrl+t: toggle thinking block visibility
    // The shortcuts below also cover model selection, external editing,
    // message copying, suspension, clearing the editor, and image pasting.
    // Shift makes these Pi shortcuts available in Normal mode as well.
    const vimCtrl = ['o', 't', 'l', 'g', 'x', 'z', 'c', 'v', 'd'] as const;
    for (const key of vimCtrl) {
      if (matchesKey(data, `ctrl+shift+${key}`)) {
        super.handleInput(String.fromCharCode(key.charCodeAt(0) - 96));
        // Pi deletes forward directly in its own buffer rather than calling setText.
        if (key === 'd') this.syncText(this.getText());
        return;
      }
    }
    // `Alt+Up` normally edits Pi's queued messages.
    // Provide this shifted alias as an alternative.
    if (matchesKey(data, 'shift+alt+up')) {
      super.handleInput('\x1b[1;3A');
      return;
    }
    const reservedForNvim =
      (this.mode !== 'INSERT' && this.mode !== 'NORMAL') ||
      matchesKey(data, 'ctrl+p') || matchesKey(data, 'ctrl+n') ||
      (this.mode === 'NORMAL' && (matchesKey(data, 'alt+up') ||
        vimCtrl.some(k => (k !== 'd' || this.getText() !== '') && matchesKey(data, `ctrl+${k}`))));
    if (!reservedForNvim && (['app.clipboard.pasteImage', 'app.exit',
        ...this.actionHandlers.keys()] as const).some(a => this.kb.matches(data, a))) {
      const before = this.getText();
      super.handleInput(data);
      if (this.kb.matches(data, 'app.exit') && this.getText() !== before) {
        this.syncText(this.getText());
      }
      return;
    }
    const isEnter = matchesKey(data, 'enter');
    if (isEnter && (this.mode === 'NORMAL' || this.mode === 'INSERT')) {
      super.handleInput(data);
      this.syncText(this.getText(), true);
      return;
    }
    if (this.mode === 'INSERT' && matchesKey(data, 'shift+enter')) {
      super.handleInput('\n');
      this.syncText(this.getText(), true);
      return;
    }
    this.processNvim(() => this.nvim.input(data));
  }

  private processNvim(f: () => Promise<boolean>) {
    const generation = this.snapshotGeneration;
    void this.enqueue(async () => {
      // Deferred APIs can block while Neovim is waiting for another key.
      // Skip the snapshot so the next queued key can complete the command.
      if (await f()) return;

      const snapshotted = await this.nvim.snapshot();
      if (generation !== this.snapshotGeneration) return;
      this.mode = snapshotted.mode;
      const changed = this.getText() !== snapshotted.text;
      // Pi is a submission/shortcut bridge, not a second editor of Neovim's text.
      // Its setText() would normalize tabs and build a redundant undo history.
      this.piEditor.cancelAutocomplete();
      this.piEditor.state.lines = snapshotted.text.split('\n');
      this.moveCursorTo(snapshotted.line, snapshotted.col);
      if (changed) this.onChange?.(snapshotted.text);
      this.tui.requestRender();
    });
  }

  /** The private Pi bridge is isolated here; no Pi text-layout internals are used. */
  private get piEditor() {
    return this as unknown as {
      state: { lines: string[]; cursorLine: number; cursorCol: number };
      autocompleteState: unknown;
      autocompleteList?: SelectList;
      renderedVisibleLineCount: number;
      renderedAutocompleteHeight: number;
      cancelAutocomplete(): void;
    };
  }

  private moveCursorTo(line: number, col: number) {
    const editor = this.piEditor;
    editor.state.cursorLine = line;
    // Neovim's byte offset is at a UTF-8 character boundary; Pi expects UTF-16.
    editor.state.cursorCol = Buffer.from(editor.state.lines[line] ?? '')
      .subarray(0, col).toString().length;
  }

  private dimensions(width: number) {
    const padding = Math.min(this.getPaddingX(), Math.max(0, Math.floor((width - 1) / 2)));
    return { padding, contentWidth: Math.max(1, width - 2 * padding) };
  }

  override handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    const count = this.piEditor.renderedVisibleLineCount;
    if (event.y >= count + 2) return super.handleMouse(event);
    // Preserve Pi's transcript drag-to-copy; only a completed click belongs to Neovim.
    if (event.type !== 'click' || event.button !== 'left') return undefined;
    if (event.y > 0 && event.y <= count) {
      const { padding, contentWidth } = this.dimensions(event.width);
      const col = Math.max(0, Math.min(contentWidth - 1, event.x - padding)) +
        this.nvim.grid.leftColumn(contentWidth);
      this.processNvim(() => this.nvim.click(event.y - 1, col));
    }
    return { handled: true, focus: true };
  }

  override render(width: number): string[] {
    const { padding, contentWidth } = this.dimensions(width);
    const height = Math.max(5, Math.floor(this.tui.terminal.rows * 0.3));
    const size = `${contentWidth}x${height}`;
    if (size !== this.nvimSize) {
      this.nvimSize = size;
      void this.enqueue(async () => {
        if (!await this.nvim.resize(contentWidth, height) && this.nvimSize === size)
          this.nvimSize = '';
      });
    }

    const { hiddenAbove, hiddenBelow } = this.nvim.grid.frame;
    const body = this.nvim.grid.render(contentWidth, this.focused).map(line =>
      ' '.repeat(padding) + line + ' '.repeat(padding));
    const editor = this.piEditor;
    const menu = editor.autocompleteState ? editor.autocompleteList?.render(contentWidth) ?? [] : [];
    editor.renderedVisibleLineCount = body.length;
    editor.renderedAutocompleteHeight = menu.length;
    const label = ` ${this.mode} `;
    const bottom = this.renderBottomBorder(width, hiddenBelow);
    return [
      this.renderTopBorder(width, hiddenAbove),
      ...body,
      width >= label.length + 2 ?
        truncateToWidth(bottom, width - label.length - 2, '') + label + this.borderColor('──') : bottom,
      ...menu.map(line => ' '.repeat(padding) +
        truncateToWidth(line, contentWidth, '', true) + ' '.repeat(padding)),
    ];
  }

  dispose() {
    this.nvim.quit();
  }
}

export default function(pi: ExtensionAPI) {
  let editor: NvimEditor | undefined;
  pi.on('session_start', (_event, ctx) => {
    if (ctx.mode !== 'tui') return;
    if (!hasNvim())
      return ctx.ui.notify(
        'pi-headless-neovim: nvim not found on PATH',
        'warning',
      );
    ctx.ui.setEditorComponent(
      (tui, theme, kb) =>
      (editor = new NvimEditor(tui, theme, kb, message =>
        ctx.ui.notify(message, 'warning'),
      )),
    );
  });
  pi.on('session_shutdown', (_event, ctx) => {
    editor?.dispose();
    ctx.ui.setEditorComponent((editor = undefined));
  });
}
