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
 * Used by .github/workflows/terminal-mode.yml.
 */

const http = require('http');
const { spawn } = require('child_process');

const [program, ...extra] = process.argv.slice(2);
if (!program) { console.error('usage: node tools/terminal-e2e.js <program> [args...]'); process.exit(2); }

const TITLE = 'e2etitle';
const WORD = 'terminalcheck';
const strip = (s) => s.replace(/\x1b\][^\x07\x1b]*(\x07|\x1b\\)/g, '').replace(/\x1b\[[0-9;?<>=]*[ -/]*[@-~]/g, '').replace(/\x1b[()][0-9A-Za-z]|\x1b[=>78]/g, '');

const server = http.createServer((req, res) => {
  res.setHeader('content-type', 'text/html');
  res.end(`<title>${TITLE}</title><body style="background:#fff;color:#000"><h1>${WORD}</h1>`);
});

server.listen(0, '127.0.0.1', () => {
  const url = `http://127.0.0.1:${server.address().port}/`;
  const args = [...extra, '--terminal', url];
  let out = '';
  let exited = null;
  let write;
  let kill;
  let pty = null;
  try { pty = require('node-pty'); } catch { /* script(1) instead */ }
  if (pty) {
    const win = process.platform === 'win32';
    const t = pty.spawn(win ? 'cmd.exe' : program, win ? ['/d', '/c', program, ...args] : args,
      { cols: 100, rows: 30, env: process.env, name: 'xterm-256color' });
    t.onData((d) => { out += d; });
    t.onExit(({ exitCode }) => { exited = exitCode; });
    write = (s) => t.write(s); kill = () => t.kill();
  } else {
    const q = (a) => `'${String(a).replace(/'/g, "'\\''")}'`;
    const p = spawn('script', ['-qfec', `stty cols 100 rows 30; ${[program, ...args].map(q).join(' ')}`, '/dev/null'],
      { stdio: ['pipe', 'pipe', 'inherit'] });
    p.stdout.on('data', (d) => { out += d; });
    p.on('exit', (code) => { exited = code; });
    write = (s) => p.stdin.write(s); kill = () => p.kill();
  }

  const started = Date.now();
  const fail = (why) => {
    console.error(`FAIL: ${why}\n--- screen text (last 3000 chars) ---\n${strip(out).slice(-3000)}`);
    try { kill(); } catch { /* gone */ }
    setTimeout(() => process.exit(1), 500).unref();
    process.exitCode = 1;
  };
  const tick = setInterval(() => {
    const text = strip(out);
    if (exited !== null) { clearInterval(tick); return fail(`exited (${exited}) before drawing the page`); }
    if (text.includes(TITLE) && text.includes(WORD)) {
      clearInterval(tick);
      console.log(`drawn in ${Date.now() - started} ms: title and page text are on screen`);
      write('\x11');   // Ctrl+Q
      const asked = Date.now();
      const wait = setInterval(() => {
        if (exited !== null) {
          clearInterval(wait);
          // ConPTY's exit can come without a code (node-pty): then the restore below is the proof.
          if (exited !== 0 && exited !== undefined) return fail(`Ctrl+Q exited with ${exited}`);
          if (!out.includes('\x1b[?1049l')) return fail('the terminal was not restored');
          console.log('PASS: Ctrl+Q quit cleanly and restored the terminal');
          server.close();
          setTimeout(() => process.exit(0), 200).unref();
        } else if (Date.now() - asked > 15000) { clearInterval(wait); fail('Ctrl+Q did not quit within 15 s (keys not reaching it?)'); }
      }, 100);
    } else if (Date.now() - started > 90000) { clearInterval(tick); fail('page not drawn within 90 s'); }
  }, 200);
});
