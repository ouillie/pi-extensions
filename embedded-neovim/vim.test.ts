import assert from 'node:assert/strict';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {describe, it} from 'node:test';
import type {KeybindingsManager} from '@earendil-works/pi-coding-agent';
import {
  CombinedAutocompleteProvider,
  getKeybindings,
  KeybindingsManager as TuiKeybindingsManager,
  matchesKey,
  TUI_KEYBINDINGS,
  type EditorComponent,
  type EditorTheme,
  type KeybindingsConfig,
  type TUI,
} from '@earendil-works/pi-tui';
import extension, {NvimEditor} from './index.ts';

/**
 * A location in the prompt buffer.
 *
 * Both {@code line} and {@code column} are treated as zero-indexed.
 */
type Position = {
  line: number;
  column: number;
};

const piShortcuts = [
  ['o', 'app.tools.expand'],
  ['t', 'app.thinking.toggle'],
  ['l', 'app.model.select'],
  ['g', 'app.editor.external'],
  ['x', 'app.message.copy'],
  ['z', 'app.suspend'],
  ['c', 'app.clear'],
  ['v', 'app.clipboard.pasteImage'],
] as const;

/** Return an {@link NvimEditor} sufficient for use in tests. */
function testEditor(kb?: KeybindingsManager): NvimEditor {
  // Provide minimal fakes to the `NvimEditor` constructor
  // in order to test that its contents can be edited as expected.
  const tui = {
    terminal: {columns: 80, rows: 24},
    requestRender() {},
  } as unknown as TUI;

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

  const keybindings =
    kb ??
    ({
      matches: (data: string, action: string) =>
        (action === 'app.exit' && matchesKey(data, 'ctrl+d')) ||
        (action === 'app.message.dequeue' &&
          (matchesKey(data, 'alt+up') || matchesKey(data, 'alt+q'))) ||
        (action === 'app.message.followUp' && matchesKey(data, 'alt+enter')) ||
        (action === 'app.thinking.cycle' && matchesKey(data, 'shift+tab')) ||
        piShortcuts.some(
          ([key, id]) => action === id && matchesKey(data, `ctrl+${key}`),
        ),
    } as unknown as KeybindingsManager);

  return new NvimEditor(tui, theme, keybindings);
}

/** Wait for queued Neovim work and snapshot application. */
async function settle(editor: NvimEditor): Promise<void> {
  await editor['queue'];
  await (editor as unknown as {autocompleteRequestTask: Promise<void>})
    .autocompleteRequestTask;
  await editor['queue'];
}

/** The externally observable editor state after a series of keystrokes. */
type EditorState = {
  text: string;
  submitted: boolean;
};

/**
 * Helper to return an {@link EditorState} that was submitted
 * at some point during processing.
 */
function submitted(text?: string): EditorState {
  return {
    text: text ?? '',
    submitted: true,
  };
}

/** Helper to return an {@link EditorState} that was never submitted. */
function unsubmitted(text?: string): EditorState {
  return {
    text: text ?? '',
    submitted: false,
  };
}

/**
 * Execute series of keystrokes
 * against a fresh editor backed by a real Neovim process.
 *
 * Each run starts with the requested text and cursor in Normal mode.
 * Characters within `keys` are sent in order.
 * Separate entries are useful when a command changes modes
 * and the next key must be interpreted in that new mode.
 */
async function edit(
  text: string,
  cursor: Position,
  keys: string | string[],
): Promise<EditorState> {
  const editor = testEditor();

  let submitted = false;
  let result: string | undefined;
  editor.onSubmit = text => {
    submitted = true;
    result = text;
  };

  try {
    // Set the initial text.
    editor.setText(text);
    await settle(editor);

    // Enter normal mode (the initial mode is insert).
    editor.handleInput('\x1b');
    await settle(editor);

    // Navigate the cursor to the specified starting position.
    await editor['nvim'].call('nvim_win_set_cursor', [
      0,
      [cursor.line + 1, cursor.column],
    ]);
    editor['moveCursorTo'](cursor.line, cursor.column);

    // Send all the input, pausing for processing between chunks.
    for (const chunk of typeof keys === 'string' ? [keys] : keys) {
      for (const key of chunk) editor.handleInput(key);
      await settle(editor);
    }

    // If submitted, return the the text that was sent to the agent.
    // If unsubmitted, return the final state of the editor.
    return {text: result ?? editor.getText(), submitted};
  } finally {
    editor.dispose();
  }
}

async function expectEdit(
  text: string,
  cursor: Position,
  keys: string | string[],
  expected: EditorState,
): Promise<void> {
  assert.deepEqual(await edit(text, cursor, keys), expected);
}

