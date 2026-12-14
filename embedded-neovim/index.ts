import {
  CustomEditor,
  type ExtensionAPI,
  type KeybindingsManager,
} from '@earendil-works/pi-coding-agent';
import {decodeMultiStream, encode} from '@msgpack/msgpack';
import {
  spawn,
  spawnSync,
  type ChildProcessWithoutNullStreams,
} from 'node:child_process';
import {
  CURSOR_MARKER,
  decodePrintableKey,
  getSelectPageIndex,
  matchesKey,
  parseKey,
  renderFakeCursor,
  truncateToWidth,
  visibleWidth,
  type AutocompleteProvider,
  type EditorTheme,
  type TUI,
  type TuiMouseEvent,
  type TuiMouseEventResult,
} from '@earendil-works/pi-tui';

/** Mirror the hard-coded 500ms ceiling Pi uses for the double-click latency. */
const DOUBLE_CLICK_DELAY_MS = 500;

/**
 * Cap how many recent prompts feed keyword completion
 * so suggestions stay relevant without unbounded RPC payloads.
 */
const COMPLETION_HISTORY_LIMIT = 10;

/** Return true if there is an invocable program called `nvim` on the PATH. */
function hasNvim() {
  return spawnSync('nvim', ['--version'], {stdio: 'ignore'}).status === 0;
}

type Mode = 'NORMAL' | 'INSERT' | 'VISUAL' | 'LINE' | 'BLOCK';
type Pending = {resolve: (v: unknown) => void; reject: (e: unknown) => void};
type WarningLogger = (message: string) => void;
type Cell = readonly [text: string, highlight: number];
type Highlight = {ansi: string; endOfBuffer: boolean};

/** A single Neovim UI grid, with no knowledge of buffer lines or selections. */
export class NvimGrid {
  private cells: Cell[][] = [[[' ', 0]]];
  private highlights = new Map<number, Highlight>();
  private cursor = [0, 0];
  private cursorShapes: number[] = [];
  private modeIdx = 0;
  private busy = false;
  private hiddenAbove = 0;
  private hiddenBelow = 0;
  // Publish only complete frames; RPC notifications can split a redraw across batches.
  frame = {
    cells: [[[' ', 0]]] as Cell[][],
    highlights: new Map<number, Highlight>(),
    cursor: [0, 0],
    cursorShape: 0,
    busy: false,
    hiddenAbove: 0,
    hiddenBelow: 0,
  };

