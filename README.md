# Autofill Solver

A Chrome extension (Manifest V3) that reads a homework activity, asks Claude for the answers, and fills them into the page. It lives in Chrome's side panel.

## Load the extension

There is no build step.

1. Download or clone this repository.
2. Open `chrome://extensions` in Chrome.
3. Turn on **Developer mode** (top right).
4. Click **Load unpacked** and choose the repository folder (the one containing `manifest.json`).
5. Pin the extension, then click its icon to open the side panel. The shortcut **Alt+Shift+S** solves and fills the current activity.

After you edit any file, click the reload icon on the extension's card in `chrome://extensions`.

## Set your API key

The extension calls the Anthropic API directly from your browser, so you need your own key.

1. Create a key at [console.anthropic.com](https://console.anthropic.com). Copy it with the Copy button right away, because the console only shows the full key once.
2. Open the side panel and expand **Options & AI settings**.
3. Paste the key into the API key field. It starts with `sk-ant-`.

The key is saved in `chrome.storage.local` on your machine and is only sent to Anthropic. The model defaults to `claude-sonnet-5-5`. You can change it in the same section, and the "fast" speed setting uses `claude-haiku-5-5`.

## Supported sites

- **WebAssign** (`webassign.net`) has dedicated support, including math answers and graphs.
- **Any other site** works through general detection of text boxes, dropdowns, radio buttons and checkboxes, plus drag-and-drop and short-response modes. This covers many homework platforms, but results vary with how a page is built, so check the filled answers before submitting.
- **Listening activities** in any language can be transcribed on-device with Whisper (the first use downloads a model) and then answered.

The extension requests access to all sites (`<all_urls>`) so it can work on whichever platform your course uses. It only acts on the tab you run it on.
