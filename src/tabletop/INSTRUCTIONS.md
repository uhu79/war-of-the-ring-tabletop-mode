# Tabletop Mode Architecture Rules (Upstream-Compatible)

This branch (`tabletop-mode`) adds physical-tabletop + webcam-scanner support to `johnchampaign/war-of-the-ring`.

## Core Constraints
1. **Keep `main` untouched.** All changes belong on `tabletop-mode`.
2. **Isolate new code in `src/tabletop/`.** Put the local HTTP bridge (`127.0.0.1:8765`), manual RNG prompts, and blind AI hand-slot tracking inside `src/tabletop/`.
3. **Minimal hooks in `src/engine/`.** Only add small (1–3 line) hooks in existing engine files (`phases.ts`, `hunt.ts`, `combat.ts`) that delegate to `src/tabletop/` when tabletop mode is enabled. Do not refactor or reformat unrelated upstream code.
4. **Preserve hidden information.** Never expose the human player's private hand to the AI. In `ai_draw` mode, route scanned card IDs strictly into the AI's private hand without displaying card names/text to the user.
5. **External scanner stays separate.** Do not copy Python scripts, `cards_db.json`, or `id_map.json` into this repo; they live in the sibling `wotr-ai-player` project.
6. **Log every upstream hook in `src/tabletop/README.md`.** Whenever you add or modify a hook in an existing upstream file (outside `src/tabletop/`), update the hook table in `src/tabletop/README.md` with the file path, function name, and a one-line description of what it delegates to.

