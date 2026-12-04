# Jobly

**Your AI job-application agent.** Pull real application forms from ATS boards
(Greenhouse, Ashby, Lever), let a vision-driven agent fill them with your
profile, review everything, and submit when you say so.

Desktop app for Windows & Linux. Local-first — your data never leaves your machine.

## What it does

- **Pull jobs** from free, keyless ATS board APIs — only inline application
  forms the agent can actually fill
- **Autonomous agent** fills forms in a visible Chrome window using your
  profile (name, email, phone, LinkedIn, GitHub)
- **Guardrails before anything happens**: a do-not-apply domain list (never
  apply to your current employer) and a daily submission cap
- **Autonomous submit is OFF by default** — the agent fills and stops for your
  review; flip it on when you trust it
- **Gmail hook** reads verification codes from your inbox when a form demands one
- **Chat** — an AI assistant powered by whatever model you configure
  (DeepSeek, GLM, or any OpenAI-compatible endpoint)

## Install

Grab the latest installer from
[Releases](https://github.com/ogungbadeshalom/jobly-v2/releases) — Windows
(NSIS) and Linux (AppImage). One install; every later fix arrives via
automatic updates.

## First run

1. Open **Jobs** in the sidebar
2. Fill your profile once (name, email, phone, LinkedIn, GitHub)
3. Add your **do-not-apply domains** — this is a hard gate, the agent will
   never touch those companies
4. Pull jobs, hit **Run**, and watch it fill in Chrome
5. Optionally connect Gmail for verification codes
6. When you're ready for full autopilot, flip **Autonomous submit** on

## Configuration

Everything is configured in the app — Admin panel (model, providers) and the
Jobs page (profile, guardrails). No `.env` files, no databases to create, no
migrations.

## Privacy

Jobs, profile, chat history and credentials live in a local SQLite database on
your machine. The only network calls are: ATS job-board APIs (public, keyless),
your configured AI provider, and GitHub (update checks).

## Tech

Preact + Hono + SQLite (Bun runtime), Midscene.js vision-driven browser
automation driving your installed Chrome, Electron shell with automatic
updates. Built on the MIT-licensed faster-chat core.

## License

MIT — inherited from faster-chat.
