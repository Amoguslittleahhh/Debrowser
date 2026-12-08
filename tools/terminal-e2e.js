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
    let answered = false;
    let pressed = false;
    const guard = (text) => {
      if (pressed) return text.includes('arrived') ? '' : 'Ctrl+G did not go there';
      if (/tried to send you to localhost/.test(text)) { pressed = true; write('\x07'); }   // Ctrl+G
      return text.includes('arrived') ? 'the page jumped to another site on its own' : 'waiting for the guard notice';
    };
    const tick = setInterval(() => {
      if ((kind === 'kitty' || kind === 'sixel') && !answered && out.includes('\x1b[c')) {
        answered = true;
        write(`\x1b[6;${CELL[1]};${CELL[0]}t\x1b[?62;${kind === 'sixel' ? '4;' : ''}22c`);
      }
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
  const pictures = [...out.matchAll(/\x1b_G(a=T[^;]*);([^\x1b]*)\x1b\\((?:\x1b_Gm=[01];[^\x1b]*\x1b\\)*)/g)];
  const last = pictures.filter((m) => /m=0;[^\x1b]*\x1b\\$/.test(m[0]) || /m=0/.test(m[1])).pop();
  if (!last) return 'no Kitty picture yet';
  const head = last[1];
  if (!/f=100/.test(head)) return `not a PNG: ${head}`;
  if (!head.includes(`c=${COLS},r=${ROWS - 3}`)) return `not placed on the page's cells: ${head}`;
  const b64 = last[2] + [...last[3].matchAll(/m=[01];([^\x1b]*)/g)].map((m) => m[1]).join('');
  const png = Buffer.from(b64, 'base64');
  if (png.toString('latin1', 12, 16) !== 'IHDR') return 'not a PNG';
  const size = [png.readUInt32BE(16), png.readUInt32BE(20)];
  if (size.join() !== PAGE.join()) return `the picture is ${size.join('x')}, not the page's ${PAGE.join('x')} pixels`;
  // Not a blank frame: some dark pixels (the heading) on the white.
  try {
    const raw = zlib.inflateSync(Buffer.concat(chunks(png, 'IDAT')));
    if (!raw.some((v) => v < 64)) return 'the picture is blank';
  } catch (err) { return `PNG unreadable: ${err.message}`; }
  return '';
}

function chunks(png, type) {
  const out = [];
  for (let i = 8; i + 8 <= png.length;) {
    const len = png.readUInt32BE(i);
    if (png.toString('latin1', i + 4, i + 8) === type) out.push(png.subarray(i + 8, i + 8 + len));
    i += 12 + len;
  }
  return out;
}

server.listen(0, '127.0.0.1', async () => {
  const url = `http://127.0.0.1:${server.address().port}/`;
  let ok = await session(url, '');
  for (const kind of process.platform === 'win32' ? ['sixel'] : ['kitty', 'sixel']) if (ok) ok = await session(url, kind);
  if (ok) ok = await withLab(() => session(`${url}guard`, 'guard'));
  server.close();
  setTimeout(() => process.exit(ok ? 0 : 1), 200).unref();
});