void describe('Normal mode', () => {
  void describe('counts', () => {
    for (const count of [1, 20, 103]) {
      void it(`${count}x applies the count and completes`, async () => {
        const text = 'abcdefghijklmnopqrstuvwxyz'.repeat(10);
        await expectEdit(
          text,
          {line: 0, column: 0},
          `${count}x`,
          unsubmitted(text.slice(count)),
        );
      });
    }

    void it('0 is a complete motion rather than a count prefix', async () => {
      await expectEdit('abc', {line: 0, column: 2}, '0x', unsubmitted('bc'));
    });
  });

  void describe('control-key prefixes', () => {
    void it('Ctrl-\\ Ctrl-N completes before the following command', async () => {
      await expectEdit(
        'abc',
        {line: 0, column: 0},
        '\x1c\x0ex',
        unsubmitted('bc'),
      );
    });

    void it('Ctrl-W w completes in a single-window editor', async () => {
      await expectEdit(
        'abc',
        {line: 0, column: 0},
        '\x17wx',
        unsubmitted('bc'),
      );
    });
  });

  void describe('commands that take a character argument', () => {
    void it('" selects a register', async () => {
      await expectEdit('abc', {line: 0, column: 0}, '"ax', unsubmitted('bc'));
    });

    void it("m sets a mark and ' jumps to its line", async () => {
      await expectEdit(
        'abcdefg',
        {line: 0, column: 0},
        "lma$hx'ax",
        unsubmitted('bcdeg'),
      );
    });

    void it('m sets a mark and ` jumps to its exact position', async () => {
      await expectEdit(
        'abcdefg',
        {line: 0, column: 0},
        'lma$hx`ax',
        unsubmitted('acdeg'),
      );
    });

    void it('q records a macro and @ executes it', async () => {
      await expectEdit(
        'abcdefghijk',
        {line: 0, column: 0},
        ['qa3~mxA', '_\x1b', '`xq3l@a'],
        unsubmitted('ABCdefGHIjk__'),
      );
    });

    const characterMotions = [
      {
        name: 'f',
        text: 'abacad',
        cursor: {line: 0, column: 0},
        keys: 'fcx',
        expected: 'abaad',
      },
      {
        name: 't',
        text: 'abacad',
        cursor: {line: 0, column: 0},
        keys: 'tcx',
        expected: 'abcad',
      },
      {
        name: 'F',
        text: 'abacad',
        cursor: {line: 0, column: 5},
        keys: 'Fax',
        expected: 'abacd',
      },
      {
        name: 'T',
        text: 'abacad',
        cursor: {line: 0, column: 5},
        keys: 'Tax',
        expected: 'abaca',
      },
    ] as const;

    for (const testCase of characterMotions) {
      void it(`${testCase.name} consumes its target character`, async () => {
        await expectEdit(
          testCase.text,
          testCase.cursor,
          testCase.keys,
          unsubmitted(testCase.expected),
        );
      });
    }

    for (const char of ['Z', '?', '/', ':']) {
      void it(`r consumes the replacement character ${char}`, async () => {
        await expectEdit(
          'abc',
          {line: 0, column: 1},
          `r${char}`,
          unsubmitted(`a${char}c`),
        );
        await expectEdit(
          'abc',
          {line: 0, column: 1},
          ['r', char],
          unsubmitted(`a${char}c`),
        );
      });
    }

    for (const char of ['?', '/', ':']) {
      void it(`f consumes the target character ${char}`, async () => {
        await expectEdit(
          `a${char}b`,
          {line: 0, column: 0},
          `f${char}x`,
          unsubmitted('ab'),
        );
      });
    }
  });

  void describe('command-family prefixes', () => {
    void it('g dispatches a g command without blocking the input queue', async () => {
      await expectEdit(
        'one\ntwo',
        {line: 1, column: 2},
        ['g', 'gx'],
        unsubmitted('on\ntwo'),
      );
    });

    void it('[ dispatches a bracket command', async () => {
      await expectEdit(
        'one\n\ntwo',
        {line: 2, column: 0},
        '[[x',
        unsubmitted('ne\n\ntwo'),
      );
    });

    void it('] dispatches a bracket command', async () => {
      await expectEdit(
        'one\n\ntwo',
        {line: 0, column: 0},
        ']]x',
        unsubmitted('one\n\nwo'),
      );
    });

    void it('z dispatches a z command', async () => {
      await expectEdit('abc', {line: 0, column: 0}, 'zhx', unsubmitted('bc'));
    });

    void it('Z consumes its second command character without hanging', async () => {
      // An unmapped suffix must still complete the pending Z command.
      await expectEdit('abc', {line: 0, column: 0}, 'Zxx', unsubmitted('bc'));
    });
  });

  void describe('operator-pending commands', () => {
    for (const count of [1, 20, 103]) {
      void it(`handles the count ${count}`, async () => {
        const text = 'abcdefghijklmnopqrstuvwxyz'.repeat(10);
        await expectEdit(
          text,
          {line: 0, column: 0},
          `d${count}l`,
          unsubmitted(text.slice(count)),
        );
      });
    }

    void it('handles Ctrl-\\ Ctrl-N while an operator is pending', async () => {
      await expectEdit(
        'one two three',
        {line: 0, column: 0},
        'd\x1c\x0ex',
        unsubmitted('ne two three'),
      );
    });

    void it('handles an F motion', async () => {
      await expectEdit(
        'abacad',
        {line: 0, column: 5},
        'dFa',
        unsubmitted('abacd'),
      );
    });

    void it('handles a T motion', async () => {
      await expectEdit(
        'abacad',
        {line: 0, column: 5},
        'dTax',
        unsubmitted('abaca'),
      );
    });

    const cases = [
      {name: 'a text object', keys: 'daw', expected: 'two three'},
      {name: 'i text object', keys: 'diw', expected: ' two three'},
      {name: 'a count', keys: 'd2w', expected: 'three'},
      {name: 'g motion', keys: 'dgg', expected: ''},
      {name: 'f motion', keys: 'dft', expected: 'wo three'},
      {name: 't motion', keys: 'dtt', expected: 'two three'},
      {name: "' mark motion", keys: "maw$d'ax", expected: ''},
      {name: '` mark motion', keys: 'maw$d`ax', expected: ''},
      {name: '[ motion', keys: 'd[[x', expected: 'ne two three'},
      {name: '] motion', keys: 'd]]x', expected: ''},
      {name: 'z command', keys: 'dzhx', expected: 'ne two three'},
    ] as const;

    for (const testCase of cases) {
      void it(`handles ${testCase.name}`, async () => {
        await expectEdit(
          'one two three',
          {line: 0, column: 0},
          testCase.keys,
          unsubmitted(testCase.expected),
        );
      });
    }
  });

  void describe('window-opening and quitting commands', () => {
    for (const suffix of [
      ':',
      's',
      'S',
      '\x13',
      'v',
      '\x16',
      'n',
      '\x0e',
      '^',
      '\x1e',
      'q',
      '\x11',
      'f',
      'F',
      '\x06',
      'd',
      '\x04',
      'i',
      '\x09',
      ']',
      '\x1d',
      '}',
      'gf',
      'gF',
      'g]',
      'g\x1d',
      'g}',
      '\x07f',
      '\x07F',
      '\x07]',
      '\x07\x1d',
      '\x07}',
    ]) {
      void it(`silently ignores Ctrl-W ${JSON.stringify(suffix)}`, async () => {
        const editor = testEditor();
        try {
          editor.setText('abc');
          await settle(editor);
          for (const key of `\x1b0\x17${suffix}x`) {
            editor.handleInput(key);
            await settle(editor);
          }
          assert.equal(editor.getText(), 'bc');
          assert.equal(
            await editor['nvim'].call('nvim_eval', ['winnr("$")']),
            1,
          );
          assert.equal(
            await editor['nvim'].call('nvim_eval', ['tabpagenr("$")']),
            1,
          );
        } finally {
          editor.dispose();
        }
      });
    }

    void it('preserves Insert-mode Ctrl-W word deletion', async () => {
      await expectEdit(
        'one two',
        {line: 0, column: 0},
        ['A', '\x17'],
        unsubmitted('one '),
      );
    });
  });

  void describe('unsupported commands', () => {
    for (const key of [
      ':',
      '/',
      '?',
      '!',
      '!!',
      'q:',
      'q/',
      'q?',
      '"=',
      '@=',
      'gQ',
      'ZZ',
      'ZQ',
      'ZR',
      '\x1a',
      'gf',
      'gF',
      'gx',
      '[f',
      ']f',
      '\x1e',
      'K',
    ]) {
      void it(`silently ignores ${JSON.stringify(key)}`, async () => {
        await expectEdit(
          'abc',
          {line: 0, column: 0},
          `${key}x`,
          unsubmitted('bc'),
        );
      });
    }
  });

  void describe('submission', () => {
    void it('does not submit ordinary Normal-mode commands', async () => {
      await expectEdit('abc', {line: 0, column: 0}, 'ggx', unsubmitted('bc'));
    });

    void it('submits on Enter', async () => {
      await expectEdit('abc', {line: 0, column: 0}, '\r', submitted('abc'));
      await expectEdit(
        'C:\\\\',
        {line: 0, column: 3},
        '\r',
        submitted('C:\\\\'),
      );
      await expectEdit(
        'foo\\bar',
        {line: 0, column: 4},
        '\r',
        submitted('foo\\bar'),
      );
    });

    void it('does not submit when Enter completes a pending Vim command', async () => {
      await expectEdit('a b', {line: 0, column: 1}, 'r\r', unsubmitted('a\nb'));
      await expectEdit(
        'abc\ndef\nghi',
        {line: 0, column: 0},
        'd\r',
        unsubmitted('ghi'),
      );
      await expectEdit(
        'a\nb\nc',
        {line: 0, column: 0},
        '2\rx',
        unsubmitted('a\nb\n'),
      );
      await expectEdit('abc', {line: 0, column: 0}, 'f\rx', unsubmitted('bc'));
    });

    void it('submits after a Normal-mode command enters Insert mode', async () => {
      await expectEdit(
        'abc',
        {line: 0, column: 2},
        ['A', '!', '\r'],
        submitted('abc!'),
      );
    });
  });
});

