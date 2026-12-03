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
- **panel.html / panel.js** — Side panel UI and orchestration (solve flow, API calls, fill triggers)
- **page.js** — Injected into the page via `chrome.scripting.executeScript`; handles field detection, sorting, filling, drag simulation
- **prompt.js** — System prompts for Claude (main, WebAssign, short response)
- **audio.js** — Audio capture and Whisper transcription
- **webassign.js** — WebAssign-specific logic (math, graphs)
- **inspect.js** — Graph inspector for WebAssign
- **background.js** — Service worker (keyboard shortcut, side panel registration)
- **lib/** — Whisper WASM binaries and transformers.js runtime
