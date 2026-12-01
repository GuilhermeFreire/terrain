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
  }

  blank() { return Array(this.cols).fill(' '); }

  newline() {
    if (this.r === this.rows - 1) { this.grid.shift(); this.grid.push(this.blank()); }
    else this.r++;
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
        i += 2;
        continue;
      }
      if (ch === '\r') this.c = 0;
      else if (ch === '\n') this.newline();
      else if (ch === '\b') this.c = Math.max(0, this.c - 1);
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
        this.r = Math.min(this.rows - 1, (nums[0] || 1) - 1);
        this.c = Math.min(this.cols - 1, (nums[1] || 1) - 1);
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
        if (priv === '?' && nums.includes(1049)) { this.grid = Array.from({ length: this.rows }, () => this.blank()); this.r = this.c = 0; }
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

  // The dialog at the bottom of the screen, if one is open: numbered options or cursor-selected menu
  dialog() {
    const L = this.lines();
    let last = L.length - 1;
    while (last > 0 && !L[last]) last--;
    const footer = L.slice(Math.max(0, last - 4), last + 1).join(' ');
    if (!/Esc to cancel|Enter to (select|confirm|approve)|Esc: cancel|↑\/↓ to navigate|\(y\/n\)|y to allow|confirm/i.test(footer)) return null;
    const opts = [];
    for (let i = last; i >= Math.max(0, last - 40); i--) {
      const m = L[i].match(/^\s*([❯›▸>])?\s*(\d{1,2})\.\s+(\S.*)$/);
      if (m) opts.unshift({ n: +m[2], label: m[3].trim(), selected: !!m[1], row: i });
    }
    // keep the last run of options numbered 1..k
    const start = opts.map(o => o.n).lastIndexOf(1);
    let run = start < 0 ? [] : opts.slice(start).filter((o, k) => o.n === k + 1);
    let numbered = true;
    if (!run.length) {
      // a menu without numbers (e.g. folder-trust dialog): one line carries ❯/›/▸, others align under it
      let sel = -1, glyph = '❯';
      for (let i = last; i >= Math.max(0, last - 20); i--) {
        const gm = L[i].match(/^\s*([❯›▸])\s+\S/);
        if (gm) { sel = i; glyph = gm[1]; break; }
      }
      if (sel < 0) return null;
      const ind = L[sel].indexOf(glyph);
      const isOpt = l => l.length > ind + 2 && !l.slice(0, ind).trim() && (l[ind] === glyph || l[ind] === ' ') && l[ind + 1] === ' ' && l[ind + 2] !== ' ';
      let a = sel, b = sel;
      while (a > 0 && isOpt(L[a - 1])) a--;
      while (b < last && isOpt(L[b + 1])) b++;
      run = L.slice(a, b + 1).map((l, k) => ({ n: k + 1, label: l.slice(ind + 2).trim(), selected: a + k === sel, row: a + k }));
      numbered = false;
    }
    // the dialog's text: from the rule above it down to the options
    const body = [];
    for (let i = run[0].row - 1; i >= Math.max(0, run[0].row - 16); i--) {
      const t = L[i].trim();
      if (/^[─╌━═]{8,}$/.test(t)) break;
      body.unshift(t);
    }
    while (body.length && !body[0]) body.shift();
    while (body.length && !body[body.length - 1]) body.pop();
    let title = '';
    for (let i = body.length - 1; i >= 0; i--) { const t = body[i]; if (t) { title = t; if (/\?$/.test(t)) break; } }
    if (!numbered) title = body.find(t => /\?$/.test(t)) || (body.find(t => /\?(\s|$)/.test(t)) || '').replace(/\?\s.*$/, '?') || body.find(Boolean) || '';
    return { title, text: body.join('\n').replace(/\n{3,}/g, '\n\n'), numbered, options: run.map(({ n, label, selected }) => ({ n, label, selected })), footer: footer.trim() };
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
    return {
      title,
      command: cmdLine ? cmdLine.replace(/^\$\s+/, '') : '',
      text: bodyLines.join('\n').slice(0, 1200),
      options: opts,
    };
  }
}