void describe('Insert mode', () => {
  void it('submits on Enter and preserves backslash continuation', async () => {
    await expectEdit(
      'abc',
      {line: 0, column: 0},
      ['i', '\r'],
      submitted('abc'),
    );
    await expectEdit(
      'abc',
      {line: 0, column: 2},
      'A\\\rZ',
      unsubmitted('abc\nZ'),
    );
  });

  void it('handles Backspace without leaving Insert mode', async () => {
    await expectEdit(
      'abc',
      {line: 0, column: 0},
      ['i', 'X\x7fZ'],
      unsubmitted('Zabc'),
    );
  });

  void it('inserts a literal less-than sign', async () => {
    await expectEdit(
      'abc',
      {line: 0, column: 0},
      ['i', '<'],
      unsubmitted('<abc'),
    );
  });

  void it('delegates Ctrl-D to the Pi editor', async () => {
    await expectEdit(
      'abc',
      {line: 0, column: 0},
      ['i', '\x04'],
      unsubmitted('bc'),
    );
  });

  void it('inserts a newline for Shift-Enter and stays in Insert mode', async () => {
    await expectEdit(
      'abc',
      {line: 0, column: 2},
      ['A', '\n', 'Z'],
      unsubmitted('abc\nZ'),
    );
    await expectEdit(
      'abc',
      {line: 0, column: 2},
      ['A', 'Y', '\n', 'Z', '\x1b', 'u'],
      unsubmitted('abc'),
    );
    const editor = testEditor();
    try {
      await settle(editor);
      for (const data of ['abc', '\x1b[13;2u', 'Z', '\x1b', 'u']) {
        editor.handleInput(data);
        await settle(editor);
      }
      assert.equal(editor.getText(), '');
    } finally {
      editor.dispose();
    }
  });

  void it('ignores expression-register command-line entry while preserving Ctrl-R registers', async () => {
    for (const prefix of ['', '\x12', '\x0f', '\x10']) {
      await expectEdit(
        'abc',
        {line: 0, column: 2},
        ['A', `\x12${prefix}=Z`],
        unsubmitted('abcZ'),
      );
    }
    await expectEdit(
      'abc',
      {line: 0, column: 0},
      ['R', '\x12=Z'],
      unsubmitted('Zbc'),
    );
    await expectEdit(
      'abc',
      {line: 0, column: 0},
      ['"ayiwA', '\x12a'],
      unsubmitted('abcabc'),
    );
  });
});

