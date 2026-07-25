# Slack React plugin

Figma plugin that imports custom Slack emoji into a file as image layers.

## Load in Figma (development)

1. Install deps and build:

```bash
cd plugin
npm install
npm run build
```

2. In Figma Desktop: **Plugins → Development → Import plugin from manifest…**
3. Select `plugin/manifest.json`.

`icon.png` (128×128) is the Community / publish icon. Figma does not read it from `manifest.json` — upload it in the publish dialog (or set it when managing the development plugin).

## Quick Actions

Press **⌘/** (Mac) or **Ctrl+/** (Windows), then choose:

| Command | What it does |
| --- | --- |
| **Import emoji…** | Search emoji as you type (workspace custom + Unicode by default), then import as a plain image layer. |
| **Import as stamp…** | Same search, but places a FigJam-style stamp (white matte + slight random tilt). |
| **Plugin Options** | Connect / disconnect, default import size, and whether Unicode emoji are included |

With **Unicode Emojis → Include** (default), standard Slack shortcodes work even before connecting a workspace — both default and stamp imports place Twemoji as SVG vectors (stamps rasterize SVG only to build the silhouette matte). **Custom Only** is available after Slack is connected.

## Backend

The plugin talks to [`../api`](../api). For local development the API is expected at `http://localhost:3000` (see `constants.ts`).

## Network access

`manifest.json` allows:

- Your API host (`localhost:3000` in development via `devAllowedDomains`)
- Slack emoji CDNs (`emoji.slack-edge.com`, `a.slack-edge.com`)

Add your production Vercel domain to `networkAccess.allowedDomains` before publishing.
