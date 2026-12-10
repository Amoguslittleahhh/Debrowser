'use strict';

/**
 * `debrowser --terminal`, end to end, in a real pseudo-terminal: node-pty
 * (ConPTY on Windows) when installed, else script(1). Serves a page, starts
 *
 *   node tools/terminal-e2e.js <program> [args...]
 *
 * with `--terminal <page>` added, waits for the page's title and words to be
 * drawn, presses Ctrl+Q, and wants a clean exit. On Windows <program> is
 * resources\bin\debrowser.cmd run through cmd.exe, so a prompt that does not
 * wait for it fails here: the terminal closes before anything is drawn.
 *
 * Then the same again as a picture terminal with 10x20-pixel cells: Kitty and
 * sixel on Linux and macOS, sixel on Windows (Windows Terminal's own), through the
 * ConPTY that Windows Terminal ships (node-pty's useConptyDll), which passes
 * pictures on where Windows' built-in one keeps them. The page must come
 * exactly the size of the page's cells in pixels - never scaled down, so
 * never blurry - and without the block mode's monospace text.
 * Last, the redirect guard (a Labs setting, turned on for that run): a page
 * that jumps to another site on its own is stopped with a notice, and Ctrl+G
 * goes there.
 * Used by .github/workflows/terminal-mode.yml.
 */

const http = require('http');
const zlib = require('zlib');
const { spawn } = require('child_process');

const [program, ...extra] = process.argv.slice(2);
if (!program) { console.error('usage: node tools/terminal-e2e.js <program> [args...]'); process.exit(2); }