void describe('Visual mode', () => {
  for (const key of ['!', '"=', 'gx', 'K', '\x1a']) {
    void it(`silently ignores ${JSON.stringify(key)} without losing the selection`, async () => {
      await expectEdit(
        'abc',
        {line: 0, column: 0},
        `vl${key}x`,
        unsubmitted('c'),
      );
    });
  }

  void it('uses Ctrl-V for blockwise editing', async () => {
    await expectEdit(
      'abc\ndef',
      {line: 0, column: 1},
      '\x16jld',
      unsubmitted('a\nd'),
    );
  });
});

void describe('Ctrl-D synchronization', () => {
  for (const normal of [false, true]) {
    for (const data of ['\x04', '\x1b[100;6u']) {
      void it(`exits an empty prompt with ${JSON.stringify(data)}, normal=${normal}`, async () => {
        const editor = testEditor();
        let exits = 0;
        editor.onCtrlD = () => exits++;
        try {
          await settle(editor);
          if (normal) {
            editor.handleInput('\x1b');
            await settle(editor);
          }
          editor.handleInput(data);
          assert.equal(exits, 1);
          await settle(editor);
        } finally {
          editor.dispose();
        }
      });
    }
    for (const data of normal ? ['\x1b[100;6u'] : ['\x04', '\x1b[100;6u']) {
      void it(`synchronizes deletion with ${JSON.stringify(data)}, normal=${normal}`, async () => {
        const editor = testEditor();
        try {
          editor.setText('éabc');
          await settle(editor);
          editor.handleInput('\x1b');
          await settle(editor);
          editor.handleInput('0l');
          await settle(editor);
          if (!normal) {
            editor.handleInput('i');
            await settle(editor);
          }
          editor.handleInput(data);
          await settle(editor);
          assert.equal(editor.getText(), 'ébc');
          assert.deepEqual(
            await editor['nvim'].call('nvim_buf_get_lines', [0, 0, -1, true]),
            ['ébc'],
          );
          assert.deepEqual(
            await editor['nvim'].call('nvim_win_get_cursor', [0]),
            [1, 2],
          );
          assert.equal(
            ((await editor['nvim'].call('nvim_get_mode')) as {mode: string})
              .mode,
            normal ? 'n' : 'i',
          );
          editor.handleInput(normal ? 'x' : 'Z');
          await settle(editor);
          assert.equal(editor.getText(), normal ? 'éc' : 'éZbc');
        } finally {
          editor.dispose();
        }
      });
    }
  }

  void it('synchronizes deletion of a newline in Insert mode', async () => {
    await expectEdit(
      'ab\ncd',
      {line: 0, column: 1},
      ['a', '\x04', 'Z'],
      unsubmitted('abZcd'),
    );
  });

  void it('cancels pending commands and submodes and clamps cursor on synchronize', async () => {
    for (const [initial, setup, expected] of [
      ['abc', ['0', 'r', '\x1b[100;6u', 'l', 'x'], 'b'],
      ['abc', ['0', 'd', '\x1b[100;6u', 'l'], 'bc'],
      ['ab', ['$', '\x1b[100;6u', '\x1b[100;6u'], ''],
      ['abc', ['0', 'v', 'l', '\x1b[100;6u'], 'ac'],
    ] as const) {
      const editor = testEditor();
      try {
        editor.setText(initial);
        await settle(editor);
        for (const data of ['\x1b', ...setup]) {
          editor.handleInput(data);
          await settle(editor);
        }
        assert.equal(editor.getText(), expected);
        assert.equal(editor['mode'], 'NORMAL');
      } finally {
        editor.dispose();
      }
    }
  });

  void it('keeps unshifted Ctrl-D in Neovim for nonempty Normal mode', async () => {
    await expectEdit('abc', {line: 0, column: 0}, '\x04', unsubmitted('abc'));
  });
});

