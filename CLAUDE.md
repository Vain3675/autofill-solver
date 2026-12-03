# Autofill Solver

Chrome extension (Manifest V3) that solves and fills homework activities using the Anthropic Claude API.

## Commit Convention

Use [Conventional Commits](https://www.conventionalcommits.org/):

```
<type>(<scope>): <short summary>
```

**Types:** `feat`, `fix`, `refactor`, `style`, `docs`, `chore`, `perf`, `test`

**Scopes:** `panel`, `page`, `prompt`, `audio`, `drag`, `webassign`, `ui`, `api`

Examples:
- `feat(drag): add image label support for picture-based exercises`
- `fix(panel): split comma-separated category items into individual drags`
- `style(ui): redesign panel with organized sections`
- `refactor(page): extract toDraggable helper from findLabel`

Keep the summary under 72 characters. Use the body for details when needed.

## Architecture

- **manifest.json** — Chrome extension manifest (V3)
- **panel.html / panel.js** — Side panel entry point (loaded as an ES module, no build step): theme, tabs, fill/preview/pick, solve flows, audio flows
- **core.js** — Shared panel helpers: DOM handles, status line, debug log, shared `state` and `hooks`
- **settings.js** — Settings load/save and model selection
- **api.js** — Claude API client (retries, continuation) and response parsers
- **capture.js** — Screenshots and full-resolution content images
- **study.js** — Study list: saving, flashcards, CSV export
- **webassign-ui.js** — WebAssign panel logic: solve, fill, fix errors, graph tools
- **page.js** — Injected into the page via `chrome.scripting.executeScript`; handles field detection, sorting, filling, drag simulation
- **prompt.js** — System prompts for Claude (main, WebAssign, short response)
- **audio.js** — Audio capture and Whisper transcription
- **webassign.js** — WebAssign-specific logic (math, graphs)
- **inspect.js** — Graph inspector for WebAssign
- **background.js** — Service worker (keyboard shortcut, side panel registration)
- **lib/** — Whisper WASM binaries and transformers.js runtime
