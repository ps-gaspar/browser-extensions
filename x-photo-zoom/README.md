# x-photo-zoom

Ultra-lightweight, zero-overhead image zoomer, panner, and automatic `name=orig` full-resolution loader for X (`x.com` / `twitter.com`).

## Design Principles

- **0 MB background idle footprint**: No background service worker, no `setInterval` polling, no `MutationObserver`, no external dependencies.
- **Minimal permissions**: Only `declarativeNetRequest` + `host_permissions` scoped strictly to `*://pbs.twimg.com/*`.
- **Bandwidth-friendly**: `declarativeNetRequest` rewrites `pbs.twimg.com/media/*` URLs to `name=orig` **only** on `main_frame` navigations (opening an image in a new tab), leaving normal feed scrolling untouched.

## Controls & Shortcuts

| Action | Behavior |
| --- | --- |
| **Scroll Wheel / Trackpad Pinch** (in photo lightbox) | Smooth cursor-centered zoom (`1x` – `20x`) + seamless `name=orig` upgrade. |
| **Left-Click & Drag** (when zoomed) | GPU-accelerated panning without accidentally closing the lightbox on release. |
| **Double-Click** (in photo lightbox) | Smart zoom: scales ultra-tall narrow screenshots to readable width (`1:1` or `85%` stage width), or `2.5x` cursor-centered on standard photos. Double-click again to reset. |
| **Bottom-Bar Controls** (right side of X's action bar) | Sleek `32px` pill aligned with X's Reply/Retweet/Like/Share bar — Zoom Out (`−`), Percentage / `ORIG` Reset, Zoom In (`+`), Rotate 90° (`↻`), and Open `ORIG` in new tab (`↗`). |
| **`+` / `-` / `R`** | Zoom in, zoom out, or rotate 90° clockwise. |
| **Alt + Left-Click** (timeline or lightbox) | Opens the `name=orig` full-resolution photo directly in a new tab. |
| **Middle-Click** (in photo lightbox) | Opens the `name=orig` full-resolution photo directly in a new tab. |
| **`0` / `Escape` / Click `%` pill** | Snaps back to `1x` / `0°` and restores original page styles. |
| **`ArrowLeft` / `ArrowRight` / Carousel buttons** | Automatically resets zoom/pan when switching slides or closing the modal. |

## Install Locally

1. Open `chrome://extensions` (or `edge://extensions` / `brave://extensions`).
2. Enable **Developer mode**.
3. Click **Load unpacked** and select this `x-photo-zoom` folder.
