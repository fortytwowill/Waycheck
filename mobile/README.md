# Waycheck mobile shell

A Capacitor wrapper so the [mobile-agent-testers](https://github.com/pierridotite/mobile-agent-testers)
Android emulator and iOS Simulator jobs can open Waycheck on a phone.

Waycheck is a Next.js server-rendered app, so there is nothing to bundle: `capacitor.config.json`
points the WebView at a running Waycheck over HTTPS (`server.url`). The `www/` folder is a
placeholder the CLI needs to exist; the app never shows it.

Current `server.url` is a Tailscale funnel to the development Mac mini. Point it at the real
deployment before running the testers anywhere else.
