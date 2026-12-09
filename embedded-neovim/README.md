# Embedded Neovim for Pi

Tiny [Pi] extension that replaces the prompt editor with a `CustomEditor`
backed by embedded [Neovim].

- Looks for `nvim` on `PATH`.
- Double-tap `Esc` to send a single `Esc` to Pi
  (single-tap enters normal mode).
- Some commands which don't make sense in the context of a prompt editor are disabled:
  * Ex commands and searches (`:`, `/`, and `?` in normal mode).
  * Lifecycle commands (quit, suspend, etc.).
  * Commands that open files or man pages.
  * Any tab-/window-/split- related command.
- From normal mode, `Ctrl+v` enters visual block mode as normal in Vim.
  From insert mode, `Ctrl+v` can be used to paste images as normal in Pi.

Uses Neovim's built-in Markdown syntax highlighting based on [Tree-sitter].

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
