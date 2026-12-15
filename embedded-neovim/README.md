# Embedded Neovim for Pi

Tiny [Pi] extension that replaces the prompt editor with a `CustomEditor`
backed by embedded [Neovim].

Because it uses real Neovim under the hood,
the vast majority of Vim keybindings and functionality should work correctly,
including arbitrary command composition, smart navigation, macros, labels, registers,
undo / redo, visual / line / block modes, wrapped text, etc.
It even uses Neovim's built-in Markdown syntax highlighting based on [Tree-sitter].
In general, all Vim-related functionality should be available by default,
diverging in minimal ways to make it work better with Pi:

- Double-tap `Esc` to send a single `Esc` to Pi
  (single-tap enters normal mode).
- `Return` submits the prompt.
  `Shift+Return` inserts a newline in insert mode.
- Some commands which don't make sense in the context of a prompt editor are disabled:
  * Ex commands and searches (`:`, `/`, and `?` in normal mode).
  * Lifecycle commands (quit, suspend, etc.).
  * Commands that open files or man pages.
  * Any tab-/window-/split- related command.
- From normal mode, `Ctrl+v` enters visual block mode as normal in Vim.
  From insert mode, `Ctrl+v` can be used to paste images as normal in Pi.
- Autocomplete uses Pi's native suggestion UI outside the editor window.

[Pi]: https://pi.dev/
[Neovim]: https://neovim.io/
[Tree-sitter]: https://tree-sitter.github.io/tree-sitter/

## Use

First, [install Neovim](https://neovim.io/doc/install/)
and make sure the `nvim` binary is available on your `PATH`.

Then, install this extension:

```sh
pi install npm:@ouillie/embedded-neovim
```