const TITLE = 'e2etitle';
const WORD = 'terminalcheck';
const COLS = 100;
const ROWS = 30;
const CELL = [10, 20];                         // what the pretend Kitty says a cell is
const PAGE = [COLS * CELL[0], (ROWS - 3) * CELL[1]];
const strip = (s) => s.replace(/\x1b\][^\x07\x1b]*(\x07|\x1b\\)/g, '').replace(/\x1b_G[^\x1b]*\x1b\\/g, '').replace(/\x1b\[[0-9;?<>=]*[ -/]*[@-~]/g, '').replace(/\x1b[()][0-9A-Za-z]|\x1b[=>78]/g, '');

const server = http.createServer((req, res) => {
  res.setHeader('content-type', 'text/html');
  // The redirect guard: a page that sends you to another site on a timer, with no click.
  if (req.url === '/guard') return res.end(`<title>${TITLE}</title><h1>${WORD}</h1><script>setTimeout(() => { location.href = 'http://localhost:${server.address().port}/there'; }, 1500)</script>`);
  if (req.url === '/there') return res.end('<title>arrived</title><h1>arrived</h1>');
  if (req.url === '/two') return res.end('<title>secondpage</title><body style="font:16px sans-serif"><h1>otherword</h1><p><a href="/three" style="font-size:24px">clickme</a></p>');
  if (req.url === '/file') { res.setHeader('content-disposition', 'attachment; filename="e2e-download.txt"'); return res.end('downloaded'); }
  if (req.url === '/three') return res.end('<title>thirdpage</title><h1>thirdword</h1>');
  res.end(`<title>${TITLE}</title><body style="background:#fff;color:#000;font:24px serif"><h1>${WORD}</h1>` +
    `<script>setInterval(() => { document.title = getComputedStyle(document.querySelector('h1')).fontFamily.includes('monospace') ? 'mono' : '${TITLE}'; }, 200)</script>`);
});

/**
 * One run in a terminal. `kind`: '' for a plain one, or 'kitty' / 'sixel' to
 * pretend to be that and answer its questions.
 */
function session(url, kind) {
  return new Promise((resolve) => {
    const args = [...extra, '--terminal', url];
    const env = { ...process.env, TERM: kind === 'kitty' ? 'xterm-kitty' : 'xterm-256color' };
    // Windows Terminal is known by name there (graphics.js pick).
    if (kind === 'sixel' && process.platform === 'win32') env.WT_SESSION = 'e2e';
    else delete env.WT_SESSION;
    delete env.KITTY_WINDOW_ID;
    delete env.TMUX;
    let out = '';
    let exited = null;
    let write;
    let kill;
    let pty = null;
    try { pty = require('node-pty'); } catch { /* script(1) instead */ }
    if (pty) {
      const win = process.platform === 'win32';
      const t = pty.spawn(win ? 'cmd.exe' : program, win ? ['/d', '/c', program, ...args] : args,
        { cols: COLS, rows: ROWS, env, name: env.TERM, useConptyDll: kind === 'kitty' || kind === 'sixel' });
      t.onData((d) => { out += d; });
      t.onExit(({ exitCode }) => { exited = exitCode; });
      write = (s) => t.write(s); kill = () => t.kill();
    } else {
      const q = (a) => `'${String(a).replace(/'/g, "'\\''")}'`;
      const p = spawn('script', ['-qfec', `stty cols ${COLS} rows ${ROWS}; ${[program, ...args].map(q).join(' ')}`, '/dev/null'],
        { stdio: ['pipe', 'pipe', 'inherit'], env });
      p.stdout.setEncoding('latin1');
      p.stdout.on('data', (d) => { out += d; });
      p.on('exit', (code) => { exited = code; });
      write = (s) => p.stdin.write(s); kill = () => p.kill();
    }
    const fail = (why) => {
      if (kind) console.error(`asked: ${answered}; terminal.log: ${log()}`);
      console.error(`FAIL${kind ? ` (${kind})` : ''}: ${why}\n--- screen text (last 3000 chars) ---\n${strip(out).slice(-3000)}`);
      try { kill(); } catch { /* gone */ }
      resolve(false);
    };
    const started = Date.now();
    let answered = 0;
    let pressed = false;
    const guard = (text) => {
      if (pressed) return text.includes('arrived') ? '' : 'Ctrl+G did not go there';
      if (/tried to send you to localhost/.test(text)) { pressed = true; write('\x07'); }   // Ctrl+G
      return text.includes('arrived') ? 'the page jumped to another site on its own' : 'waiting for the guard notice';
    };
    const tick = setInterval(() => {
      if ((kind === 'kitty' || kind === 'sixel') && !answered && out.includes('\x1b[c')) {
        answered = 1;
        write(`\x1b[6;${CELL[1]};${CELL[0]}t\x1b[?62;${kind === 'sixel' ? '4;' : ''}22c`);
      }
      // Like a real terminal, it answers each later DA1, which the browser asks after every frame.
      for (const asked = out.split('\x1b[c').length - 1; answered && answered < asked; answered++) write('\x1b[?62;22c');
      const text = strip(out);
      if (exited !== null) { clearInterval(tick); return fail(`exited (${exited}) before drawing the page`); }
      if (kind === 'guard' && !pressed && text.includes('arrived')) { clearInterval(tick); return fail('the page jumped to another site on its own'); }
      const why = kind === 'guard' ? guard(text) : kind ? sharp(out, text, kind) : ((text.includes(TITLE) || text.includes('mono')) && text.includes(WORD) ? '' : 'waiting');
      if (!why) {
        clearInterval(tick);
        console.log(`${kind ? `${kind}: ` : ''}drawn in ${Date.now() - started} ms: ${kind === 'guard' ? 'the jump was held, Ctrl+G went there' : kind ? `a ${PAGE.join('x')} picture, one page pixel to one screen pixel, the page's own font` : 'title and page text are on screen'}`);
        write('\x11');   // Ctrl+Q
        const asked = Date.now();
        const wait = setInterval(() => {
          if (exited !== null) {
            clearInterval(wait);
            // ConPTY's exit can come without a code (node-pty): then the restore below is the proof.
            if (exited !== 0 && exited !== undefined) return fail(`Ctrl+Q exited with ${exited}`);
            if (!out.includes('\x1b[?1049l')) return fail('the terminal was not restored');
            console.log(`PASS${kind ? ` (${kind})` : ''}: Ctrl+Q quit cleanly and restored the terminal`);
            resolve(true);
          } else if (Date.now() - asked > 15000) { clearInterval(wait); fail('Ctrl+Q did not quit within 15 s (keys not reaching it?)'); }
        }, 100);
      } else if (Date.now() - started > 90000) { clearInterval(tick); fail(`page not drawn within 90 s${kind ? `: ${why}` : ''}`); }
    }, 200);
  });
}

/** The normal profile's folder, which the terminal reads its Labs settings from. */
function profile() {
  const os = require('os');
  const path = require('path');
  return path.join(process.platform === 'win32' ? process.env.APPDATA : process.platform === 'darwin'
    ? path.join(os.homedir(), 'Library', 'Application Support') : (process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config')), 'Debrowser');
}

/** Runs `fn` with the Labs redirect guard on, then puts the preferences back as they were. */
async function withLab(fn) {
  const fs = require('fs');
  const file = require('path').join(profile(), 'preferences.json');
  let before = null;
  try { before = fs.readFileSync(file, 'utf8'); } catch { /* none yet */ }
  let prefs = {};
  try { prefs = JSON.parse(before || '{}'); } catch { /* unreadable: replaced for the run */ }
  fs.mkdirSync(profile(), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ ...prefs, labRedirectGuard: true }));
  try { return await fn(); } finally {
    if (before === null) fs.rmSync(file, { force: true }); else fs.writeFileSync(file, before);
  }
}

/** The keys and mouse reports the browser last read (DEBROWSER_TERMINAL_TRACE). */
function trace() {
  const path = require('path');
  try { return require('fs').readFileSync(path.join(profile(), 'Terminal', 'terminal.log'), 'utf8').split('\n').filter((l) => l.startsWith('input ')).slice(-8).join(' | '); } catch (err) { return err.message; }
}

/** The end of debrowser --terminal's log, which says what it took the terminal for. */
function log() {
  const path = require('path');
  try { return require('fs').readFileSync(path.join(profile(), 'Terminal', 'terminal.log'), 'utf8').split('\n').filter((l) => l.startsWith('terminal:')).slice(-2).join(' | '); } catch (err) { return err.message; }
}

/** '' when the last whole picture is the page, sharp; else what is wrong. */
function sharp(out, text, kind) {
  if (text.includes('mono')) return 'the page was given the block mode\'s monospace font';
  if (!text.includes(TITLE)) return 'waiting for the title';
  if (kind === 'sixel') {
    // One sixel image (the page fits xterm's limits): its raster size is the page's.
    const sizes = [...out.matchAll(/\x1bP0;1;0q"1;1;(\d+);(\d+)/g)].map((m) => `${m[1]}x${m[2]}`);
    if (!sizes.length) return 'no sixel picture yet';
    return sizes.includes(PAGE.join('x')) ? '' : `the sixel pictures are ${[...new Set(sizes)].join(', ')}, not the page's ${PAGE.join('x')} pixels`;
  }
  // Kitty: the first frame is every 8x4-cell tile, each exactly its cells' pixels (one to one).
  const tiles = [...out.matchAll(/\x1b_Ga=T,f=32,s=(\d+),v=(\d+),o=z,i=\d+,q=2,C=1,c=(\d+),r=(\d+),m=[01];([^\x1b]*)\x1b\\((?:\x1b_Gm=[01];[^\x1b]*\x1b\\)*)/g)];
  if (!tiles.length) return 'no Kitty picture yet';
  const bad = tiles.find((m) => +m[1] !== m[3] * CELL[0] || +m[2] !== m[4] * CELL[1]);
  if (bad) return `a tile is ${bad[1]}x${bad[2]} pixels for ${bad[3]}x${bad[4]} cells, not one page pixel to one screen pixel`;
  const area = tiles.reduce((sum, m) => sum + m[1] * m[2], 0);
  if (area < PAGE[0] * PAGE[1]) return `the tiles so far cover ${area} pixels, not the page's ${PAGE.join('x')}`;
  // Not a blank frame: some dark pixels (the heading) on the white.
  try {
    const dark = tiles.some((m) => zlib.inflateSync(Buffer.from(m[5] + [...m[6].matchAll(/m=[01];([^\x1b]*)/g)].map((c) => c[1]).join(''), 'base64'))
      .some((v, i) => i % 4 !== 3 && v < 64));
    if (!dark) return 'the picture is blank';
  } catch (err) { return `picture unreadable: ${err.message}`; }
  return '';
}

/**
 * Use, the way a person does, in a terminal that changes size: the address
 * typed after Ctrl+L, the window made bigger (the drawing must fill it), a
 * new tab after that (its words must stay on their lines), a click on a link.
 * The screen is read back through a terminal emulator (@xterm/headless), so
 * what is checked is where things land, not just that they were sent.
 */
function interact(url, conptyDll = false, prompt = '') {
  let Terminal;
  let pty;
  try { pty = require('node-pty'); ({ Terminal } = require('@xterm/headless')); } catch { console.log('interact: skipped (needs node-pty and @xterm/headless)'); return Promise.resolve(true); }
  return new Promise((resolve) => {
    const win = process.platform === 'win32';
    const env = { ...process.env, TERM: 'xterm-256color', DEBROWSER_TERMINAL_TRACE: '1' };
    const name = `interact${conptyDll ? ', Windows Terminal\'s ConPTY' : ''}${prompt ? `, typed at a cmd prompt${/\.cmd$/i.test(prompt) ? '' : ' in Debrowser\'s folder'}` : ''}`;
    delete env.WT_SESSION; delete env.KITTY_WINDOW_ID; delete env.TMUX;
    const args = [...extra, '--terminal', url];
    // prompt: an interactive cmd.exe, the command typed into it, as a person does.
    const t = pty.spawn(win ? 'cmd.exe' : program, win ? (prompt ? ['/d', '/k'] : ['/d', '/c', program, ...args]) : args, { cols: COLS, rows: ROWS, env, name: env.TERM, useConptyDll: conptyDll });
    const term = new Terminal({ cols: COLS, rows: ROWS, allowProposedApi: true });
    let exited = null;
    // Windows Terminal answers ConPTY's request for win32-input-mode (?9001h)
    // and from then on sends every key as CSI Vk;Sc;Uc;Kd;Cs;Rc _, down and up.
    let win32Keys = false;
    t.onData((d) => { if (d.includes('\x1b[?9001h')) win32Keys = true; if (d.includes('\x1b[?9001l')) win32Keys = false; term.write(d); });
    const VK = { '\r': 13, '\x1b': 27, '\t': 9, '\x7f': 8, ' ': 32, '.': 190, ':': 186, '/': 191, '-': 189 };
    const key = (s) => {
      if (!win32Keys || s.startsWith('\x1b[<')) return t.write(s);
      for (const ch of s) {
        const c = ch.charCodeAt(0);
        const ctrl = c >= 1 && c <= 26 && ch !== '\r' && ch !== '\t';
        const vk = VK[ch] || (ctrl ? 64 + c : /[a-z0-9]/i.test(ch) ? ch.toUpperCase().charCodeAt(0) : 0);
        const cs = ctrl ? 8 : /[A-Z:]/.test(ch) ? 16 : 0;
        t.write(`\x1b[${vk};0;${c};1;${cs};1_\x1b[${vk};0;${c};0;${cs};1_`);
      }
    };
    t.onExit(({ exitCode }) => { exited = exitCode; });
    const lines = () => { const b = term.buffer.active; const l = []; for (let i = 0; i < term.rows; i++) l.push((b.getLine(b.viewportY + i) || { translateToString: () => '' }).translateToString(true).replace(/[▀▄█]/g, ' ')); return l; };
    const screen = () => lines().map((l, i) => `${String(i + 1).padStart(2)}|${l}`).join('\n');
    const whole = (l) => l.some((x) => /^\s{0,12}Debrowser, in your terminal\s*$/.test(x)) && l.some((x) => /^\s{0,12}Ctrl\+T new tab · Ctrl\+W close it/.test(x));
    const steps = [
      ...(prompt ? [['the prompt', (l) => l.some((x) => />\s*$/.test(x)), () => key(`${/\.cmd$/i.test(prompt) ? `"${prompt}"` : `cd /d "${prompt}" && debrowser`} ${args.join(' ')}\r`)]] : []),
      ['the first page', (l) => l.some((x) => x.includes(WORD)), () => { key('\x0c'); setTimeout(() => key(`${url}two\r`), 300); }],
      ['the address typed after Ctrl+L to load', (l) => l.some((x) => x.includes('otherword')), () => { t.resize(COLS + 40, ROWS + 10); term.resize(COLS + 40, ROWS + 10); }],
      ['the drawing to fill the bigger window (status on the last row, page as wide)', (l) => l.length === ROWS + 10 && /Ctrl\+Q quit/.test(l[ROWS + 9]) && l.some((x) => x.includes('otherword')), () => key('\x14')],
      ['a new tab after the resize, its lines whole', whole, () => { t.resize(COLS - 10, ROWS - 4); term.resize(COLS - 10, ROWS - 4); }],
      ['the drawing to fit a smaller window, lines still whole', (l) => l.length === ROWS - 4 && /Ctrl\+T tab/.test(l[ROWS - 5]) && whole(l), () => key('\x17')],
      ['back on the page, then a click on its link', (l) => l.some((x) => x.includes('clickme')), (l) => {
        const row = l.findIndex((x) => x.includes('clickme'));
        const col = l[row].indexOf('clickme') + 3;
        key(`\x1b[<0;${col};${row + 1}M`); key(`\x1b[<0;${col};${row + 1}m`);
      }],
      ['the click to follow the link, and the memory meter in the status row', (l) => l.some((x) => x.includes('thirdword')) && /\d+ MB\s*$/.test(l[l.length - 1]), () => { key('\x0c'); setTimeout(() => key(`${url}file\r`), 300); }],
      ['a download to be noticed', (l) => /Saved to .*e2e-download/.test(l[l.length - 1]), () => key('\x0f')],
      ['Ctrl+O to list it', (l) => l.some((x) => x.includes('Downloads')) && l.some((x) => x.includes('e2e-download')), () => key('\x11')]
    ];
    let at = 0;
    let failed = false;
    let since = Date.now();
    const tick = setInterval(() => {
      if (at === steps.length) {
        if (exited === null && !prompt && Date.now() - since < 15000) return;
        clearInterval(tick);
        if (prompt) { if (exited === null) { try { t.kill(); } catch { /* gone */ } } exited = 0; }
        if (exited === null) { try { t.kill(); } catch { /* gone */ } console.error(`FAIL (${name}): Ctrl+Q did not quit`); return resolve(false); }
        try { require('fs').rmSync(require('path').join(require('os').homedir(), 'Downloads', 'e2e-download.txt'), { force: true }); } catch { /* not there */ }
        console.log(`${name}: keys sent ${win32Keys ? 'as win32-input-mode, like Windows Terminal' : 'as plain VT'}`);
        if (failed) return resolve(false);
        console.log(`PASS (${name}): address bar, resize, new tab after resize, link click, memory meter, downloads list`); return resolve(true);
      }
      const [what, ok, then] = steps[at];
      const l = lines();
      if (ok(l)) { console.log(`${name}: ${what}: ok`); at++; since = Date.now(); setTimeout(() => then(l), 400); return; }
      if (exited !== null) { clearInterval(tick); console.error(`FAIL (${name}): exited waiting for ${what}`); return resolve(false); }
      if (Date.now() - since > 45000) {
        // Each check is reported; the rest still run.
        failed = true;
        console.error(`FAIL (${name}, keys ${win32Keys ? 'win32-input-mode' : 'VT'}): waiting for ${what}\ninput seen: ${trace()}\n--- screen ---\n${screen()}`);
        at++; since = Date.now(); then(l);
      }
    }, 250);
  });
}

server.listen(0, '127.0.0.1', async () => {
  const url = `http://127.0.0.1:${server.address().port}/`;
  let ok = await interact(url);
  if (process.platform === 'win32') {
    ok = await interact(url, true) && ok;
    // What a person does: `debrowser --terminal` typed at a prompt in Windows Terminal.
    ok = await interact(url, true, program) && ok;
    // `debrowser --terminal` typed in Debrowser's own folder, where cmd finds the
    // program before the waiting script: debrowser.com, which the prompt waits for.
    // (Debrowser.exe itself would leave the prompt reading the keys.)
    ok = await interact(url, true, require('path').resolve(program, '..', '..', '..')) && ok;
  }
  ok = await session(url, '') && ok;
  for (const kind of process.platform === 'win32' ? ['sixel'] : ['kitty', 'sixel']) if (ok) ok = await session(url, kind);
  if (ok) ok = await withLab(() => session(`${url}guard`, 'guard'));
  server.close();
  setTimeout(() => process.exit(ok ? 0 : 1), 200).unref();
});
