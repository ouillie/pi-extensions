import assert from 'node:assert/strict';
import {describe, it} from 'node:test';
import type {KeybindingsManager} from '@earendil-works/pi-coding-agent';
import {
  CURSOR_MARKER,
  KeybindingsManager as TuiKeybindingsManager,
  renderFakeCursor,
  stripTerminalSequences,
  TUI_KEYBINDINGS,
  visibleWidth,
  type EditorTheme,
  type TUI,
  type TuiMouseEvent,
} from '@earendil-works/pi-tui';
import {NvimEditor, NvimGrid} from './index.ts';

const theme: EditorTheme = {
  borderColor: text => text,
  selectList: {
    selectedPrefix: text => text,
    selectedText: text => text,
    description: text => text,
    scrollInfo: text => text,
    noMatch: text => text,
  },
};

function plain(text: string): string {
  return stripTerminalSequences(text);
}

/** Read reverse-video spans, independently of how runs are encoded. */
function selected(text: string): string {
  let reverse = false;
  let result = '';
  for (const part of text
    // eslint-disable-next-line no-control-regex
    .replace(/\x1b_[^\x07]*\x07/g, '')
    // eslint-disable-next-line no-control-regex
    .split(/(\x1b\[[\d;]*m)/)) {
    if (part.startsWith('\x1b[')) {
      for (const code of part.slice(2, -1).split(';').map(Number)) {
        if (code === 0 || code === 27) reverse = false;
        if (code === 7) reverse = true;
      }
    } else if (reverse) result += part;
  }
  return result;
}

async function withEditor(
  text: string,
  run: (
    editor: NvimEditor,
    draw: (width?: number) => Promise<string[]>,
  ) => Promise<void>,
): Promise<void> {
  const tui = {
    terminal: {columns: 12, rows: 24},
    requestRender() {},
  } as unknown as TUI;
  const editor = new NvimEditor(
    tui,
    theme,
    new TuiKeybindingsManager(TUI_KEYBINDINGS) as unknown as KeybindingsManager,
  );
  const draw = async (width = 12) => {
    editor.render(width);
    await editor['queue'];
    await (editor as unknown as {autocompleteRequestTask: Promise<void>})
      .autocompleteRequestTask;
    await editor['queue'];
    // Complete Neovim's redraw before inspecting the published frame.
    await editor['nvim'].call('nvim_command', ['redraw']);
    await editor['nvim'].call('nvim_eval', ['1']);
    return editor.render(width);
  };
  try {
    editor.focused = true;
    editor.setText(text);
    await editor['queue'];
    await draw();
    await run(editor, draw);
  } finally {
    editor.dispose();
  }
}

async function keys(editor: NvimEditor, input: string): Promise<void> {
  for (const key of input) {
    editor.handleInput(key);
    await editor['queue'];
  }
}

void describe('Neovim rendering', () => {
  void it('renders Pi cursor markers without hardcoded reverse-video escapes', async () => {
    await withEditor('abc', async (_editor, draw) => {
      const lines = await draw();
      assert.equal(plain(lines[1]!), 'abc         ');
      assert.equal(plain(lines[1]!.split(CURSOR_MARKER)[0]!), 'abc');
      assert.ok(lines[1]!.includes(`${CURSOR_MARKER}${renderFakeCursor(' ')}`));
      assert.equal(selected(lines[1]!), '');
      assert.equal(plain(lines.at(-1)!), '── INSERT ──');
    });
  });

  void it('renders a characterwise selection around the hardware cursor', async () => {
    await withEditor('abc', async (editor, draw) => {
      await keys(editor, '\x1b0vl');
      const line = (await draw())[1]!;
      assert.equal(selected(line), 'ab');
      assert.equal(plain(line.split(CURSOR_MARKER)[0]!), 'a');
      assert.equal(plain(line), 'abc         ');
    });
  });

  void it('highlights every wrapped row of a linewise selection', async () => {
    await withEditor('abcdefghijklmnopqrstuvwxyz', async (editor, draw) => {
      await keys(editor, '\x1b0V');
      const lines = (await draw()).slice(1, -1);
      assert.deepEqual(lines.map(plain), [
        'abcdefghijkl',
        'mnopqrstuvwx',
        'yz          ',
      ]);
      assert.deepEqual(lines.map(selected), [
        'abcdefghijkl',
        'mnopqrstuvwx',
        'yz',
      ]);
    });
  });

  void it('maps character selections across wrap boundaries', async () => {
    await withEditor('abcdefghijklmnopqrstuvwxyz', async (editor, draw) => {
      await keys(editor, '\x1b010lv5l');
      const lines = (await draw()).slice(1, -1);
      assert.deepEqual(lines.map(selected), ['kl', 'mnop', '']);
      assert.equal(plain(lines[1]!.split(CURSOR_MARKER)[0]!), 'mno');
    });
  });

  void it('keeps selection and cursor aligned after scrolling in both directions', async () => {
    await withEditor(
      Array.from({length: 30}, (_, i) => `line ${i + 1}`).join('\n'),
      async (editor, draw) => {
        await keys(editor, '\x1b0V');
        let lines = await draw();
        assert.match(plain(lines[0]!), /↑/);
        assert.equal(selected(lines.at(-2)!), 'line 30');
        assert.equal(plain(lines.at(-2)!).trim(), 'line 30');
        await keys(editor, 'gg');
        lines = await draw(16);
        assert.equal(plain(lines[1]!).trim(), 'line 1');
        assert.equal(selected(lines[2]!).trim(), 'line 2');
        assert.match(plain(lines.at(-1)!), /↓/);
      },
    );
  });

  for (const backward of [false, true]) {
    void it(`preserves multiline character endpoints, backward=${backward}`, async () => {
      await withEditor('abcdefghij\nABCDEFGHIJ', async (editor, draw) => {
        await keys(editor, backward ? '\x1b02lvk6l' : '\x1bgg08lvj6h');
        const lines = (await draw()).slice(1, -1);
        assert.deepEqual(lines.map(selected), ['ij', 'ABC']);
      });
    });
  }

  void it('renders block selections using Neovim virtual columns', async () => {
    await withEditor('abcdefghij\nABCDEFGHIJ', async (editor, draw) => {
      await keys(editor, '\x1bgg02l\x16j2l');
      const lines = (await draw()).slice(1, -1);
      assert.deepEqual(lines.map(selected), ['cde', 'CDE']);
    });
  });

  void it('preserves actual blank lines while hiding end-of-buffer filler', async () => {
    await withEditor('abc\n\n', async (_editor, draw) => {
      assert.deepEqual((await draw()).slice(1, -1).map(plain), [
        'abc         ',
        '            ',
        '            ',
      ]);
    });
    await withEditor('alpha alpine al', async (editor, draw) => {
      await draw(30);
      await keys(editor, '\x0e');
      const lines = (await draw(30)).slice(1, -1).map(plain);
      assert.equal(lines.length, 3);
      assert.ok(lines.every(line => !line.includes('~')));
      assert.match(lines[1]!, /^\s+alpha\s+$/);
      assert.match(lines[2]!, /^\s+alpine\s+$/);
    });
  });

  void it('keeps Unicode and cursor cells intact', async () => {
    await withEditor('a界e\u0301🙂z', async (editor, draw) => {
      await keys(editor, '\x1b0v3l');
      const line = (await draw())[1]!;
      assert.equal(plain(line).trimEnd(), 'a界e\u0301🙂z');
      assert.equal(selected(line), 'a界e\u0301🙂');
      assert.equal(visibleWidth(plain(line.split(CURSOR_MARKER)[0]!)), 4);
      assert.equal(visibleWidth(line), 12);
    });
  });

  void it('rewraps selections on resize and respects padding and focus', async () => {
    await withEditor('abcdefghijklmnopqrstuvwxyz', async (editor, draw) => {
      await keys(editor, '\x1b0V');
      assert.equal((await draw()).length, 5);
      assert.equal((await draw(30)).length, 3);
      editor.setPaddingX(2);
      const lines = await draw(16);
      assert.equal(lines.length, 5);
      assert.equal(visibleWidth(lines[1]!), 16);
      assert.ok(plain(lines[1]!).startsWith('  ab'));
      editor.focused = false;
      const unfocused = await draw(16);
      assert.ok(unfocused.every(line => !line.includes(CURSOR_MARKER)));
      assert.ok(unfocused.some(line => line.includes(renderFakeCursor('a'))));
    });
  });

  void it('embeds working status indicators into the top border', async () => {
    await withEditor('abc', async (editor, draw) => {
      assert.equal(editor.embedWorkingStatus, true);
      editor.setWorkingStatusIndicator({
        renderInBorder: () => '⠋ Working',
        renderSpinnerInBorder: () => '⠋',
      } as unknown as Parameters<NvimEditor['setWorkingStatusIndicator']>[0]);
      const lines = await draw(24);
      assert.match(plain(lines[0]!), /⠋ Working/);
    });
  });

  void it('matches a fresh full redraw after incremental editing, scrolling, and resizing', async () => {
    const text = Array.from(
      {length: 40},
      (_, i) => `${i}: 界 e\u0301 abcdefghijklmnopqrstuvwxyz`,
    ).join('\n');
    await withEditor(text, async (editor, draw) => {
      await keys(editor, '\x1b');
      for (const [i, input] of [
        'gg',
        'V',
        '20j',
        'o',
        '5k',
        'v',
        'G',
        '0',
        '\x16',
        '10k',
        '5l',
        'y',
        'gg',
        'x',
        'G',
        'dd',
        'u',
      ].entries()) {
        await keys(editor, input);
        const width = [12, 30, 16][i % 3]!;
        const incremental = await draw(width);
        await editor['nvim'].call('nvim_command', ['redraw!']);
        await editor['nvim'].call('nvim_eval', ['1']);
        assert.deepEqual(
          editor.render(width),
          incremental,
          `after ${input}, width ${width}`,
        );
      }
    });
  });

  void it('uses Neovim coordinates for mouse clicks on wrapped, padded text', async () => {
    await withEditor('abcdefghijklmnopqrstuvwxyz', async (editor, draw) => {
      editor.setPaddingX(2);
      await draw(16);
      const event = {
        type: 'click',
        button: 'left',
        x: 5,
        y: 2,
        width: 16,
      } as TuiMouseEvent;
      assert.deepEqual(editor.handleMouse(event), {handled: true, focus: true});
      await editor['queue'];
      assert.deepEqual(editor.getCursor(), {line: 0, col: 15});
      assert.deepEqual(
        await editor['nvim'].call('nvim_win_get_cursor', [0]),
        [1, 15],
      );
      assert.equal(editor.handleMouse({...event, type: 'drag'}), undefined);
    });
  });

  void it('renders united Pi and Neovim autocomplete suggestions', async () => {
    await withEditor('alpha ', async (editor, draw) => {
      editor.setPaddingX(2);
      editor.setAutocompleteProvider({
        getSuggestions: async (_lines, _line, col) => ({
          items: [{value: 'alembic.ini', label: 'alembic.ini'}],
          prefix: 'alpha al'.slice(6, col),
        }),
        applyCompletion: (lines, line, col, item, prefix) => ({
          lines: [
            lines[0]!.slice(0, col - prefix.length) +
              item.value +
              lines[0]!.slice(col),
          ],
          cursorLine: line,
          cursorCol: col - prefix.length + item.value.length,
        }),
      });
      await keys(editor, 'al\t');
      const lines = await draw(24);
      assert.equal(editor.isShowingAutocomplete(), true);
      assert.equal(editor.capturesViewportInput, true);
      assert.equal(lines.length, 5);
      assert.ok(lines.every(line => visibleWidth(line) === 24));
      assert.match(plain(lines[3]!), /^\s{2}→ alembic\.ini\s+$/);
      assert.match(plain(lines[4]!), /^\s{4}alpha\s+$/);

      await keys(editor, '\x0e\t');
      const after = await draw(24);
      assert.equal(editor.isShowingAutocomplete(), false);
      assert.equal(editor.getText(), 'alpha alpha');
      assert.equal(after.length, 3);
      assert.deepEqual(
        await editor['nvim'].call('nvim_buf_get_lines', [0, 0, -1, true]),
        ['alpha alpha'],
      );
    });
  });

  void it('preserves pasted tabs in the buffer rather than normalizing the Neovim snapshot', async () => {
    await withEditor('', async (editor, draw) => {
      editor.handleInput('\x1b[200~a\tb\x1b[201~');
      await editor['queue'];
      const line = (await draw())[1]!;
      assert.equal(plain(line).trimEnd(), 'a       b');
      assert.equal(editor.getText(), 'a\tb');
      assert.equal(editor.getCursor().col, 3);
      assert.equal(plain(line.split(CURSOR_MARKER)[0]!), 'a       b');
    });
  });

  void it('synchronizes Pi clipboard insertion at a Unicode cursor, not at the buffer end', async () => {
    await withEditor('界界z', async (editor, draw) => {
      await keys(editor, '\x1b0l');
      editor.insertTextAtCursor('é');
      await editor['queue'];
      assert.equal(editor.getText(), '界é界z');
      assert.deepEqual(
        await editor['nvim'].call('nvim_win_get_cursor', [0]),
        [1, 5],
      );
      const line = (await draw())[1]!;
      assert.equal(plain(line.split(CURSOR_MARKER)[0]!), '界é');
      await keys(editor, 'X');
      assert.equal(editor.getText(), '界éX界z');
    });
  });

  void it('defers resizing during an incomplete command without blocking its next key', async () => {
    await withEditor('abc', async (editor, draw) => {
      await keys(editor, '\x1bg');
      editor.render(16);
      await editor['queue'];
      await keys(editor, 'g');
      await draw(16);
      assert.equal(await editor['nvim'].call('nvim_eval', ['&columns']), 16);
    });
  });

  void it('resizes vertically and keeps the hardware cursor on screen', async () => {
    await withEditor(
      Array.from({length: 30}, (_, i) => String(i)).join('\n'),
      async (editor, draw) => {
        assert.equal((await draw()).length, 9);
        (editor['tui'].terminal as {rows: number}).rows = 40;
        const lines = await draw();
        assert.equal(lines.length, 14);
        assert.ok(lines.at(-2)!.includes(CURSOR_MARKER));
      },
    );
  });

  void it('never overflows narrow widths, including half-wide characters', async () => {
    await withEditor('界界界界界界界', async (_editor, draw) => {
      for (const width of [1, 2, 5, 11, 12, 20]) {
        const lines = await draw(width);
        assert.ok(
          lines.every(line => visibleWidth(line) <= width),
          JSON.stringify(lines),
        );
        assert.equal(
          lines.filter(line => line.includes(CURSOR_MARKER)).length,
          1,
        );
      }
    });
  });

  void it('highlights Markdown using terminal palette colors rather than 24-bit RGB', async () => {
    await withEditor('# Title\n`code`', async (_editor, draw) => {
      const lines = (await draw(20)).slice(1, -1);
      assert.ok(lines[0]!.includes('\x1b[0;1m#'));
      assert.ok(lines[1]!.includes('\x1b[0;38;5;14m`'));
      assert.ok(lines.every(line => !line.includes('38;2;')));
    });
  });

  void it('syncs Neovim cursor shapes and resets on blur or dispose', async () => {
    const writes: string[] = [];
    let hardware = false;
    const tui = {
      terminal: {columns: 12, rows: 24, write: (s: string) => writes.push(s)},
      getShowHardwareCursor: () => hardware,
      requestRender() {},
    } as unknown as TUI;
    const editor = new NvimEditor(tui, theme, {
      matches: () => false,
    } as unknown as KeybindingsManager);
    const draw = async () => {
      await editor['queue'];
      await editor['nvim'].call('nvim_command', ['redraw']);
      await editor['nvim'].call('nvim_eval', ['1']);
      editor.render(12);
    };
    try {
      editor.focused = true;
      await draw();
      assert.deepEqual(writes, []);

      hardware = true;
      await draw();
      assert.deepEqual(writes, ['\x1b[5 q']);

      await keys(editor, '\x1b');
      await draw();
      assert.deepEqual(writes, ['\x1b[5 q', '\x1b[1 q']);

      await keys(editor, 'R');
      await draw();
      assert.deepEqual(writes, ['\x1b[5 q', '\x1b[1 q', '\x1b[3 q']);

      // Blurring resets immediately even if Pi removes the editor before rendering.
      editor.focused = false;
      assert.deepEqual(writes, [
        '\x1b[5 q',
        '\x1b[1 q',
        '\x1b[3 q',
        '\x1b[0 q',
      ]);

      editor.focused = true;
      await draw();
      assert.deepEqual(writes.at(-1), '\x1b[3 q');
    } finally {
      editor.dispose();
    }
    assert.equal(writes.at(-1), '\x1b[0 q');
  });
});

void describe('UI grid protocol', () => {
  void it('publishes only flushed frames and preserves omitted cells and highlight IDs', () => {
    const grid = new NvimGrid();
    grid.update([
      ['grid_resize', [1, 4, 1]],
      ['hl_attr_define', [1, {}, {reverse: true}, []]],
      ['grid_line', [1, 0, 0, [['a', 1], ['b'], [' ', 0, 2]]]],
      ['flush', []],
    ]);
    assert.equal(selected(grid.render(4, false)[0]!), 'ab');
    grid.update([['grid_line', [1, 0, 2, [['c', 1, 2]]]]]);
    assert.equal(plain(grid.render(4, false)[0]!), 'ab  ');
    grid.update([['flush', []]]);
    assert.equal(selected(grid.render(4, false)[0]!), 'abcc');
  });

  for (const delta of [-1, 1]) {
    void it(`copies overlapping scroll regions safely, delta=${delta}`, () => {
      const grid = new NvimGrid();
      grid.update([
        ['grid_resize', [1, 3, 4]],
        ...['abc', 'def', 'ghi', 'jkl'].map(
          (text, row): [string, ...unknown[][]] => [
            'grid_line',
            [1, row, 0, [...text].map(char => [char, 0])],
          ],
        ),
        ['grid_scroll', [1, 0, 4, 1, 3, delta, 0]],
        ['flush', []],
      ]);
      assert.deepEqual(
        grid.render(3, false).map(plain),
        delta > 0 ? ['aef', 'dhi', 'gkl', 'jkl'] : ['abc', 'dbc', 'gef', 'jhi'],
      );
    });
  }

  void it('clears stale cells and publishes highlight redefinitions only at flush', () => {
    const grid = new NvimGrid();
    grid.update([
      ['grid_resize', [1, 3, 1]],
      ['hl_attr_define', [1, {}, {reverse: true}, []]],
      ['grid_line', [1, 0, 0, [['x', 1, 3]]]],
      ['flush', []],
    ]);
    grid.update([['hl_attr_define', [1, {}, {}, []]]]);
    assert.equal(selected(grid.render(3, false)[0]!), 'xxx');
    grid.update([['flush', []]]);
    assert.equal(selected(grid.render(3, false)[0]!), '');
    grid.update([
      ['grid_clear', [1]],
      ['flush', []],
    ]);
    assert.equal(plain(grid.render(3, false)[0]!), '   ');
  });

  void it('keeps cursor state atomic and suppresses it while Neovim is busy', () => {
    const grid = new NvimGrid();
    grid.update([
      ['grid_resize', [1, 3, 1]],
      ['flush', []],
    ]);
    const before = grid.render(3, true);
    grid.update([
      ['grid_cursor_goto', [1, 0, 2]],
      ['busy_start', []],
    ]);
    assert.deepEqual(grid.render(3, true), before);
    grid.update([['flush', []]]);
    assert.ok(!grid.render(3, true)[0]!.includes(CURSOR_MARKER));
    assert.ok(!grid.render(3, true)[0]!.includes(renderFakeCursor(' ')));
    grid.update([
      ['busy_stop', []],
      ['flush', []],
    ]);
    assert.equal(
      plain(grid.render(3, true)[0]!.split(CURSOR_MARKER)[0]!),
      '  ',
    );
  });

  void it('renders a one-line prompt with cursor before the first Neovim flush', () => {
    const grid = new NvimGrid();
    const lines = grid.render(4, true);
    assert.equal(lines.length, 1);
    assert.equal(plain(lines[0]!), '    ');
    assert.ok(lines[0]!.includes(`${CURSOR_MARKER}${renderFakeCursor(' ')}`));
  });
});