void describe('Pi shortcut routing', () => {
  for (const normal of [false, true]) {
    void it(`routes Shift+Alt+Up to dequeue, normal=${normal}`, async () => {
      const editor = testEditor();
      let dequeues = 0;
      editor.onAction('app.message.dequeue', () => {
        dequeues++;
        editor.setText('queued message');
      });
      try {
        await settle(editor);
        if (normal) {
          editor.handleInput('\x1b');
          await settle(editor);
        }
        editor.handleInput('\x1b[1;4A');
        assert.equal(dequeues, 1);
        await settle(editor);
        assert.equal(editor.getText(), 'queued message');
        assert.deepEqual(
          await editor['nvim'].call('nvim_buf_get_lines', [0, 0, -1, true]),
          ['queued message'],
        );
      } finally {
        editor.dispose();
      }
    });

    void it(`routes follow-up, thinking, and extension shortcuts, normal=${normal}`, async () => {
      const editor = testEditor();
      let followUps = 0;
      let cycles = 0;
      let extShortcuts = 0;
      editor.onAction('app.message.followUp', () => followUps++);
      editor.onAction('app.thinking.cycle', () => cycles++);
      editor.onExtensionShortcut = data => {
        if (!matchesKey(data, 'ctrl+alt+p')) return false;
        extShortcuts++;
        return true;
      };
      try {
        await settle(editor);
        if (normal) {
          editor.handleInput('\x1b');
          await settle(editor);
        }
        editor.handleInput('\x1b[13;3u');
        assert.equal(followUps, 1);
        editor.handleInput('\x1b[Z');
        assert.equal(cycles, 1);
        editor.handleInput('\x1b[112;7u');
        assert.equal(extShortcuts, 1);
      } finally {
        editor.dispose();
      }
    });
  }

  void it('routes configured dequeue bindings in Insert mode', async () => {
    const editor = testEditor();
    let dequeues = 0;
    editor.onAction('app.message.dequeue', () => dequeues++);
    try {
      await settle(editor);
      editor.handleInput('\x1b[113;3u');
      assert.equal(dequeues, 1);
    } finally {
      editor.dispose();
    }
  });

  const shortcuts = piShortcuts.map(([letter, action]) => {
    const code = letter.charCodeAt(0);
    return {
      key: `<C-${letter}>`,
      action,
      inputs: [String.fromCharCode(code - 96), `\x1b[${code};5u`],
      shiftedInputs: [`\x1b[${code};6u`, `\x1b[27;6;${code}~`],
    };
  });
  const cases = shortcuts.flatMap(({key, action, inputs, shiftedInputs}) => [
    ...inputs.map(data => ({key, action, data, shifted: false})),
    ...shiftedInputs.map(data => ({
      key: key.replace('<C-', '<C-S-'),
      action,
      data,
      shifted: true,
    })),
  ]);
  for (const {key, action, data, shifted} of cases) {
    for (const normal of [false, true]) {
      void it(`routes ${JSON.stringify(data)} in ${normal ? 'Normal' : 'Insert'} mode`, async () => {
        const editor = testEditor();
        let toggles = 0;
        if (action === 'app.clipboard.pasteImage') {
          editor.onPasteImage = () => toggles++;
        } else {
          editor.onAction(action, () => toggles++);
        }
        try {
          await settle(editor);
          if (normal) {
            editor.handleInput('\x1b');
            await settle(editor);
          }
          // A mapping makes delivery to Neovim observable in either mode.
          await editor['nvim'].call('nvim_set_keymap', [
            normal ? 'n' : 'i',
            key,
            normal ? 'iX<Esc>' : 'X',
            {noremap: true},
          ]);
          editor.handleInput(data);
          const sentToNvim = normal && !shifted;
          assert.equal(toggles, sentToNvim ? 0 : 1);
          await settle(editor);
          assert.equal(editor.getText(), sentToNvim ? 'X' : '');
          assert.equal(editor['mode'], normal ? 'NORMAL' : 'INSERT');
        } finally {
          editor.dispose();
        }
      });
    }
  }
});

void describe('Terminal key translation', () => {
  const mappings = [
    {data: '\x1b[27;5u', key: '<C-Esc>'},
    {data: '\x1b[27;5;27~', key: '<C-Esc>'},
    {data: '\x1b[119;5u', key: '<C-w>'},
    {data: '\x1b[1;3D', key: '<A-Left>'},
    {data: '\x1b[Z', key: '<S-Tab>'},
    {data: '\x1b[11;5~', key: '<C-F1>'},
    {data: '\x1b[43;5u', key: '<C-+>'},
    {data: '\x1b[61:43;6u', key: '<C-+>'},
    {data: '\x1b[60;5u', key: '<C-LT>'},
    {data: '\x1b[97;7u', key: '<C-A-a>'},
    {data: '\x7f', key: '<BS>'},
    {data: '\x1b[3~', key: '<Del>'},
  ];
  for (const {data, key} of mappings) {
    void it(`forwards ${JSON.stringify(data)} as ${key}`, async () => {
      const editor = testEditor();
      try {
        await settle(editor);
        // A Neovim mapping verifies key identity, including its modifiers.
        await editor['nvim'].call('nvim_set_keymap', [
          'i',
          key,
          'X',
          {noremap: true},
        ]);
        editor.handleInput(data);
        await settle(editor);
        assert.equal(editor.getText(), 'X');
      } finally {
        editor.dispose();
      }
    });
  }

  const inputs = [
    {data: '\x1b[27;5u', expected: 'hello'},
    {data: '\x1b[999;5u', expected: 'hello'},
    {data: '\x1b[57441u', expected: 'hello'},
    {data: '\x1b[57376u', expected: 'hello'},
    {data: '\x1b[120;9u', expected: 'hello'},
    {data: '\x1b[120;13u', expected: 'hello'},
    {data: '\x1b[97u', expected: 'helloa'},
    {data: '\x1b[97:65;2u', expected: 'helloA'},
    {data: '\x1b[27;2;65~', expected: 'helloA'},
    {data: '\x1b[27;2;58~', expected: 'hello:'},
    {data: '\x1b[233u', expected: 'helloé'},
    {data: '\x1b[60u', expected: 'hello<'},
    {data: '<Esc><BS>é+', expected: 'hello<Esc><BS>é+'},
    {
      data: '\x1b[200~<Esc>\x1b[27;5u\x1b[201~',
      expected: 'hello<Esc>\x1b[27;5u',
    },
  ];
  for (const {data, expected} of inputs) {
    void it(`safely handles ${JSON.stringify(data)} in Insert mode`, async () => {
      const editor = testEditor();
      try {
        await settle(editor);
        editor.handleInput('hello');
        await settle(editor);
        editor.handleInput(data);
        await settle(editor);
        assert.equal(editor.getText(), expected);
      } finally {
        editor.dispose();
      }
    });
  }

  void it('ignores unhandled Super shortcuts in Normal mode instead of treating them as Shift', async () => {
    const editor = testEditor();
    try {
      editor.setText('hello');
      await settle(editor);
      for (const data of ['\x1b', '\x1b[120;9u', '\x1b[100;9u']) {
        editor.handleInput(data);
        await settle(editor);
      }
      assert.equal(editor.getText(), 'hello');
    } finally {
      editor.dispose();
    }
  });
});

void describe('Cursor synchronization', () => {
  void it('remains responsive with a prompt longer than 2,000 characters', async () => {
    const text = 'a'.repeat(2500);
    await expectEdit(
      text,
      {line: 0, column: 2499},
      '0x',
      unsubmitted(text.slice(1)),
    );
  });
});

