# browser-extensions

Personal monorepo of lightweight, zero-dependency, cross-browser WebExtensions (Manifest V3).

Each top-level folder is a standalone unpacked extension that can be loaded directly into Chromium-based browsers or Firefox without a build step.

## Extensions

| Extension | Description |
| --- | --- |
| [`x-photo-zoom`](./x-photo-zoom/) | Zero-overhead lightbox image zoomer, panner, and automatic `name=orig` full-resolution loader for X (`x.com` / `twitter.com`). |

## Repository Layout

```text
browser-extensions/
├── .gitignore
├── README.md
└── x-photo-zoom/
    ├── manifest.json
    ├── rules.json
    ├── content.js
    └── README.md
```

## Loading an Extension Locally

### Chrome / Edge / Brave / Arc
1. Open `chrome://extensions` (or `edge://extensions`, `brave://extensions`).
2. Enable **Developer mode** (top right).
3. Click **Load unpacked** and select the extension's subfolder (for example, `browser-extensions/x-photo-zoom`).

### Firefox
1. Open `about:debugging#/runtime/this-firefox`.
2. Click **Load Temporary Add-on...** and select the `manifest.json` inside the extension's subfolder.
