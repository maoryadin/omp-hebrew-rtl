# omp-hebrew-rtl

Readable Hebrew for [omp](https://github.com/can1357/oh-my-pi) in [Ghostty](https://ghostty.org) and [Orca](https://github.com/stablyai/orca) on macOS.

Ghostty draws every line left to right ([ghostty#1442](https://github.com/ghostty-org/ghostty/issues/1442)), and Orca's terminal reorders Hebrew only in some places ([orca#11350](https://github.com/stablyai/orca/issues/11350)), so Hebrew looks backward. This extension puts Hebrew in visual order just before omp draws it.

| | On screen |
| --- | --- |
| Without | letters of each Hebrew word run left to right |
| With | Hebrew reads right to left; English, numbers and paths keep their order |

It covers the prompt (including the cursor), replies, command output, tables and lists. Only the display changes: the model and saved sessions get the original text.

## Requirements

- macOS (uses the system ICU library, no npm dependencies)
- Ghostty without its own right-to-left support, or Orca's terminal
- omp 19.8.14, the version it was tested with

It does nothing on other systems or in other terminals.

## Install

```sh
omp plugin install github:maoryadin/omp-hebrew-rtl
```

Or copy `hebrew-rtl.ts` into `~/.omp/agent/extensions/`. Then restart omp.

### Hebrew font in Ghostty (optional)

If Ghostty falls back to a thin Hebrew font, Cousine is a heavier monospaced one:

```sh
brew install --cask font-cousine
```

Add to `~/.config/ghostty/config` and restart Ghostty:

```
font-codepoint-map = U+0590-U+05FF,U+FB1D-U+FB4F=Cousine
```

## Limitations

- The terminal copies what is on screen, so the extension puts copied Hebrew back in normal order on the clipboard, as plain text. That takes about 0.2 seconds; pasting sooner gives it backward. The omp that showed the text must still be running.
- The clipboard is read only while Ghostty or Orca is in front.
- Lines read right to left but stay aligned to the left.
- Each screen line takes the direction of most of its words, so a command with a lot of Hebrew can look rearranged.
- Hebrew only. Arabic is not handled.
- omp has no official hook for this. The extension wraps an internal class (`FrameWriter`), so an omp update can break it.
- If your terminal adds full right-to-left support, remove this extension or Hebrew may be reversed again.

## Uninstall

```sh
omp plugin uninstall omp-hebrew-rtl
```

Or delete the copied file. Then restart omp.

## License

MIT