void describe('Input ordering', () => {
  void it('preserves in-flight keystrokes across Enter and into the next prompt', async () => {
    const editor = testEditor();
    const submissions: string[] = [];
    editor.onSubmit = text => submissions.push(text);
    editor.onAction('app.message.dequeue', () => editor.setText('queued'));
    try {
      await settle(editor);
      for (const key of 'hi\rok') editor.handleInput(key);
      await settle(editor);
      assert.deepEqual(submissions, ['hi']);
      assert.equal(editor.getText(), 'ok');

      editor.handleInput('!');
      editor.handleInput('\x1b[1;4A');
      editor.handleInput('?');
      await settle(editor);
      assert.equal(editor.getText(), 'queued?');

      editor.handleInput('z');
      editor.handleInput('w');
      editor.setText('first');
      editor.setText('replaced');
      await settle(editor);
      assert.equal(editor.getText(), 'replaced');
      assert.deepEqual(
        await editor['nvim'].call('nvim_buf_get_lines', [0, 0, -1, true]),
        ['replaced'],
      );
    } finally {
      editor.dispose();
    }
  });

  void it('orders mode switches before Enter, paste, and Pi shortcuts', async () => {
    await expectEdit('abc', {line: 0, column: 2}, 'A!\r', submitted('abc!'));

    const editor = testEditor();
    const submissions: string[] = [];
    let toggles = 0;
    editor.onSubmit = text => submissions.push(text);
    editor.onAction('app.tools.expand', () => toggles++);
    try {
      await settle(editor);
      editor.handleInput('\x1b');
      editor.handleInput('\x0f');
      await settle(editor);
      assert.equal(toggles, 0);

      editor.handleInput('i');
      editor.handleInput('\x0f');
      editor.handleInput('\x1b[200~pasted\x1b[201~\r');
      await settle(editor);
      assert.equal(toggles, 1);
      assert.deepEqual(submissions, ['pasted']);
    } finally {
      editor.dispose();
    }
  });
});

void describe('Process lifecycle', () => {
  void it('terminates Neovim promptly even while blocked waiting for a key', async () => {
    const editor = testEditor();
    try {
      editor.setText('abc');
      await settle(editor);
      editor.handleInput('\x1b');
      editor.handleInput('r');
      await settle(editor);
      const state = (await editor['nvim'].call('nvim_get_mode', [])) as {
        blocking: boolean;
      };
      assert.equal(state.blocking, true);

      const proc = editor['nvim']['process'];
      const exited = new Promise<boolean>(resolve => {
        const timer = setTimeout(() => resolve(false), 1000);
        proc.once('exit', () => {
          clearTimeout(timer);
          resolve(true);
        });
      });
      editor.dispose();
      assert.equal(await exited, true);
    } finally {
      editor.dispose();
    }

    // Immediate disposal during startup and subsequent input must not throw.
    const immediate = testEditor();
    immediate.dispose();
    immediate.handleInput('x');
    await settle(immediate);
  });

  void it('disposes the previous editor when the factory is re-invoked', async () => {
    const handlers = new Map<string, (...args: unknown[]) => void>();
    let factory:
      | ((
          tui: TUI,
          theme: EditorTheme,
          kb: KeybindingsManager,
        ) => EditorComponent)
      | undefined;
    extension({
      on: (event: string, handler: (...args: unknown[]) => void) => {
        handlers.set(event, handler);
      },
    } as never);
    const ctx = {
      mode: 'tui',
      ui: {
        notify() {},
        setEditorComponent(next: typeof factory) {
          factory = next;
        },
      },
    };
    handlers.get('session_start')!({}, ctx);

    const tui = {terminal: {columns: 80, rows: 24}, requestRender() {}} as TUI;
    const theme = {borderColor: (s: string) => s} as EditorTheme;
    const kb = {matches: () => false} as unknown as KeybindingsManager;

    const first = factory!(tui, theme, kb) as NvimEditor;
    const firstProc = first['nvim']['process'];
    const firstExited = new Promise<void>(resolve =>
      firstProc.once('exit', () => resolve()),
    );
    const second = factory!(tui, theme, kb) as NvimEditor;
    await firstExited;

    const secondProc = second['nvim']['process'];
    const secondExited = new Promise<void>(resolve =>
      secondProc.once('exit', () => resolve()),
    );
    handlers.get('session_shutdown')!({}, ctx);
    await secondExited;
    assert.equal(factory, undefined);
  });
});

function tuiKeybindings(userBindings?: KeybindingsConfig): KeybindingsManager {
  return new TuiKeybindingsManager(
    {
      ...TUI_KEYBINDINGS,
      'app.interrupt': {defaultKeys: 'escape'},
      'app.clear': {defaultKeys: 'ctrl+c'},
      'app.exit': {defaultKeys: 'ctrl+d'},
    },
    userBindings,
  ) as unknown as KeybindingsManager;
}