  update(events: [string, ...unknown[][]][]): boolean {
    let flushed = false;
    for (const [event, ...calls] of events) {
      for (const args of calls) {
        switch (event) {
          case 'grid_resize': {
            const [, width, height] = args as number[];
            this.cells = Array.from({length: height!}, () =>
              Array.from({length: width!}, (): Cell => [' ', 0]),
            );
            break;
          }
          case 'grid_clear':
            this.cells = this.cells.map(row => row.map((): Cell => [' ', 0]));
            break;
          case 'grid_line': {
            const [, row, start, cells] = args as [
              number,
              number,
              number,
              [string, number?, number?][],
            ];
            let col = start;
            let highlight = 0;
            for (const [text, id, repeat = 1] of cells) {
              highlight = id ?? highlight;
              for (let i = 0; i < repeat; i++)
                this.cells[row]![col++] = [text, highlight];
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
                if (
                  sourceRow >= top! &&
                  sourceRow < bottom! &&
                  sourceCol >= left! &&
                  sourceCol < right!
                ) {
                  this.cells[row]![col] = old[sourceRow]![sourceCol]!;
                }
              }
            }
            break;
          }
          case 'hl_attr_define': {
            const [id, , attrs, info] = args as [
              number,
              unknown,
              Record<string, number | boolean>,
              {ui_name?: string}[],
            ];
            const codes = ['0'];
            for (const [name, code] of Object.entries({
              bold: 1,
              dim: 2,
              italic: 3,
              underline: 4,
              reverse: 7,
              strikethrough: 9,
            }))
              if (attrs[name]) codes.push(String(code));
            for (const [name, code] of [
              ['foreground', 38],
              ['background', 48],
            ] as const) {
              const color = attrs[name];
              if (typeof color === 'number' && color >= 0)
                codes.push(`${code};5;${color}`);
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
          case 'mode_info_set': {
            const [enabled, infos] = args as [
              boolean,
              {
                cursor_shape?: 'block' | 'horizontal' | 'vertical';
                blinkon?: number;
                blinkoff?: number;
              }[],
            ];
            this.cursorShapes = enabled
              ? infos.map(({cursor_shape: s, blinkon, blinkoff}) => {
                  const shape = s && {block: 1, horizontal: 3, vertical: 5}[s];
                  return shape ? shape + (blinkon && blinkoff ? 0 : 1) : 0;
                })
              : [];
            break;
          }
          case 'mode_change':
            this.modeIdx = (args as [string, number])[1];
            break;
          case 'grid_cursor_goto':
            this.cursor = (args as number[]).slice(1, 3);
            break;
          case 'busy_start':
            this.busy = true;
            break;
          case 'busy_stop':
            this.busy = false;
            break;
          case 'flush': {
            // Trim Neovim's filler, not whitespace: real trailing blank lines must remain.
            const end =
              this.cells.findLastIndex(row =>
                row.some(([, id]) => !this.highlights.get(id)?.endOfBuffer),
              ) + 1;
            this.frame = {
              cells: this.cells.slice(0, end).map(row => row.slice()),
              highlights: new Map(this.highlights),
              cursor: this.cursor,
              cursorShape: this.cursorShapes[this.modeIdx] ?? 0,
              busy: this.busy,
              hiddenAbove: this.hiddenAbove,
              hiddenBelow: this.hiddenBelow,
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
    const {
      cells,
      highlights,
      cursor: [cursorRow, cursorCol],
      busy,
    } = this.frame;
    const left = this.leftColumn(width);
    return cells.map((row, y) => {
      let line = '';
      let prior = -1;
      for (let x = left; x < left + width; x++) {
        const [text, id] = row[x] ?? [' ', 0];
        if (id !== prior) line += highlights.get(id)?.ansi ?? '\x1b[0m';
        // Do not emit half a wide character at either edge of a cropped frame.
        const cell =
          (x === left && text === '') ||
          (x === left + width - 1 && row[x + 1]?.[0] === '')
            ? ' '
            : text;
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
  lines = [''];
  cursor = [0, 0];
  canSubmit = true;
  private redraw: () => void;

  constructor(warn: WarningLogger, redraw: () => void) {
    this.warn = warn;
    this.redraw = redraw;
    this.process = spawn('nvim', ['--clean', '-n', '--embed'], {
      stdio: 'pipe',
    });
    this.readLoop().catch(() => {});
    this.process.stdin.on('error', () => {});
    this.process.stderr.on('data', () => {});
    this.process.on('exit', () => {
      for (const p of this.pending.values()) p.reject(new Error('nvim exited'));
      this.pending.clear();
    });
    this.ready = this.init();
    this.ready.catch(() => {});
  }

  private async readLoop() {
    for await (const msg of decodeMultiStream(
      this.process.stdout as AsyncIterable<Uint8Array>,
    ))
      this.onMsg(msg);
  }

  private onMsg(msg: unknown) {
    if (!Array.isArray(msg)) return;
    if (msg[0] === 2) {
      if (msg[1] === 'nvim_buf_lines_event') {
        const [, tick, first, last, data] = msg[2] as [
          unknown,
          unknown,
          number,
          number,
          string[],
        ];
        if (tick !== null)
          this.lines = [
            ...this.lines.slice(0, first),
            ...data,
            ...this.lines.slice(last),
          ];
        return;
      } else if (msg[1] === 'redraw') {
        for (const [event, ...calls] of msg[2] as [string, ...number[][]][])
          if (event === 'win_viewport') this.cursor = calls.at(-1)!.slice(4, 6);
        if (this.grid.update(msg[2])) this.redraw();
        return;
      }
    }
    if (msg[0] !== 1) return;
    const p = this.pending.get(msg[1]);
    if (!p) return;
    this.pending.delete(msg[1]);
    if (msg[2]) p.reject(new Error(String(msg[2])));
    else p.resolve(msg[3]);
  }

  call(method: string, args: unknown[] = []) {
    if (this.process.exitCode !== null || this.process.killed)
      return Promise.reject(new Error('nvim exited'));
    const id = this.id++;
    this.process.stdin.write(encode([0, id, method, args]));
    return new Promise<unknown>((resolve, reject) =>
      this.pending.set(id, {resolve, reject}),
    );
  }

  async init() {
    // Configure the editor before its first visible redraw.
    await this.call('nvim_exec2', [
      [
        'set noswapfile undofile& viminfo= shada= virtualedit=block selection=inclusive ' +
          'laststatus=0 showtabline=0 noshowmode noruler noshowcmd cmdheight=0 shortmess+=I ' +
          'wrap linebreak breakindent& showbreak= fillchars=eob:\\  scrolloff=0 ' +
          'guicursor+=a:blinkon500-blinkoff500',
        // Use the terminal's default 16-color palette
        // to seamlessly adapt to light / dark terminal color schemes.
        'highlight Visual ctermfg=NONE ctermbg=NONE cterm=reverse',
        // Start the built-in Markdown treesitter for syntax highlighting.
        'lua vim.treesitter.start(0, "markdown")',
        // Unlink `@markup.raw.block`
        // so Treesitter does not paint over nested code fence highlighting.
        'highlight link @markup.raw.block NONE',
        // Disable command-line entry and certain quit, suspend, file, and window-related commands
        // which don't make sense to support in a prompt editor.
        ...[
          ':',
          '/',
          '?',
          '!',
          'q:',
          'q/',
          'q?',
          '"=',
          '@=',
          'gQ',
          'ZZ',
          'ZQ',
          'ZR',
          '<C-Z>',
          'gf',
          'gF',
          'gx',
          '[f',
          ']f',
          '<C-^>',
          'K',
          ...[
            ':',
            's',
            'S',
            '<C-S>',
            'v',
            '<C-V>',
            'n',
            '<C-N>',
            '^',
            '<C-^>',
            'q',
            '<C-Q>',
            'f',
            'F',
            '<C-F>',
            'd',
            '<C-D>',
            'i',
            '<C-I>',
            ']',
            '<C-]>',
            '}',
            'gf',
            'gF',
            'g]',
            'g<C-]>',
            'g}',
            '<C-G>f',
            '<C-G>F',
            '<C-G>]',
            '<C-G><C-]>',
            '<C-G>}',
          ].map(key => `<C-W>${key}`),
        ].map(key => `noremap ${key} <Nop>`),
        ...['', '<C-R>', '<C-O>', '<C-P>'].map(
          key => `inoremap <C-R>${key}= <Nop>`,
        ),
        'startinsert!',
      ].join('\n'),
      {},
    ]);
    await this.call('nvim_ui_attach', [
      80,
      7,
      {
        ext_linegrid: true,
        ext_hlstate: true,
        ext_messages: true,
        ext_termcolors: true,
      },
    ]);
    await this.call('nvim_buf_attach', [0, false, {}]);
  }

  async setText(
    text: string,
    cursor: {line: number; col: number},
    insert = true,
  ) {
    const lines = text.split('\n');
    const line = lines[cursor.line] ?? '';
    await this.ready;
    // Cancel any pending command or submode by sending Escape before using deferred APIs.
    await this.call('nvim_input', ['\x1b']);
    await this.call('nvim_buf_set_lines', [0, 0, -1, true, lines]);
    await this.call('nvim_win_set_cursor', [
      0,
      [cursor.line + 1, Buffer.byteLength(line.slice(0, cursor.col))],
    ]);
    if (insert) {
      await this.call('nvim_command', [
        cursor.col < line.length ? 'startinsert' : 'startinsert!',
      ]);
    }
    return this.syncMode();
  }

  /**
   * Extract buffer keywords (`'iskeyword'`) matching Neovim's `<C-n>` pool
   * without entering `ins-completion` submode or mutating the buffer.
   */
  async complete(
    lines: string[],
    line: number,
    col: number,
    history: string[],
  ): Promise<[string, string[]]> {
    try {
      await this.ready;
      const byteCol = Buffer.byteLength((lines[line] ?? '').slice(0, col));
      return (await this.call('nvim_exec_lua', [
        String.raw`
          local lines, row, col, history = ...
          local cur = lines[row] or ''
          local base = vim.fn.matchstr(cur:sub(1, col), [[\k\+$]])
          if base == '' then return {'', {}} end
          local chunks = {vim.fn.substitute(cur:sub(col + 1), [[^\k\+]], '', '')}
          vim.list_extend(chunks, lines, row + 1, #lines)
          vim.list_extend(chunks, lines, 1, row - 1)
          chunks[#chunks + 1] = cur:sub(1, col - #base)
          vim.list_extend(chunks, history)
          local pat = [[\<\V]] .. vim.fn.escape(base, [[\]]) .. [[\m\k\+]]
          local matches = vim.fn.matchstrlist(chunks, pat)
          return {base, vim.tbl_map(function(m) return m.text end, matches)}
        `,
        [lines, line + 1, byteCol, history],
      ])) as [string, string[]];
    } catch {
      return ['', []];
    }
  }

  private async syncMode(): Promise<Mode | undefined> {
    const {mode, blocking} = (await this.call('nvim_get_mode')) as {
      mode: string;
      blocking: boolean;
    };
    this.canSubmit = !blocking && /^(?:n|i|Rv?)$/.test(mode);
    return blocking ? undefined : this.modeLabel(mode);
  }

  async input(data: string): Promise<Mode | undefined> {
    await this.ready;
    const printable = decodePrintableKey(data);
    const key = parseKey(data);
    if (printable !== undefined) {
      data = printable.replaceAll('<', '<LT>');
    } else if (key !== undefined) {
      // Keep a trailing '+' intact when it is the key itself.
      const parts = key.split(/\+(?=.)/);
      const name = parts.pop()!;
      if (parts.includes('super')) return this.syncMode();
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
      if (data.includes('\x1b')) return this.syncMode();
      data = data.replaceAll('<', '<LT>');
    }
    await this.call('nvim_input', [data]);
    return this.syncMode();
  }

  async paste(text: string): Promise<Mode | undefined> {
    await this.ready;
    await this.call('nvim_paste', [text, true, -1]);
    return this.syncMode();
  }

  async click(row: number, col: number): Promise<Mode | undefined> {
    await this.ready;
    for (const action of ['press', 'release'])
      await this.call('nvim_input_mouse', ['left', action, '', 1, row, col]);
    return this.syncMode();
  }

  async resize(width: number, height: number) {
    await this.ready;
    await this.call('nvim_ui_try_resize', [Math.max(12, width), height]);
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

  quit() {
    this.process.kill();
  }
}

export class NvimEditor extends CustomEditor {
  private mode: Mode = 'INSERT';
  private lastEscapeTime = -Infinity;
  private nvim: Nvim;
  private kb: KeybindingsManager;
  private queue = Promise.resolve();
  private tasks: (() => Promise<unknown> | void)[] = [];
  private applying = false;
  // Invalidates in-flight input updates if Pi replaces the text before they finish.
  private syncGeneration = 0;
  private nvimSize = '';
  private cursorShape = 0;
  private isPasting = false;
  private nvimPasteBuffer = '';

  constructor(
    tui: TUI,
    theme: EditorTheme,
    keybindings: KeybindingsManager,
    warn: WarningLogger = () => {},
  ) {
    super(tui, theme, keybindings, {embedWorkingStatus: true});
    this.kb = keybindings;
    let focused = this.focused;
    Object.defineProperty(this, 'focused', {
      get: () => focused,
      set: (value: boolean) => {
        focused = value;
        if (!value) this.setCursorShape(0);
      },
    });
    this.nvim = new Nvim(warn, () => this.tui.requestRender());
    this.enqueue(() => this.nvim.setText(this.getText(), this.getCursor()));
  }

  private setCursorShape(shape: number) {
    if (shape === this.cursorShape) return;
    this.cursorShape = shape;
    this.tui.terminal.write?.(`\x1b[${shape} q`);
  }

  private enqueue(task: () => Promise<unknown> | void) {
    this.tasks.push(task);
    if (this.tasks.length > 1) return;
    const first = task();
    if (!first && this.tasks.length === 1) {
      this.tasks.length = 0;
      return;
    }
    this.tasks[0] = () => first;
    this.queue = (async () => {
      while (this.tasks.length > 0) {
        await this.tasks[0]!()?.catch(() => {});
        this.tasks.shift();
      }
    })();
  }

  private syncText(text: string, startInsert = false) {
    this.syncGeneration++;
    const cursor = this.getCursor();
    if (startInsert) this.mode = 'INSERT';
    return this.runNvim(() => this.nvim.setText(text, cursor, startInsert));
  }

  override setAutocompleteProvider(provider: AutocompleteProvider): void {
    super.setAutocompleteProvider({
      triggerCharacters: provider.triggerCharacters,
      shouldTriggerFileCompletion:
        provider.shouldTriggerFileCompletion?.bind(provider),
      getSuggestions: async (lines, cursorLine, cursorCol, options) => {
        const before = (lines[cursorLine] ?? '').slice(0, cursorCol);
        const suggestions = provider.getSuggestions(
          lines,
          cursorLine,
          cursorCol,
          options,
        );
        if (
          !options.force ||
          this.piEditor.isInSlashCommandContext(before) ||
          /^[@~"]|\//.test(before.match(/\S+$/)?.[0] ?? '')
        ) {
          return suggestions;
        }
        const [pi, [base, words]] = await Promise.all([
          suggestions,
          this.nvim.complete(
            lines,
            cursorLine,
            cursorCol,
            this.piEditor.history.slice(0, COMPLETION_HISTORY_LIMIT),
          ),
        ]);
        const prefix = pi?.items.length ? pi.prefix : base;
        if (
          words.length === 0 ||
          !prefix.endsWith(base) ||
          !before.endsWith(prefix)
        ) {
          return pi;
        }
        const head = prefix.slice(0, prefix.length - base.length);
        const items = [...(pi?.items ?? [])];
        const seen = new Set(items.map(item => item.value));
        for (const w of words) {
          const value = head + w;
          if (!seen.has(value)) {
            seen.add(value);
            items.push({value, label: w});
          }
        }
        return {prefix, items};
      },
      applyCompletion: provider.applyCompletion.bind(provider),
    });
  }

  override setText(text: string): void {
    super.setText(text);
    const next = this.getText();
    const cursor = this.getCursor();
    this.syncGeneration++;
    this.mode = 'INSERT';
    const sync = () => this.nvim.setText(next, cursor);
    if (this.applying) {
      this.tasks.splice(1, 0, sync);
    } else {
      this.tasks.splice(1);
      this.enqueue(sync);
    }
  }

  override insertTextAtCursor(text: string): void {
    this.enqueue(() => {
      super.insertTextAtCursor(text);
      return this.syncText(this.getText(), true);
    });
  }

  override handleInput(data: string): void {
    if (!this.isPasting && matchesKey(data, 'escape')) {
      const previousEscapeTime = this.lastEscapeTime;
      this.lastEscapeTime = Date.now();
      // Only the first Esc in a rapid sequence belongs to Neovim.
      if (this.lastEscapeTime - previousEscapeTime < DOUBLE_CLICK_DELAY_MS) {
        super.handleInput('\x1b');
      } else {
        this.piEditor.cancelAutocomplete();
        this.enqueue(() => this.runNvim(() => this.nvim.input(data)));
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
        this.enqueue(() => {
          this.piEditor.cancelAutocomplete();
          return this.runNvim(() => this.nvim.paste(pasteText));
        });
      }
      if (remaining.length > 0) this.handleInput(remaining);
      return;
    }

    this.enqueue(() => {
      this.applying = true;
      try {
        return this.applyInput(data);
      } finally {
        this.applying = false;
      }
    });
  }

  private applyInput(data: string): Promise<unknown> | void {
    if (this.onExtensionShortcut?.(data)) {
      this.setCursorShape(0);
      return;
    }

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
        this.setCursorShape(0);
        super.handleInput(String.fromCharCode(key.charCodeAt(0) - 96));
        // Pi deletes forward directly in its own buffer rather than calling setText.
        if (key === 'd')
          return this.syncText(this.getText(), this.mode === 'INSERT');
        return;
      }
    }
    // `Alt+Up` normally edits Pi's queued messages.
    // Provide this shifted alias as an alternative.
    if (matchesKey(data, 'shift+alt+up')) {
      super.handleInput('\x1b[1;3A');
      return;
    }

    if (this.isShowingAutocomplete()) {
      if (
        matchesKey(data, 'ctrl+e') ||
        (!this.kb.matches(data, 'app.clear') &&
          this.kb.matches(data, 'tui.select.cancel'))
      ) {
        this.piEditor.cancelAutocomplete();
        this.tui.requestRender();
        return;
      }
      const list = this.piEditor.autocompleteList;
      const count = list?.filteredItems.length ?? 0;
      const step =
        matchesKey(data, 'ctrl+p') || this.kb.matches(data, 'tui.select.up')
          ? -1
          : matchesKey(data, 'ctrl+n') ||
              this.kb.matches(data, 'tui.select.down')
            ? 1
            : 0;
      const page = getSelectPageIndex(
        this.kb,
        data,
        list?.selectedIndex ?? 0,
        count,
        list?.maxVisible ?? 1,
      );
      if (step !== 0 || page !== undefined) {
        if (list && count > 0) {
          list.setSelectedIndex(
            page ?? (list.selectedIndex + step + count) % count,
          );
        }
        this.tui.requestRender();
        return;
      }
      const tab =
        matchesKey(data, 'ctrl+y') || this.kb.matches(data, 'tui.input.tab');
      if (tab || this.kb.matches(data, 'tui.select.confirm')) {
        const outcome = this.confirmAutocomplete();
        if (outcome === 'submit') {
          if (tab) this.onChange?.(this.getText());
          else if (!this.disableSubmit) this.piEditor.submitValue();
        }
        if (outcome !== 'none') return this.syncText(this.getText(), true);
        if (tab) return;
      }
    }

    if (this.nvim.canSubmit) {
      const {line, col} = this.getCursor();
      const onTop = line === 0 && this.kb.matches(data, 'tui.editor.cursorUp');
      const onBottom =
        line === this.nvim.lines.length - 1 &&
        this.kb.matches(data, 'tui.editor.cursorDown');
      const historyDir = this.kb.matches(data, 'tui.editor.historyPrevious')
        ? -1
        : this.kb.matches(data, 'tui.editor.historyNext')
          ? 1
          : onTop && (col === 0 || this.piEditor.historyIndex > -1)
            ? -1
            : onBottom && this.piEditor.historyIndex > -1
              ? 1
              : 0;
      if (historyDir) {
        const prevIndex = this.piEditor.historyIndex;
        this.piEditor.cancelAutocomplete();
        this.piEditor.navigateHistory(historyDir);
        if (this.piEditor.historyIndex !== prevIndex) {
          return this.syncText(this.getText(), this.mode === 'INSERT');
        }
        return;
      }
      if (onTop || onBottom) {
        return this.runNvim(() => this.nvim.input(onTop ? '\x1b[H' : '\x1b[F'));
      }

      if (this.mode === 'INSERT' && this.piEditor.autocompleteProvider) {
        const ctrlP = matchesKey(data, 'ctrl+p');
        const before = (this.nvim.lines[line] ?? '').slice(0, col);
        if (
          ctrlP ||
          matchesKey(data, 'ctrl+n') ||
          (this.kb.matches(data, 'tui.input.tab') &&
            (this.piEditor.isInSlashCommandContext(before) ||
              /\S$/.test(before)))
        ) {
          const text = this.getText();
          const generation = this.syncGeneration;
          this.piEditor.handleTabCompletion();
          return this.piEditor.autocompleteRequestTask.then(() => {
            if (generation !== this.syncGeneration) return;
            if (ctrlP && this.isShowingAutocomplete()) {
              this.piEditor.autocompleteList?.setSelectedIndex(Infinity);
              this.tui.requestRender();
            }
            if (this.getText() !== text) {
              return this.syncText(this.getText(), true);
            }
          });
        }
      }
    }

    const reservedForNvim =
      (this.mode !== 'INSERT' && this.mode !== 'NORMAL') ||
      matchesKey(data, 'ctrl+p') ||
      matchesKey(data, 'ctrl+n') ||
      (this.mode === 'NORMAL' &&
        (matchesKey(data, 'alt+up') ||
          vimCtrl.some(
            k =>
              (k !== 'd' || this.getText() !== '') &&
              matchesKey(data, `ctrl+${k}`),
          )));
    if (
      !reservedForNvim &&
      (
        [
          'app.clipboard.pasteImage',
          'app.exit',
          ...this.actionHandlers.keys(),
        ] as const
      ).some(a => this.kb.matches(data, a))
    ) {
      const before = this.getText();
      this.setCursorShape(0);
      super.handleInput(data);
      if (this.getText() !== before) {
        return this.syncText(this.getText(), this.mode === 'INSERT');
      }
      return;
    }
    if (data !== '\n' && matchesKey(data, 'enter') && this.nvim.canSubmit) {
      // Pi treats `\` before the cursor as a line continuation, which only applies in Insert mode.
      if (this.mode === 'NORMAL') this.piEditor.state.cursorCol = 0;
      super.handleInput(data);
      return this.syncText(this.getText(), true);
    }
    return this.runNvim(() => this.nvim.input(data), true);
  }

  private async runNvim(
    f: () => Promise<Mode | undefined>,
    triggerAutocomplete = false,
  ) {
    const generation = this.syncGeneration;
    const mode = await f();
    if (!mode || generation !== this.syncGeneration) return;
    this.mode = mode;
    const text = this.nvim.lines.join('\n');
    const changed = this.getText() !== text;
    // Pi is a submission/shortcut bridge, not a second editor of Neovim's text.
    // Its setText() would normalize tabs and build a redundant undo history.
    this.piEditor.state.lines = this.nvim.lines.slice();
    this.moveCursorTo(this.nvim.cursor[0]!, this.nvim.cursor[1]!);
    if (changed) {
      this.piEditor.exitHistoryBrowsing();
      this.onChange?.(text);
    }
    const {line, col} = this.getCursor();
    const before = (this.nvim.lines[line] ?? '').slice(0, col);
    const keepForced =
      !changed ||
      this.piEditor.autocompleteState !== 'force' ||
      /\S$/.test(before);
    if (this.mode === 'INSERT' && this.isShowingAutocomplete() && keepForced) {
      this.piEditor.updateAutocomplete();
    } else if (
      this.mode === 'INSERT' &&
      !this.isShowingAutocomplete() &&
      triggerAutocomplete &&
      changed &&
      (this.piEditor.isInSlashCommandContext(before) ||
        this.piEditor.autocompleteTriggerPattern.test(before))
    ) {
      this.piEditor.tryTriggerAutocomplete();
    } else if (this.mode !== 'INSERT' || changed) {
      this.piEditor.cancelAutocomplete();
    }
    this.tui.requestRender();
  }

  /** The private Pi bridge is isolated here; no Pi text-layout internals are used. */
  private get piEditor() {
    return this as unknown as {
      state: {lines: string[]; cursorLine: number; cursorCol: number};
      history: string[];
      historyIndex: number;
      navigateHistory(direction: 1 | -1): void;
      exitHistoryBrowsing(): void;
      autocompleteProvider?: AutocompleteProvider;
      autocompleteState: 'regular' | 'force' | null;
      autocompleteTriggerPattern: RegExp;
      autocompleteRequestTask: Promise<void>;
      autocompleteList?: {
        filteredItems: unknown[];
        selectedIndex: number;
        maxVisible: number;
        setSelectedIndex(index: number): void;
        render(width: number): string[];
      };
      isInSlashCommandContext(textBeforeCursor: string): boolean;
      tryTriggerAutocomplete(): void;
      handleTabCompletion(): void;
      updateAutocomplete(): void;
      cancelAutocomplete(): void;
      submitValue(): void;
    };
  }

  private moveCursorTo(line: number, col: number) {
    const editor = this.piEditor;
    editor.state.cursorLine = line;
    // Neovim's byte offset is at a UTF-8 character boundary; Pi expects UTF-16.
    editor.state.cursorCol = Buffer.from(editor.state.lines[line] ?? '')
      .subarray(0, col)
      .toString().length;
  }

  private dimensions(width: number) {
    const padding = Math.min(
      this.getPaddingX(),
      Math.max(0, Math.floor((width - 1) / 2)),
    );
    return {padding, contentWidth: Math.max(1, width - 2 * padding)};
  }

  override handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    // Preserve Pi's transcript drag-to-copy; only a completed click belongs to Neovim.
    if (event.type !== 'click' || event.button !== 'left') return undefined;
    if (event.y > 0 && event.y <= this.nvim.grid.frame.cells.length) {
      const {padding, contentWidth} = this.dimensions(event.width);
      const col =
        Math.max(0, Math.min(contentWidth - 1, event.x - padding)) +
        this.nvim.grid.leftColumn(contentWidth);
      this.enqueue(() => this.runNvim(() => this.nvim.click(event.y - 1, col)));
    }
    return {handled: true, focus: true};
  }

  override render(width: number): string[] {
    const {padding, contentWidth} = this.dimensions(width);
    const height = Math.max(5, Math.floor(this.tui.terminal.rows * 0.3));
    const size = `${contentWidth}x${height}`;
    if (size !== this.nvimSize) {
      this.nvimSize = size;
      this.nvim.resize(contentWidth, height).catch(() => {});
    }

    const {cursorShape, hiddenAbove, hiddenBelow} = this.nvim.grid.frame;
    this.setCursorShape(
      this.focused && this.tui.getShowHardwareCursor?.() ? cursorShape : 0,
    );
    const pad = ' '.repeat(padding);
    const body = this.nvim.grid
      .render(contentWidth, this.focused)
      .map(line => pad + line + pad);
    const label = ` ${this.mode} `;
    const bottom = this.renderBottomBorder(width, hiddenBelow);
    const menu = (
      this.piEditor.autocompleteList?.render(contentWidth) ?? []
    ).map(
      line =>
        pad +
        line +
        ' '.repeat(Math.max(0, contentWidth - visibleWidth(line))) +
        pad,
    );
    return [
      this.renderTopBorder(width, hiddenAbove),
      ...body,
      width >= label.length + 2
        ? truncateToWidth(bottom, width - label.length - 2, '') +
          label +
          this.borderColor('──')
        : bottom,
      ...menu,
    ];
  }

  dispose() {
    this.setCursorShape(0);
    this.nvim.quit();
  }
}

export default function (pi: ExtensionAPI) {
  let editor: NvimEditor | undefined;
  pi.on('session_start', (_event, ctx) => {
    if (ctx.mode !== 'tui') return;
    if (!hasNvim())
      return ctx.ui.notify(
        'embedded-neovim: nvim not found on PATH',
        'warning',
      );
    ctx.ui.setEditorComponent((tui, theme, kb) => {
      editor?.dispose();
      return (editor = new NvimEditor(tui, theme, kb, message =>
        ctx.ui.notify(message, 'warning'),
      ));
    });
  });
  pi.on('session_shutdown', (_event, ctx) => {
    editor?.dispose();
    ctx.ui.setEditorComponent((editor = undefined));
  });
}
