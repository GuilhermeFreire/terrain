# Creator Micro 2 (CM2) Migration Plan for Terrain

Notes for migrating Terrain’s macropad integration from the borrowed **Work Louder x Figma Creator Micro (Gen 1)** to a **Work Louder Creator Micro 2 (CM2)** — **without installing or running Work Louder’s proprietary *Input* app**.

---

## 1. Current Baseline (Gen 1 Figma Pad — Borrowed)

- **Hardware:** Work Louder x Figma Creator Micro (Gen 1), USB `VID 0x574C` / `PID 0xE6E3`, QMK + VIA v12 (`UsagePage 0xFF60`, `Usage 0x61`), 12 keys (`2-4-4-2`) + 2 clickable dials (18 inputs), single diffuse underglow RGB channel.
- **Terrain files:**
  - Bridge & VIA CLI: `macropad/micropad.py`
  - Server supervisor & LED sync: `server/pad.mjs`
  - Active layout pointer & config: `macropad/config.json` -> `macropad/configs/v1-default.json`
  - Frontend visual pad & handlers: `app/index.html` (`runPadAction`, `padShortLabel`, `handlePadKeydown`, `#padPanel`)
  - Borrowed pad stock backup: `macropad/backups/stock_figma_backup.json`
- **Before returning the borrowed Gen 1 pad:**
  ```bash
  python3 ~/Documents/claude-ui/macropad/micropad.py restore-stock
  ```

---

## 2. Creator Micro 2 Hardware Facts

- **MCU:** ESP32-S3-WROOM-1 (N16R8) with **unlocked eFuses** (no Secure Boot, no flash encryption).
- **USB IDs:** `VID 0x303A` (Espressif), `PID 0x8298` (HID) / `PID 0x8297` (vendor HID) — verify exact interfaces via `ioreg` / IOKit once plugged in.
- **Controls:** **13 keys**, **1 clickable rotary dial**, **1 planar 2D thumb-slide joystick**, **1 touch layer sensor**.
- **Lighting:** **13 individually addressable per-key RGB LEDs + 8 underglow LEDs** (major upgrade over Gen 1’s single underglow zone — can light individual keys by agent/pane/session status).
- **Firmware:** Proprietary out of the box (no QMK / VIA). Official stock binaries are published at <https://github.com/worklouder/cm-v2-fw-releases>.

---

## 3. Two Zero-Input-App Integration Paths

Prefer **Path 1** if stock firmware + Raw HID cleanly supports all controls and held-key combos; otherwise use **Path 2** for complete control.

### Path 1 — Keep Stock Firmware, Talk Raw HID Directly (No Flashing)
- **Reference implementation:** [`schacon/micro-manager`](https://github.com/schacon/micro-manager) — macOS direct raw USB HID bridge for CM2 (drives per-key RGB + underglow and reads key events without Work Louder’s *Input* app).
- **How to evaluate when CM2 arrives:**
  1. Inspect `schacon/micro-manager`’s HID report format (binding keys, reading key/dial/joystick reports, setting per-key RGB and underglow).
  2. Verify whether stock firmware reports:
     - All 13 keys + simultaneous held keys (needed for `K3..K6 + D1_CCW/CW` pane-scroll combos in `v1-default.json`),
     - Dial rotation + click,
     - Planar joystick directions without needing the *Input* radial-menu daemon.
  3. If everything reports cleanly, add a CM2 driver directly in `macropad/micropad.py` (no reflashing needed).

### Path 2 — Reflash Custom Open-Source Firmware (Full Ownership)
- **Reference implementation:** [`mrbillpapas/libremicro`](https://github.com/mrbillpapas/libremicro) — open-source PlatformIO / ESP-IDF firmware + host tooling for CM2 (already has the board pinout, 13 per-key RGB + 8 underglow LEDs, bindings, modes, and `docs/RECOVERY.md`).
- **Safety first — ALWAYS dump stock flash before writing anything:**
  ```bash
  P=$(ls /dev/cu.usbmodem* | head -n 1)
  esptool --port "$P" chip_id
  esptool --port "$P" read_flash 0x0 0x1000000 ~/Documents/claude-ui/macropad/backups/cm2_stock_flash_16mb.bin
  ```
- **App-only flash** (preserves vendor NVS/LittleFS partitions per `libremicro` quickstart):
  ```bash
  esptool --port "$P" write-flash 0x10000 .pio/build/cm2/firmware.bin
  ```
- **Why Path 2 is attractive:** Total control over the HID protocol (e.g., emit raw control IDs + held bitmask directly over Raw HID so macOS never sees stray keystrokes, handle joystick as crisp 4-way/8-way + click or scroll, and accept per-key RGB frames from Terrain).

---

## 4. Terrain Code Touchpoints

1. **`macropad/micropad.py`**
   - Support detecting CM2 (`0x303A:0x8298` / `0x8297`, or custom VID/PID if reflashed) alongside Gen 1 (`0x574C:0xE6E3`).
   - Emit the same NDJSON event contract to stdout (`{"type":"status",...}`, `{"type":"control","control":"...","held":[...]}`).
   - Extend stdin LED messages beyond Gen 1’s single `{hue, sat, brightness, effect}` to support per-key RGB + underglow frames (e.g., `{"type":"leds","keys":[...],"underglow":[...]}`).
2. **`server/pad.mjs`**
   - Generalize `hwStatus.via` in `syncLed()` (around line 174) so CM2 LED updates fire without requiring VIA.
   - Optionally map live session/pane status onto individual CM2 key LEDs (e.g., panes 1–4 on `K3..K6`, approval alert pulsing on `K7`/`K11`, engine color on underglow).
3. **`macropad/configs/cm2-default.json` + `macropad/config.json`**
   - Create a CM2 layout migrating `v1-default.json` bindings:
     - Keep `K1..K12` and `D1_*` (plus `K3..K6 + D1_CCW/CW` pane-scroll combos).
     - Remap Gen 1’s missing second dial (`D2_CCW`/`D2_CW` = prev/next session, `D2_CLICK` = toggle Hive/List) onto the **planar joystick** (`J_LEFT`/`J_RIGHT` or `J_UP`/`J_DOWN` + `J_CLICK`) and/or the extra **13th key (`K13`)**.
4. **`app/index.html`**
   - Update `#padPanel` SVG/grid and `padShortLabel` to render CM2’s 13-key + 1-dial + joystick layout when active config device is CM2.
5. **Server reload note:** `app/index.html` and `macropad/configs/*.json` update live; changes to `server/pad.mjs` take effect on next `./bin/terrain` restart (run by user in their own terminal).

---

## 5. Day-1 Arrival Checklist (For Next `agy` Session)

1. Plug CM2 in over USB-C and inspect its HID interfaces (`ioreg`, `hidutil list`, and a quick IOKit dump) to confirm VID, PID, UsagePages, and report descriptors.
2. Fetch/review [`schacon/micro-manager`](https://github.com/schacon/micro-manager) and [`mrbillpapas/libremicro`](https://github.com/mrbillpapas/libremicro) to decide between Path 1 (stock + Raw HID) and Path 2 (custom ESP-IDF firmware).
3. If choosing Path 2, take a full `esptool read_flash` backup into `macropad/backups/` first.
4. Implement CM2 support in `macropad/micropad.py`, `server/pad.mjs`, `macropad/configs/cm2-default.json`, and `app/index.html`.
5. Verify global shortcuts, held-key combos, joystick bindings, and per-key + underglow RGB with Terrain.
6. Run `python3 macropad/micropad.py restore-stock` on the borrowed Gen 1 Figma pad before returning it.