void describe('Autocomplete', () => {
  void it('matches default slash-command completion, arguments, and submission', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pi-nvim-'));
    writeFileSync(join(dir, 'alpha.txt'), '');
    const editor = testEditor(tuiKeybindings());
    const submissions: string[] = [];
    const keybindings = getKeybindings();
    editor.onSubmit = text => {
      // Slash commands can build UI and read keybinding hints before input handling returns.
      assert.deepEqual(
        getKeybindings().getKeys('tui.select.confirm'),
        keybindings.getKeys('tui.select.confirm'),
      );
      submissions.push(text);
    };
    editor.setAutocompleteProvider(
      new CombinedAutocompleteProvider(
        [
          {
            name: 'model',
            getArgumentCompletions: prefix =>
              ['claude', 'gemini']
                .filter(m => m.startsWith(prefix))
                .map(m => ({value: m, label: m})),
          },
          {name: 'open'},
        ],
        dir,
      ),
    );
    try {
      await settle(editor);
      for (const ch of '/mo') {
        editor.handleInput(ch);
        await settle(editor);
      }
      assert.equal(editor.isShowingAutocomplete(), true);
      editor.handleInput('\r');
      await settle(editor);
      assert.deepEqual(submissions, ['/model']);
      assert.equal(getKeybindings(), keybindings);
      assert.equal(editor.getText(), '');

      // Backspacing from a non-matching slash prefix re-opens the menu; Tab inserts `/model `.
      for (const ch of '/modx\x7f') {
        editor.handleInput(ch);
        await settle(editor);
      }
      assert.equal(editor.isShowingAutocomplete(), true);
      editor.handleInput('\t');
      await settle(editor);
      assert.equal(editor.getText(), '/model ');

      // Slash-command argument completion inserts on Enter without submitting.
      editor.handleInput('c');
      await settle(editor);
      assert.equal(editor.isShowingAutocomplete(), true);
      editor.handleInput('\r');
      await settle(editor);
      assert.equal(editor.getText(), '/model claude');
      assert.equal(submissions.length, 1);

      // Slash lines complete file arguments without buffer-word pollution
      // and ignore Tab on `/open `.
      editor.setText('/open \nalpine');
      await settle(editor);
      for (const key of ['\x1b', 'ggA', '\t']) {
        editor.handleInput(key);
        await settle(editor);
      }
      assert.equal(editor.getLines()[0], '/open ');
      for (const ch of 'a\t') {
        editor.handleInput(ch);
        await settle(editor);
      }
      assert.equal(editor.getLines()[0], '/open alpha.txt');

      // Lines below line 0 starting with `/` still indent and complete buffer keywords.
      editor.setText('uniqueword\n/comment ');
      await settle(editor);
      for (const ch of '\tuni\t') editor.handleInput(ch);
      await settle(editor);
      assert.equal(editor.getLines()[1], '/comment \tuniqueword');
    } finally {
      editor.dispose();
      rmSync(dir, {recursive: true, force: true});
    }
  });

  void it('unites Pi file suggestions with Neovim buffer keywords', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pi-nvim-'));
    writeFileSync(join(dir, 'alpha.txt'), '');
    writeFileSync(join(dir, 'foo-all.ts'), '');
    const editor = testEditor(tuiKeybindings());
    editor.setAutocompleteProvider(new CombinedAutocompleteProvider([], dir));
    try {
      editor.setText('alpine 界é_word al');
      await settle(editor);

      // Tab unites `alpha.txt` (Pi) and `alpine` (Neovim);
      // Ctrl-N selects `alpine`, and Ctrl-Y accepts.
      editor.handleInput('\t');
      await settle(editor);
      assert.equal(editor.isShowingAutocomplete(), true);
      editor.handleInput('\x0e');
      editor.handleInput('\x19');
      await settle(editor);
      assert.equal(editor.getText(), 'alpine 界é_word alpine');

      // Single-match Unicode keyword auto-completes on Tab and syncs to Neovim.
      for (const ch of ' 界é\t!') editor.handleInput(ch);
      await settle(editor);
      assert.equal(editor.getText(), 'alpine 界é_word alpine 界é_word!');

      // Prefix alignment merges `foo-all.ts` (prefix `foo-al`) with `alpine` (base `al`).
      for (const ch of ' foo-al\t') {
        editor.handleInput(ch);
        await settle(editor);
      }
      assert.equal(editor.isShowingAutocomplete(), true);
      editor.handleInput('\x0e');
      editor.handleInput('\t');
      await settle(editor);
      assert.ok(editor.getText().endsWith(' foo-alpine'));

      // Empty `pi.items` ignores `pi.prefix`, and shorter custom `pi.prefix` stays intact.
      const base = new CombinedAutocompleteProvider([], dir);
      editor.setAutocompleteProvider({
        getSuggestions: async () => ({prefix: '', items: []}),
        applyCompletion: base.applyCompletion.bind(base),
      });
      editor.setText('foo_bar_baz foo_bar');
      await settle(editor);
      editor.handleInput('\t');
      await settle(editor);
      assert.equal(editor.getText(), 'foo_bar_baz foo_bar_baz');

      editor.setAutocompleteProvider({
        getSuggestions: async () => ({
          prefix: 'bar',
          items: [{value: 'barista', label: 'barista'}],
        }),
        applyCompletion: base.applyCompletion.bind(base),
      });
      editor.setText('foo_bar_baz foo_bar');
      await settle(editor);
      editor.handleInput('\t');
      await settle(editor);
      assert.equal(editor.getText(), 'foo_bar_baz foo_barista');

      // Only the 10 most recent history entries contribute keyword completions.
      editor.setAutocompleteProvider(base);
      editor.addToHistory('stale_keyword');
      for (let i = 0; i < 10; i++) editor.addToHistory(`recent_keyword_${i}`);
      editor.setText('stale_k');
      await settle(editor);
      editor.handleInput('\t');
      await settle(editor);
      assert.equal(editor.getText(), 'stale_k');

      editor.setText('recent_keyword_0');
      await settle(editor);
      for (const ch of ['\x7f', '\t']) {
        editor.handleInput(ch);
        await settle(editor);
      }
      assert.equal(editor.isShowingAutocomplete(), true);
      editor.handleInput('\t');
      await settle(editor);
      assert.equal(editor.getText(), 'recent_keyword_9');
    } finally {
      editor.dispose();
      rmSync(dir, {recursive: true, force: true});
    }
  });

  void it('supports Ctrl-N/Ctrl-P/Ctrl-E, Tab indentation, and Esc cancellation', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pi-nvim-'));
    const editor = testEditor(tuiKeybindings());
    let interrupts = 0;
    editor.onEscape = () => interrupts++;
    editor.setAutocompleteProvider(new CombinedAutocompleteProvider([], dir));
    try {
      await settle(editor);
      // Tab at start of line or after whitespace inserts a literal tab instead of completing.
      editor.handleInput('\t');
      await settle(editor);
      assert.equal(editor.getText(), '\t');
      assert.equal(editor.isShowingAutocomplete(), false);

      editor.setText('alpha alpine al');
      await settle(editor);
      // Ctrl-P opens completion starting from the last item (`alpine`);
      // Ctrl-E cancels in Insert mode.
      editor.handleInput('\x10');
      await settle(editor);
      assert.equal(editor.isShowingAutocomplete(), true);
      editor.handleInput('\x19');
      await settle(editor);
      assert.equal(editor.getText(), 'alpha alpine alpine');

      editor.setText('alpha alpine al');
      await settle(editor);
      editor.handleInput('\x10');
      await settle(editor);
      editor.handleInput('\x05');
      await settle(editor);
      assert.equal(editor.isShowingAutocomplete(), false);
      editor.handleInput('p');
      await settle(editor);
      assert.equal(editor.getText(), 'alpha alpine alp');

      // Typing a non-keyword character closes forced completion instead of matching empty base.
      editor.handleInput('\x0e');
      await settle(editor);
      assert.equal(editor.isShowingAutocomplete(), true);
      editor.handleInput('(');
      await settle(editor);
      assert.equal(editor.isShowingAutocomplete(), false);

      // Same-line forward wrap prefers words after the cursor over words before it.
      editor.setText('al_before al al_after');
      await settle(editor);
      for (const key of ['\x1b', '011la', '\x0e\x19']) {
        for (const ch of key) editor.handleInput(ch);
        await settle(editor);
      }
      assert.equal(editor.getText(), 'al_before al_after al_after');

      // Single Esc cancels the menu and enters Normal mode; rapid second Esc interrupts Pi.
      editor.setText('alpha alpine al');
      await settle(editor);
      editor.handleInput('\x0e');
      await settle(editor);
      assert.equal(editor.isShowingAutocomplete(), true);
      editor.handleInput('\x1b');
      await settle(editor);
      assert.equal(editor.isShowingAutocomplete(), false);
      assert.equal(editor['mode'], 'NORMAL');
      assert.equal(interrupts, 0);
      editor.handleInput('\x1b');
      assert.equal(interrupts, 1);
    } finally {
      editor.dispose();
      rmSync(dir, {recursive: true, force: true});
    }
  });
});

