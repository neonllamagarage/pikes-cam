# LlamaCam — Agent Rules & Handoff Protocol

## 1. Core Architectural Guardrails
- **R-037 / R-049 / R-050 (Cross-Project Firewall):** Pike's 13 (`pikes1313`) and Neon Llama Garage (NLG) are strictly firewalled entities. Pike's 13 Rapid Intake (`Tab 2`) communicates ONLY via JSON `POST` to the legacy Pike's 13 GAS endpoint (`stageIntake`) and NEVER touches NLG databases, Drive folders, or R2 buckets.
- **Zero-Dollar Free-Tier Storage Split:**
  - **Product Photos (`IMG_*`, `PRE_DECAL_*`)** upload directly from the Pixel to **Paid Google Drive** (`driveFolderId`) via Google Drive Resumable Uploads (`uploadType=resumable`) with filenames `[<slotKey>]_<dropId>.jpg`, and store `https://lh3.googleusercontent.com/d/<FILE_ID>=w2000` in `R2_Media_Cache` / `Hero_Image` for reliable thumbnails. R2 remains optional/secondary with **STRICTLY NO R2 AUTO-EXPIRE LIFECYCLE RULES.**
  - **Raw B-Roll Videos (`RAW_VID_*`)** upload directly from the Pixel to **Paid Google Drive** via Google Drive Resumable Uploads (`uploadType=resumable`) into the batch's `Drive_Folder_ID`. Never proxy video bytes through Cloudflare Workers or store raw B-roll in R2.
- **Race-Condition Immunity:** Never read-modify-write `R2_Media_Cache` blindly. After any R2 photo upload, list the live objects under `drops/{dropId}/` and rebuild the media list from truth.
- **Smart Loose-Car Gating:** Compute `looseReg = Math.max(0, fleetAssembled - fleetPackaged)` and `looseChase = Math.max(0, chaseAssembled - chasePackaged)` from `Unit_Progress_JSON`. Never prompt for loose photos or loose videos when no loose finished cars exist on the bench.
- **Hand-to-Wife UX Standard:** Never display raw bracket tags (`[RAW_VID_CAR_CU]`) in primary UI copy. Keep prompts plain-English, preserve the Keep/Retake preview gate, keep the 4-digit Studio PIN gate, and maintain Network-First caching in `sw.js` with a visible version stamp.
- **Canonical Slot Matrix (`buildSlotsForDrop`):**
  - *Pre-Decal:* `PRE_DECAL_TOP`, `PRE_DECAL_SIDE`.
  - *Package Only:* Photos `IMG_CARD_F`, `IMG_CARD_R`, `IMG_CTX_1`, `IMG_CTX_2`, `IMG_PKG_F`, `IMG_PKG_ANG2`, `IMG_PKG_ANG3`; Videos `RAW_VID_CARD_FULL`, `RAW_VID_CARD_CU`.
  - *Full Custom:* Photos `IMG_LOOSE`, `IMG_DCL_CU`, `IMG_TOP`, `IMG_PKG_F`, `IMG_PKG_R`, `IMG_PKG_WHT`, `IMG_GROUP` (when `plannedTotal > 1`), plus Chase `IMG_CHASE_L`, `IMG_CHASE_P`, `IMG_SET_P` (when `plannedChase > 0`). Videos `RAW_VID_CAR_CU`, `RAW_VID_CAR_FULL`, `RAW_VID_CARD_CU`, `RAW_VID_CARD_FULL`, plus Chase `RAW_VID_CHASE_CAR_CU`, `RAW_VID_CHASE_CARD_FULL` (when `plannedChase > 0`; no non-Chase fallback video slots).
- **Slot-Aware SVG Viewfinder Guide (`#nlgViewfinderGuide`):** Every photo slot renders a non-destructive SVG alignment overlay over `#nlgVideo` (never baked into `workCanvas` JPEGs), toggleable via `#btnToggleGuide` (default ON, persisted in `localStorage`).

## 2. Gemini Handoff Protocol (MANDATORY)
Whenever the user pastes a `=== GEMINI HANDOFF ===` block:
1. **Do NOT brainstorm or redesign.** Execute the specified file creations/edits literally.
2. Bump the `APP_VERSION` constant in `public/index.html` and `CACHE_NAME` in `public/sw.js` on every frontend change.
3. Update this `AGENTS.md` if the handoff includes new rules.
4. Commit and push to `main` (which deploys Cloudflare Pages/Workers and triggers the GitHub Action to overwrite `LLAMACAM_SNAPSHOT.txt` in Google Drive).
