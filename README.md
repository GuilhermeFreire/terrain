# Terrain

A local, optional browser console built to make AI coding agent TUIs look cooler.

The terminal stays the primary interface; Terrain sits alongside it as a NERV-inspired control room that mirrors live agent sessions, draws your repository as an animated isometric terrain, and lets you drive wrapped sessions from the browser.

Terrain is **engine-agnostic** behind a pluggable adapter layer (`server/engines/`). It currently supports **Claude Code** and **Antigravity (`agy`)** out of the box, lets you hot-swap engines inside a single logical session with local transcript handoff, and is structured so additional agent CLIs can be added by implementing a single engine adapter.

## Quick start

```sh
./bin/terrain                      # start the local console server (localhost, default port 7878)
./bin/cui                          # launch a linked session (defaults to claude)
./bin/cui --engine agy             # launch a linked Antigravity session
./bin/cui attach                   # list background sessions; `cui attach <pid>` attaches, Ctrl+] detaches
```

- **Linked sessions** (launched with `bin/cui` or `+ NEW` in the console) can be driven from both the terminal and the browser: send prompts, queue mid-turn messages, answer permission/approval prompts, cycle modes (`Shift+Tab`), interrupt (`Esc`), and hot-swap engines.
- **Plain CLI sessions** started outside `bin/cui` are discovered automatically in watch-only mode.
- **No external runtime dependencies:** the server uses only the Node.js standard library, and `bin/cui` wraps the agent CLI in a local pseudo-terminal over a `0600` Unix socket in `~/.claude-ui/run/`.

## What it renders

### Live Isometric Terrain (`地形`)
- **Repository map:** directories are laid out as isometric district plates (magnified where the agent is working); touched files rise as multi-floor towers color-coded by action (cyan reads, orange edits/writes, green runs, red failures), joined by trajectory arcs and drifting activity contours.
- **Matrix thinking rain (`思考`):** falling katakana and live session phrases (commands, file paths, patterns, thinking snippets) stream behind the terrain while the model thinks or runs tools.
- **Animated tool overlays (`◈ FX`):**
  - **Pattern search (`grep`, `rg`, `git grep`):** drops a floating isometric maze layer over the terrain and runs a live DFS backtracking solver toward the exit.
  - **Tree / file discovery (`glob`, `find`, `ls`):** drops a floating isometric layer where a center node recursively expands into a branching tree graph and loops cleanly.
  - **Git snapshots (`diff`, `status`, `commit`, `push`, `pull`, `fetch`):** captures a miniature isometric snapshot of the current terrain layout — comparing two snapshots side-by-side on `diff`/`status`, stamping a unique Japanese banner onto the snapshot on `commit`, and uploading/downloading the snapshot (banner attached) to/from a sky cloud relay on `push`/`pull`.
  - **External uplinks (`mcp`, cloud CLIs, web fetch):** fires directional cyan (read) or red (mutate) orbital beams to `SURFACE` with service tags.
  - **Subagents:** launches glowing diamond drones from `NOW` along parabolic dotted tethers to orbit target districts while active and return on completion.

### Engine-Agnostic Sessions & Hot-Swapping (`切替`)
- Every engine registers in `server/engines/` with its own discovery, transcript parser, hooks/status integration, permission handling, and Comms accent color (classic neon green for Claude Code, neon pink for Antigravity).
- Clicking the engine badge in the top bar swaps engines within the same logical session (at most one underlying session per engine) and passes local transcript pointers / a compact session digest into the target engine on your next prompt.

### Center Deck & Panes
Up to four panes tile in the center deck with FLIP transitions; minimized or overflow panes sit as chips in the bottom tray:
- **Terrain map** (always available).
- **For you:** the agent's latest reply in large Markdown when a turn finishes.
- **Files (`文書`):** clickable local file references (including `#Lstart-Lend` line ranges) open in their own pane with Markdown rendering or line-numbered source, auto-scrolled and highlighted.
- **Tables:** Markdown tables captioned with `**▣ Title**` open in sortable table panes with one-click Markdown copy.
- **Images, local HTML reports, and live progress bars (`進捗`)** for `tqdm`, `PROGRESS` lines, and running subagents.

### Sessions, Comms & Telemetry
- **Sessions (`会話`):** toggle between a compact list and an isometric **Hive (`⬡`)** where each live session is a color-coded hexagon cell.
- **Comms (`通信`):** live event feed with collapsible thinking blocks, expandable tool calls/diffs, queued mid-turn messages, and a `/` slash-command palette.
- **Timeline (`時系列`):** compressed-gap event strip across the bottom with checkpoint markers.
- **Telemetry:** context gauge, rate limits, pull request checks (via local `gh` CLI), plan/todo list, subagents, and background tasks.

## Optional integrations

- **Default CLI settings:** create `~/.claude-ui/config.json` with `{"settings": ["/path/to/settings.json"]}` to merge extra CLI settings on launch.
- **Optional Fleet board:** the Fleet panel stays hidden unless configured locally via `~/.claude-ui/fleet.json` (`baseUrl`, `credentialsPath`, `loginCommand`, `label`).

## Security model

- Binds strictly to loopback (`127.0.0.1`) and rejects non-local `Host` headers.
- Mutating requests require a matching local `Origin` header and a random `0600` session token stored in `~/.claude-ui/token`.
- Local HTML report panes are served from a separate local pages port (`CUI_PORT + 100`, default `7978`) so embedded content cannot access the console origin or token.

## Performance rules

Terrain is meant to stay open all day without spinning up laptop fans:
- Animate only `transform` and `opacity` on HTML elements so animations stay on the compositor.
- Drive on/off status blinks from a single shared beat timer rather than per-element CSS animations.
- Drive all SVG and canvas motion from one ~30 fps JavaScript ticker (`setTimeout` → `requestAnimationFrame`), never CSS/SMIL animations on SVG elements.
- Keep animated SVG layers separated (`will-change: transform`) from static glow filters.