void describe('Prompt history', () => {
  void it('browses history at logical line boundaries and resets on edit', async () => {
    const editor = testEditor(
      tuiKeybindings({
        'tui.editor.historyPrevious': 'ctrl+up',
        'tui.editor.historyNext': 'ctrl+down',
      }),
    );
    const wrapped = 'a'.repeat(40);
    try {
      editor.render(16);
      editor.addToHistory(wrapped);
      editor.addToHistory('multi 1\nmulti 2');
      editor.setText('draft');
      await settle(editor);

      // First Up on a non-empty top line jumps to column 0; second Up enters history.
      editor.handleInput('\x1b[A');
      await settle(editor);
      assert.equal(editor.getText(), 'draft');
      assert.deepEqual(editor.getCursor(), {line: 0, col: 0});
      editor.handleInput('\x1b[A');
      await settle(editor);
      assert.equal(editor.getText(), 'multi 1\nmulti 2');

      // Up again reaches a soft-wrapped single-line entry; Down exits it without getting trapped.
      editor.handleInput('\x1b[A');
      await settle(editor);
      assert.equal(editor.getText(), wrapped);
      editor.handleInput('\x1b[B');
      await settle(editor);
      assert.equal(editor.getText(), 'multi 1\nmulti 2');

      // Up inside `multi 1\nmulti 2` moves within the buffer first before stepping history.
      editor.handleInput('\x1b[A');
      await settle(editor);
      assert.equal(editor.getText(), 'multi 1\nmulti 2');
      editor.handleInput('\x1b[B');
      await settle(editor);
      assert.equal(editor.getText(), 'multi 1\nmulti 2');

      // Down on the last line restores `draft` at column 0; Down again jumps to line end.
      editor.handleInput('\x1b[B');
      await settle(editor);
      assert.equal(editor.getText(), 'draft');
      assert.deepEqual(editor.getCursor(), {line: 0, col: 0});
      editor.handleInput('\x1b[B');
      await settle(editor);
      assert.deepEqual(editor.getCursor(), {line: 0, col: 5});

      // Navigating to an entry identical to the draft still moves Neovim's cursor to column 0.
      editor.setText('multi 1\nmulti 2');
      await settle(editor);
      editor.handleInput('\x1b[1;5A');
      await settle(editor);
      assert.deepEqual(editor.getCursor(), {line: 0, col: 0});
      editor.handleInput('\x1b[1;5B');
      await settle(editor);
      assert.deepEqual(editor.getCursor(), {line: 1, col: 7});

      // Explicit history bindings work in Normal mode while keeping Normal mode active.
      editor.handleInput('\x1b');
      await settle(editor);
      editor.handleInput('\x1b[1;5A');
      await settle(editor);
      assert.equal(editor.getText(), 'multi 1\nmulti 2');
      assert.equal(editor['mode'], 'NORMAL');

      // Editing resets history navigation so Down does not overwrite the edited buffer.
      editor.handleInput('x');
      await settle(editor);
      editor.handleInput('\x1b[1;5B');
      await settle(editor);
      assert.equal(editor.getText(), 'ulti 1\nmulti 2');
    } finally {
      editor.dispose();
    }
  });
});
