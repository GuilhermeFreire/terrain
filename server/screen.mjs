// A minimal VT100 screen for a wrapped CLI session (Claude Code, Antigravity, …):
// enough terminal emulation (cursor moves, erases, scrolling) to read what a dialog currently
// shows, e.g. the numbered options of a permission prompt, which hooks don't list.
const CSI = /\x1b\[([?>=]?)([0-9;]*)([ -/]*)([@-~])/y;
const OSC = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/y;

export class Screen {
  constructor(rows = 40, cols = 120, engineId = 'claude') {
    this.engineId = engineId;
    this.resize(rows, cols);
  }

  resize(rows, cols) {
    this.rows = Math.max(5, rows); this.cols = Math.max(20, cols);
    this.grid = Array.from({ length: this.rows }, () => Array(this.cols).fill(' '));
    this.r = 0; this.c = 0; this.saved = [0, 0]; this.pending = '';
    this.scrollTop = 0; this.scrollBot = this.rows - 1;
  }

  blank() { return Array(this.cols).fill(' '); }

  scrollUp(n = 1, top = this.scrollTop, bot = this.scrollBot) {
    const count = Math.min(Math.max(1, n), bot - top + 1);
    for (let k = 0; k < count; k++) {
      this.grid.splice(top, 1);
      this.grid.splice(bot, 0, this.blank());
    }
  }

  scrollDown(n = 1, top = this.scrollTop, bot = this.scrollBot) {
    const count = Math.min(Math.max(1, n), bot - top + 1);
    for (let k = 0; k < count; k++) {
      this.grid.splice(bot, 1);
      this.grid.splice(top, 0, this.blank());
    }
  }

  newline() {
    if (this.r === this.scrollBot) this.scrollUp(1);
    else if (this.r < this.rows - 1) this.r++;
  }

  reverseIndex() {
    if (this.r === this.scrollTop) this.scrollDown(1);
    else if (this.r > 0) this.r--;
  }

  write(text) {
    const s = this.pending + text;
    this.pending = '';
    let i = 0;
    while (i < s.length) {
      const ch = s[i];
      if (ch === '\x1b') {
        CSI.lastIndex = i;
        let m = CSI.exec(s);
        if (m) { this.csi(m[1], m[2], m[4]); i = CSI.lastIndex; continue; }
        OSC.lastIndex = i;
        m = OSC.exec(s);
        if (m) { i = OSC.lastIndex; continue; }
        // an escape sequence split across chunks: keep it for the next write
        if (s.length - i < 64 && !/[@-~\x07]/.test(s.slice(i + 2))) { this.pending = s.slice(i); return; }
        if (s[i + 1] === '7') this.saved = [this.r, this.c];
        else if (s[i + 1] === '8') [this.r, this.c] = this.saved;
        else if (s[i + 1] === 'M') this.reverseIndex();
        else if (s[i + 1] === 'D') this.newline();
        else if (s[i + 1] === 'E') { this.c = 0; this.newline(); }
        i += 2;
        continue;
      }
      if (ch === '\r') this.c = 0;
      else if (ch === '\n') this.newline();
      else if (ch === '\b') this.c = Math.max(0, this.c - 1);
      else if (ch === '\t') this.c = Math.min(this.cols - 1, ((this.c >> 3) + 1) << 3);
      else if (ch >= ' ') {
        if (this.c >= this.cols) { this.c = 0; this.newline(); }
        this.grid[this.r][this.c++] = ch;
      }
      i++;
    }
  }

  csi(priv, params, fin) {
    const nums = params ? params.split(';').map(x => parseInt(x, 10) || 0) : [];
    const n = nums[0] || 1;
    switch (fin) {
      case 'A': this.r = Math.max(0, this.r - n); break;
      case 'B': this.r = Math.min(this.rows - 1, this.r + n); break;
      case 'C': this.c = Math.min(this.cols - 1, this.c + n); break;
      case 'D': this.c = Math.max(0, this.c - n); break;
      case 'E': this.r = Math.min(this.rows - 1, this.r + n); this.c = 0; break;
      case 'F': this.r = Math.max(0, this.r - n); this.c = 0; break;
      case 'G': this.c = Math.min(this.cols - 1, n - 1); break;
      case 'd': this.r = Math.min(this.rows - 1, n - 1); break;
      case 'H': case 'f':
        this.r = Math.max(0, Math.min(this.rows - 1, (nums[0] || 1) - 1));
        this.c = Math.max(0, Math.min(this.cols - 1, (nums[1] || 1) - 1));
        break;
      case 'r': {
        if (priv) break;
        const t = Math.max(0, Math.min(this.rows - 1, (nums[0] || 1) - 1));
        const b = Math.max(0, Math.min(this.rows - 1, (nums[1] || this.rows) - 1));
        if (t < b) { this.scrollTop = t; this.scrollBot = b; }
        else { this.scrollTop = 0; this.scrollBot = this.rows - 1; }
        this.r = 0; this.c = 0;
        break;
      }
      case 'S': if (!priv) this.scrollUp(n); break;
      case 'T': if (!priv) this.scrollDown(n); break;
      case 'L':
        if (this.r >= this.scrollTop && this.r <= this.scrollBot) this.scrollDown(n, this.r, this.scrollBot);
        break;
      case 'M':
        if (this.r >= this.scrollTop && this.r <= this.scrollBot) this.scrollUp(n, this.r, this.scrollBot);
        break;
      case 'P': {
        const row = this.grid[this.r];
        const del = Math.min(n, this.cols - this.c);
        row.splice(this.c, del);
        while (row.length < this.cols) row.push(' ');
        break;
      }
      case '@': {
        const row = this.grid[this.r];
        const ins = Math.min(n, this.cols - this.c);
        row.splice(this.c, 0, ...Array(ins).fill(' '));
        row.length = this.cols;
        break;
      }
      case 'X': {
        const endC = Math.min(this.cols, this.c + n);
        this.grid[this.r].fill(' ', this.c, endC);
        break;
      }
      case 'Z':
        for (let k = 0; k < n; k++) this.c = this.c > 0 ? Math.max(0, ((this.c - 1) >> 3) << 3) : 0;
        break;
      case 'J': {
        const mode = nums[0] || 0;
        if (mode >= 2) this.grid = Array.from({ length: this.rows }, () => this.blank());
        else if (mode === 0) {
          this.grid[this.r].fill(' ', this.c);
          for (let rr = this.r + 1; rr < this.rows; rr++) this.grid[rr] = this.blank();
        } else {
          for (let rr = 0; rr < this.r; rr++) this.grid[rr] = this.blank();
          this.grid[this.r].fill(' ', 0, this.c + 1);
        }
        break;
      }
      case 'K': {
        const mode = nums[0] || 0;
        if (mode === 0) this.grid[this.r].fill(' ', this.c);
        else if (mode === 1) this.grid[this.r].fill(' ', 0, this.c + 1);
        else this.grid[this.r] = this.blank();
        break;
      }
      case 'h': case 'l':
        if (priv === '?' && nums.includes(1049)) {
          this.grid = Array.from({ length: this.rows }, () => this.blank());
          this.r = 0; this.c = 0; this.scrollTop = 0; this.scrollBot = this.rows - 1;
        }
        break;
    }
  }

  lines() { return this.grid.map(row => row.join('').replace(/\s+$/, '')); }

  // permission mode from the terminal footer
  mode() {
    const L = this.lines();
    for (let i = L.length - 1; i >= Math.max(0, L.length - 8); i--) {
      const m = L[i].match(/(accept edits|accept-edits|plan mode|auto mode|bypass permissions|manual mode) on/i);
      if (m) {
        return {
          'accept edits': 'acceptEdits',
          'accept-edits': 'acceptEdits',
          'plan mode': 'plan',
          'auto mode': 'auto',
          'bypass permissions': 'bypassPermissions',
          'manual mode': 'default',
        }[m[1].toLowerCase()];
      }
    }
    return null;
  }

  // Spinner while a turn runs (supports Claude Code's whimsical verbs and Antigravity's Braille spinner)
  spinner() {
    const L = this.lines();
    for (let i = L.length - 1; i >= Math.max(0, L.length - 18); i--) {
      // Claude Code: "✶ Polishing… (26s · ↓ 2.1k tokens)"
      const m = L[i].match(/^\s*[^\s\w⎿]\s+([A-Z][A-Za-z'’-]+(?:\s[A-Za-z'’-]+)?)…\s*\(([^)]*)\)/);
      if (m) {
        const t = m[2].match(/(?:(\d+)h\s*)?(?:(\d+)m\s*)?(\d+)s/);
        const sec = t ? (+(t[1] || 0)) * 3600 + (+(t[2] || 0)) * 60 + (+t[3]) : 0;
        return { verb: m[1], seconds: sec, thinking: /thinking/i.test(m[2]), tool: false };
      }
      // Antigravity / Braille TUI spinner: "⢿  Generating...", "⣾  Running command... 25s", "⠋  Thinking..."
      const m2 = L[i].match(/^\s*[\u2800-\u28ff]\s+([A-Z][A-Za-z0-9'’\s-]{1,36}?)(?:\.{3}|…)\s*(.*)$/);
      if (m2) {
        const verb = m2[1].trim();
        const rest = m2[2] || '';
        const t = rest.match(/(?:(\d+)h\s*)?(?:(\d+)m\s*)?(\d+)s/);
        const sec = t ? (+(t[1] || 0)) * 3600 + (+(t[2] || 0)) * 60 + (+t[3]) : 0;
        const tool = /\b(running|command|reading|editing|writing|searching|fetching|executing|tool)/i.test(verb);
        const thinking = !tool && /\b(think|generat|plan|reason|analyz|process|work)/i.test(verb + ' ' + rest);
        return { verb, seconds: sec, thinking, tool };
      }
    }
    return null;
  }

  // The dialog at the bottom of the screen, if one is open: numbered options, cursor-selected menu,
  // horizontal action bar (e.g. Antigravity /mcp "[Restart] Disable Authenticate"), or esc-to-exit panel.
  dialog() {
    const L = this.lines();
    let last = L.length - 1;
    while (last > 0 && !L[last]) last--;
    // Skip trailing Terrain status line and any bottom subagent tray (──── / ● Agent(...) / ────)
    // so a parent confirmation dialog sitting above running subagents still has its footer visible.
    let effLast = last;
    while (effLast > 0 && (!L[effLast].trim() || /^◆\s*terrain\b/i.test(L[effLast].trim()))) effLast--;
    if (effLast > 2 && /^[─╌━═]{8,}$/.test(L[effLast].trim())) {
      let r = effLast - 1;
      let sawAgent = false;
      while (r > 0 && r >= effLast - 10) {
        const t = L[r].trim();
        if (!t) { r--; continue; }
        if (/^[─╌━═]{8,}$/.test(t)) {
          if (sawAgent) effLast = r - 1;
          break;
        }
        if (/^[●○◆▸]\s*Agent\(/i.test(t)) { sawAgent = true; r--; continue; }
        break;
      }
      while (effLast > 0 && !L[effLast].trim()) effLast--;
    }
    const scanBottom = effLast > 0 ? effLast : last;
    // Collect footer region (last ~5 non-empty lines)
    const tailRows = [];
    for (let i = scanBottom; i >= Math.max(0, scanBottom - 6) && tailRows.length < 5; i--) {
      const t = L[i].trim();
      if (t) tailRows.unshift({ row: i, text: t });
    }
    // Only consider lines at/below the last horizontal rule as footer hints so words like "confirming"
    // inside a multi-line user prompt box can never trigger dialog detection.
    let lastRuleRow = -1;
    for (let i = scanBottom; i >= Math.max(0, scanBottom - 12); i--) {
      if (/^[─╌━═]{8,}$/.test(L[i].trim())) { lastRuleRow = i; break; }
    }
    const footerRows = lastRuleRow >= 0 && lastRuleRow < scanBottom
      ? tailRows.filter(x => x.row > lastRuleRow)
      : tailRows;
    const footer = footerRows.map(x => x.text).join(' ');
    // Never treat slash-command autocomplete dropdowns as modal dialogs
    if (/tab Complete/i.test(footer)) return null;
    const DIALOG_FOOTER_RE = /(?:Esc(?:ape)?\s*(?:to\s+cancel|:\s*cancel|\s+Exit|\s+Cancel)|Enter\s+to\s+(?:select|confirm|approve)|enter\s+(?:Actions|Select|Confirm)|↑\/↓\s*(?:to\s+navigate|Navigate)|←\/→\s*Action|\(y\/n\)|y\s+to\s+allow)/i;
    if (!DIALOG_FOOTER_RE.test(footer)) return null;

    // Identify the footer start row so we don't parse footer text as options or body
    let footRow = scanBottom;
    for (const r of footerRows) {
      if (/Keyboard:|Esc(?:ape)?\s*(?:to\s+cancel|:\s*cancel|\s+Exit|\s+Cancel)|Enter\s+to|enter\s+(?:Actions|Select|Confirm)|↑\/↓|←\/→|\? for shortcuts|◆\s*terrain/i.test(r.text)) {
        footRow = Math.min(footRow, r.row);
      }
    }
    const scanEnd = Math.max(0, footRow - 1);

    // 1. Horizontal bracketed action bar (e.g. "[Restart]   Disable    Authenticate")
    if (/←\/→/i.test(footer)) {
      for (let i = scanEnd; i >= Math.max(0, scanEnd - 12); i--) {
        const line = L[i].trim();
        if (!line || !/\[[A-Za-z][A-Za-z0-9 _/-]{1,28}\]/.test(line)) continue;
        const parts = line.split(/\s{2,}/).map(s => s.trim()).filter(Boolean);
        if (parts.length >= 2 && parts.some(p => /^\[.+\]$/.test(p))) {
          const run = parts.map((p, k) => {
            const sel = /^\[(.+)\]$/.test(p);
            return { n: k + 1, label: sel ? p.slice(1, -1).trim() : p, selected: sel, row: i };
          });
          const body = this._dialogBody(L, i - 1);
          const title = body.find(t => /\?$/.test(t)) || body.find(Boolean) || 'Actions';
          return { title, text: body.join('\n').replace(/\n{3,}/g, '\n\n'), numbered: false, horizontal: true, options: run.map(({ n, label, selected }) => ({ n, label, selected })), footer: footer.trim() };
        }
      }
    }

    // 2. Numbered options (1. ... 2. ...)
    const opts = [];
    for (let i = scanEnd; i >= Math.max(0, scanEnd - 40); i--) {
      const m = L[i].match(/^\s*([❯›▸>])?\s*(\d{1,2})\.\s+(\S.*)$/);
      if (m) opts.unshift({ n: +m[2], label: m[3].trim(), selected: !!m[1], row: i });
    }
    const start = opts.map(o => o.n).lastIndexOf(1);
    let run = start < 0 ? [] : opts.slice(start).filter((o, k) => o.n === k + 1);
    let numbered = true;

    // 3. Unnumbered cursor-selected menu (❯/›/▸ or Antigravity's ASCII >)
    if (!run.length) {
      let sel = -1, glyph = '❯';
      for (let i = scanEnd; i >= Math.max(0, scanEnd - 24); i--) {
        const gm = L[i].match(/^\s*([❯›▸>])\s+\S/);
        if (gm) {
          // Ignore the main CLI prompt input box (1-line or multi-line wrapped prompt between ──── rules)
          if (gm[1] === '>') {
            const above = i > 0 ? L[i - 1].trim() : '';
            if (/^[─╌━═]{8,}$/.test(above)) {
              let hasBottomRule = false;
              for (let j = i + 1; j < Math.min(L.length, i + 16); j++) {
                if (/^[─╌━═]{8,}$/.test(L[j].trim())) { hasBottomRule = true; break; }
              }
              if (hasBottomRule) continue;
            }
          }
          sel = i; glyph = gm[1]; break;
        }
      }
      if (sel >= 0) {
        const ind = L[sel].indexOf(glyph);
        const stripCursor = l => {
          const raw = l.slice(ind);
          return raw.startsWith(glyph) ? raw.slice(1).trim() : raw.trim();
        };
        const isRule = l => /^[─╌━═]{8,}$/.test(l.trim());
        const isMeta = l => /^\s*(Keyboard:|Plugins\s*\(|MCP Servers\s*$|\? for shortcuts|◆\s*terrain)/i.test(l);
        const isSubNote = l => /^\s*\[[^\]]+\]\s*$/.test(l);
        const isOpt = l => {
          const t = l.trim();
          if (!t || isRule(l) || isMeta(l) || isSubNote(l)) return false;
          if (l.length <= ind + 1 || l.slice(0, ind).trim()) return false;
          return (l[ind] === glyph || l[ind] === ' ') && /\s/.test(l[ind + 1] || '');
        };
        // Walk upward and downward from sel, allowing single indented status lines (like "[Auth Needed]") under an item
        const rows = [];
        let a = sel;
        while (a > 0) {
          if (isOpt(L[a - 1])) { a--; continue; }
          if (a >= 2 && isSubNote(L[a - 1]) && isOpt(L[a - 2])) { a -= 2; continue; }
          break;
        }
        let b = sel;
        while (b < scanEnd) {
          if (isOpt(L[b + 1])) { b++; continue; }
          if (b + 1 <= scanEnd && isSubNote(L[b + 1])) { b++; continue; }
          break;
        }
        for (let r = a; r <= b; r++) {
          if (isSubNote(L[r])) {
            if (rows.length) rows[rows.length - 1].label += ' ' + L[r].trim();
            continue;
          }
          if (!isOpt(L[r])) continue;
          rows.push({ n: rows.length + 1, label: stripCursor(L[r]), selected: r === sel, row: r });
        }
        run = rows;
        numbered = false;
      }
    }

    // 4. Info / empty modal dialog (e.g. Antigravity "/mcp" with "No MCP servers configured.")
    if (!run.length) {
      if (!/esc Exit|esc Cancel|Esc to cancel/i.test(footer)) return null;
      const body = this._dialogBody(L, scanEnd);
      if (!body.length) return null;
      const title = body[0];
      return { title, text: body.join('\n').replace(/\n{3,}/g, '\n\n'), numbered: false, horizontal: false, options: [], footer: footer.trim() };
    }

    const body = this._dialogBody(L, run[0].row - 1);
    let title = '';
    for (let i = body.length - 1; i >= 0; i--) { const t = body[i]; if (t) { title = t; if (/\?$/.test(t)) break; } }
    if (!numbered) title = body.find(t => /\?$/.test(t)) || (body.find(t => /\?(\s|$)/.test(t)) || '').replace(/\?\s.*$/, '?') || body.find(Boolean) || '';
    return { title, text: body.join('\n').replace(/\n{3,}/g, '\n\n'), numbered, horizontal: false, options: run.map(({ n, label, selected }) => ({ n, label, selected })), footer: footer.trim() };
  }

  _dialogBody(L, fromRow) {
    const body = [];
    for (let i = fromRow; i >= Math.max(0, fromRow - 16); i--) {
      const t = L[i].trim();
      if (/^[─╌━═]{8,}$/.test(t)) break;
      if (/^(?:◆\s*terrain|\?\s*for shortcuts)/i.test(t)) continue;
      body.unshift(t);
    }
    while (body.length && !body[0]) body.shift();
    while (body.length && !body[body.length - 1]) body.pop();
    return body;
  }

  // Extract visible confirmation context from the bottom of the screen when an engine reports
  // tool_confirmation_pending (used when the dialog uses custom chrome without standard footer text).
  confirmBox() {
    const L = this.lines();
    let end = L.length - 1;
    // Skip trailing blank lines, status line ("◆ terrain"), prompt box rules and empty ">" line
    while (end > 0) {
      const t = L[end].trim();
      if (!t || /^◆\s*terrain\b/i.test(t) || /^[─╌━═╰└╯┘]{4,}$/.test(t) || /^>\s*$/.test(t)) { end--; continue; }
      break;
    }
    if (end <= 0) return null;
    const raw = [];
    for (let i = end; i >= Math.max(0, end - 26); i--) {
      const t = L[i].trim().replace(/^[│┃]\s?/, '').replace(/\s?[│┃]$/, '').trim();
      if (/^[─╌━═╭┌╮┐]{8,}$/.test(t)) {
        if (raw.length >= 2) break;
        continue;
      }
      raw.unshift(t);
    }
    while (raw.length && !raw[0]) raw.shift();
    while (raw.length && !raw[raw.length - 1]) raw.pop();
    if (!raw.length) return null;

    // Look for explicit numbered or cursor options inside the box
    const opts = [];
    let optStart = raw.length;
    for (let i = 0; i < raw.length; i++) {
      const nm = raw[i].match(/^([❯›▸>])?\s*(\d{1,2})\.\s+(\S.*)$/);
      if (nm) { opts.push({ key: String(+nm[2]), n: +nm[2], label: nm[3].trim(), selected: !!nm[1] }); optStart = Math.min(optStart, i); continue; }
      const ym = raw[i].match(/^([❯›▸>])?\s*\[?([ynYN])\]?\s*[:.)-]?\s+(Allow.*|Approve.*|Yes.*|Deny.*|Reject.*|No.*)$/i);
      if (ym) { opts.push({ key: ym[2].toLowerCase(), label: ym[3].trim(), selected: !!ym[1] }); optStart = Math.min(optStart, i); }
    }
    const bodyLines = raw.slice(0, optStart).filter(Boolean);
    const title = bodyLines.find(l => /\?$/.test(l) || /^(Run|Allow|Approve|Edit|Write|Read|Execute|Confirm|Permission|Sandbox)/i.test(l)) || bodyLines[0] || '';
    const cmdLine = bodyLines.find(l => /^\$\s+\S/.test(l)) || '';
    let reqCmd = '';
    if (!cmdLine) {
      const reqIdx = bodyLines.findIndex(l => /^Requesting permission for:/i.test(l));
      if (reqIdx >= 0 && reqIdx + 1 < bodyLines.length) reqCmd = bodyLines[reqIdx + 1].trim();
    }
    return {
      title,
      command: cmdLine ? cmdLine.replace(/^\$\s+/, '') : reqCmd,
      text: bodyLines.join('\n').slice(0, 1200),
      options: opts,
    };
  }

  // Locate the active "> ..." prompt input box near the bottom of the screen.
  // Normally framed by top & bottom horizontal rules (────), EXCEPT when an inline subagent
  // approval banner ("┃ ctrl+k approve · alt+j manage") sits immediately above it, in which
  // case there is a blank line above "> " and only the bottom rule sits below it.
  _findPromptBox(L) {
    let end = L.length - 1;
    while (end > 0 && !L[end].trim()) end--;
    if (end < 1) return null;
    const isRule = r => r >= 0 && r < L.length && /^\s*[─╌━═]{24,}/.test(L[r]);
    for (let r = end; r >= Math.max(0, end - 28); r--) {
      if (!/^\s*>\s*/.test(L[r])) continue;
      const hasTop = isRule(r - 1);
      let botRule = -1;
      for (let b = r + 1; b <= Math.min(end, r + 8); b++) {
        if (isRule(b)) { botRule = b; break; }
      }
      if (hasTop || botRule >= 0) {
        return { promptRow: r, promptTopRule: hasTop ? r - 1 : -1, promptBotRule: botRule, end, isRule };
      }
    }
    return null;
  }

  // True when an interactive "> ..." prompt input box is currently visible near the bottom of the screen.
  // Used to prevent bare 'y'/'n' approval fallback keys from accidentally typing into the user's prompt.
  hasPromptBox() {
    return !!this._findPromptBox(this.lines());
  }

  // Detect Antigravity CLI's inline subagent approval banner ("┃ self needs approval for Bash" /
  // "┃ ctrl+k approve · alt+j manage") and/or blocked subagent footer rows ("● Agent(...) Blocked · Bash").
  // Anchored strictly to the prompt box geometry so assistant prose/tables quoting those strings never false-trigger.
  subagentApproval() {
    const L = this.lines();
    const pb = this._findPromptBox(L);
    if (!pb) return null;
    const { promptRow, promptTopRule, promptBotRule, end, isRule } = pb;

    // 1) Inline approval banner sits immediately above the prompt box (above top rule if present,
    //    or above "> " with up to 2 blank separator lines when the top rule is omitted)
    const searchFrom = promptTopRule >= 0 ? promptTopRule - 1 : promptRow - 1;
    let hintRow = -1;
    for (let r = searchFrom; r >= Math.max(0, searchFrom - 3); r--) {
      if (!L[r].trim()) continue;
      if (/^\s*[┃│]\s*ctrl\+k\s+approve(?:\s*[·•]\s*alt\+j\s+manage)?\s*$/i.test(L[r])) {
        hintRow = r;
      }
      break;
    }

    // 2) Blocked subagent tray rows ONLY exist strictly below the prompt box's bottom rule
    const blockedAgents = [];
    const seenBlocked = new Set();
    if (promptBotRule >= 0) {
      for (let r = promptBotRule + 1; r <= end; r++) {
        const line = L[r].trim();
        if (!line || isRule(r) || /^◆\s*terrain\b/i.test(line)) continue;
        const bm = line.match(/\bBlocked\s*[·•]\s*([A-Za-z0-9_.-]+)(?:\s|[·•]|$)/i);
        if (!bm) continue;
        const tool = bm[1].trim();
        let type = '', role = '';
        const am = line.match(/Agent\(\s*([^:)]+?)\s*:\s*([^)]+?)\s*\)/i);
        if (am) {
          type = am[1].trim();
          role = am[2].trim();
        } else {
          const before = line.slice(0, bm.index).replace(/^[●○◆▸┃│─\s]+/, '').split(/\s*[·•]\s*/)[0].trim();
          role = before.replace(/\.{2,}\)$/, '…').trim();
        }
        const key = `${type}|${role}|${tool}`.toLowerCase();
        if (seenBlocked.has(key)) continue;
        seenBlocked.add(key);
        blockedAgents.push({ type, role, tool, raw: line });
      }
    }

    if (hintRow < 0 && !blockedAgents.length) return null;

    let headRow = -1, agentLabel = '', tool = '';
    if (hintRow >= 0) {
      for (let r = hintRow - 1; r >= Math.max(0, hintRow - 18); r--) {
        const hm = L[r].match(/^\s*(?:[┃│]\s*|\d{2,3}\s*)([A-Za-z0-9_.\-: ]+?)\s+needs\s+approval\s+for\s+([A-Za-z0-9_.-]+)\s*$/i);
        if (hm) {
          headRow = r;
          agentLabel = hm[1].replace(/^[┃│─\s]+/, '').replace(/^\d{2,3}(?=[a-zA-Z])/, '').trim();
          tool = hm[2].trim();
          break;
        }
      }
    }

    const previewLines = [];
    if (hintRow >= 0) {
      const from = headRow >= 0 ? headRow + 1 : Math.max(0, hintRow - 10);
      for (let r = from; r < hintRow; r++) {
        let t = L[r].trim();
        if (!t) continue;
        // Strip box-drawing borders and trailing horizontal rule chrome
        t = t.replace(/^[┃│─━╌]+/, '').replace(/[─━╌]{4,}$/, '').trim();
        t = t.replace(/^\d{2,3}(?=[●a-zA-Z/])/, '').trim();
        if (!t || /^[─━╌═]{16,}/.test(t) || /^[─━╌═]{4,}$/.test(t) || /^\d{2,3}$/.test(t) || /^Mod$/i.test(t)) continue;
        previewLines.push(t);
      }
    }
    const preview = previewLines.join(' ').replace(/\s+/g, ' ').trim();
    const first = blockedAgents[0] || null;
    return {
      hasBanner: hintRow >= 0,
      agentLabel: agentLabel || (first && (first.role || first.type)) || 'subagent',
      tool: tool || (first && first.tool) || 'tool',
      preview: preview.slice(0, 800),
      blockedAgents,
      blockedCount: Math.max(hintRow >= 0 ? 1 : 0, blockedAgents.length),
      canApproveFast: hintRow >= 0,
      canManage: hintRow >= 0 || blockedAgents.length > 0,
    };
  }
}
