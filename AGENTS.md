# AGENTS.md — LlamaCam Architecture & Rules

## 1. Strict Domain Firewall
- **Neon Llama Garage (NLG)** and **Pike's 13** are strictly separated domains.
  - **NLG Media** (Tab 1) handles Neon Llama Garage Drops, storefront photos, finished Reels, and raw B-roll videos (`RAW_VID_*`). It must NEVER read from or write to Pike's 13 data or endpoints.
  - **Rapid Intake** (Tab 2) handles Pike's 13 intake exclusively. It must NEVER mix with NLG R2 buckets, NLG Drops sheets, or NLG media slots.
  - Keep Worker routes, storage keys, and client state cleanly namespaced.

## 2. Secrets & Security
- **NEVER commit secrets**, API keys, service account JSONs, OAuth tokens, or `.env` / `.dev.vars` files to Git.
- Store all production secrets in Cloudflare Worker Secrets (`wrangler secret put`) and GitHub Actions Secrets.
- Studio PIN gate (`9514` default via `STUDIO_PIN` env/config) protects the PWA UI.

## 3. Infrastructure & Storage Stack
- **Cloudflare Pages**: Hosts the standalone mobile-first PWA (`public/`).
- **Cloudflare Workers**: Hosts the API, Drops sheet proxy, R2 upload signer / live prefix lister, and Google Drive resumable upload session initiator (`worker/`).
- **Cloudflare R2**: Stores NLG storefront photos and finished Reels.
  - **Zero auto-expire rules**: R2 buckets must have no lifecycle auto-expiration rules.
  - **No `R2_Media_Cache` read-modify-write races**: Use live R2 prefix listing (`list` with `prefix`) rather than a shared mutable cache JSON file.
  - **Deterministic overwrite keys**: Single-slot NLG media uses deterministic object keys so re-shoots overwrite cleanly.
- **Paid Google Drive**: Stores raw B-roll videos (`RAW_VID_*`) via direct client-to-Drive resumable uploads (`uploadType=resumable` session initiated by the Worker).
- **Google Apps Script**: Decoupled. Do NOT use `HtmlService` or GAS-hosted UI.

## 4. Mobile-First Resilience Rules
- Persist active drop/slot in `localStorage` **before** launching `<input type="file" capture>` so Android RAM kills do not lose context.
- Downscale Rapid Intake JPEGs on-device to max `1600px` at `0.82` quality before queuing in IndexedDB.
- Only delete an item from the IndexedDB upload queue after receiving a valid parsed JSON response with `success === true`.
