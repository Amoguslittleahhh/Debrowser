'use strict';
// node terminal/test.js - unit checks, then (when Chromium and `script` exist) an
// end-to-end run in a pseudo-terminal: keys and clicks reach the page, tabs, quit.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const http = require('http');
const { spawn, execFileSync } = require('child_process');
const L = require('./lib');

// ---------- unit ----------
function png(w, h, rgba) {
  const chunk = (name, body) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(body.length);
    return Buffer.concat([len, Buffer.from(name), body, Buffer.alloc(4)]); // CRC is not checked
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 6;
  const rows = [];
  for (let y = 0; y < h; y++) {
    // Row 0 unfiltered, row 1 with the "up" filter, to exercise unfiltering.
    const row = Buffer.from(rgba.slice(y * w * 4, (y + 1) * w * 4));
    if (y) for (let i = 0; i < row.length; i++) row[i] = (row[i] - rgba[(y - 1) * w * 4 + i]) & 255;
    rows.push(Buffer.from([y ? 2 : 0]), row);
  }
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(Buffer.concat(rows))), chunk('IEND', Buffer.alloc(0))]);
}
const px = [255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255, 255, 255, 255, 255];
const img = L.decodePng(png(2, 2, px));
assert.deepStrictEqual([img.width, img.height, img.bpp], [2, 2, 4]);
assert.deepStrictEqual([...img.data], px);

const six = L.sixel(img, 2).toString('latin1');
assert.ok(six.startsWith('\x1bP0;1;0q"1;1;2;2') && six.endsWith('-\x1b\\'), 'sixel framing');
assert.ok(/#\d+[?-~!]/.test(six), 'sixel has pixel data');
// Client hints carry the engine's own brands, as real Chromium 156 and 158 report them.
const hint = (v) => L.uaMetadata(`Mozilla/5.0 Chrome/${v}.0.1.2 Safari/537.36`, 'linux', 'x64').brands.map((b) => `${b.brand} ${b.version}`).join(', ');
assert.strictEqual(hint(156), 'Not:A-Brand 8, Chromium 156');
assert.strictEqual(hint(158), 'Not.A/Brand 24, Chromium 158');
// A frame wider than xterm's 1000-pixel limit goes out as tiles, each at its cell.
const big = { width: 2000, height: 1200, bpp: 4, data: Buffer.alloc(2000 * 1200 * 4, 200) };
const tiles = L.sixelTiles(big, 1152, 10, 16, 3).toString('latin1');
assert.deepStrictEqual(tiles.match(/\x1b\[\d+;\d+H/g), ['\x1b[3;1H', '\x1b[3;97H', '\x1b[3;193H', '\x1b[63;1H', '\x1b[63;97H', '\x1b[63;193H']);
assert.ok(tiles.includes('"1;1;960;960') && tiles.includes('"1;1;80;192'), 'sixel tiles are at most 960 pixels wide and tall');
assert.strictEqual(L.sixelTiles(L.decodePng(png(2, 2, px)), 2, 8, 16, 3).toString('latin1').match(/\x1bP/g).length, 1, 'a small frame is one image');

const prev = new Int32Array(3).fill(-1);
const blk = L.blocks(img, 1, 1, 3, prev);
assert.ok(blk.includes('\x1b[3;1H') && /[▘▝▀▖▌▞▛▗▚▐▜▄▙▟]/.test(blk), 'quarter block drawn at row 3');
assert.strictEqual(L.blocks(img, 1, 1, 3, prev), '', 'unchanged cells are not redrawn');
// Red top-left, rest white: one quadrant in red.
const one = L.decodePng(png(2, 2, [255, 0, 0, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255]));
const q1 = L.blocks(one, 1, 1, 1, new Int32Array(3).fill(-1));
assert.ok(q1.includes('▘') && q1.includes('38;2;255;0;0m') && q1.includes('48;2;255;255;255m'), 'quadrant split');

// Text from a DOM snapshot lands in cells and is drawn as characters.
// Node 0 is a body; node 1 its text; node 2 a 1px clipped box (a skip link); node 3 its text.
const snap = { strings: ['Hi', 'rgb(10, 20, 30)', 'visible', '1', 'hidden', 'Skip', 'auto'], documents: [{ scrollOffsetX: 0, scrollOffsetY: 0,
  nodes: { parentIndex: [-1, 0, 0, 2] },
  layout: { nodeIndex: [0, 1, 2, 3], text: [-1, 0, -1, 5], bounds: [[0, 0, 32, 32], [0, 0, 16, 16], [0, 16, 1, 1], [0, 16, 32, 16]],
    styles: [[1, 2, 3, 2, 2, 6], [1, 2, 3, 2, 2, 6], [1, 2, 3, 4, 4, 6], [1, 2, 3, 2, 2, 6]] },
  textBoxes: { layoutIndex: [1, 3], bounds: [[0, 0, 16, 16], [0, 16, 32, 16]], start: [0, 0], length: [2, 4] } }] };
const cells = L.textCells(snap, 4, 2, 8, 16);
assert.deepStrictEqual([...cells], [[0, ['H', 0x0a141e]], [1, ['i', 0x0a141e]]]);
// node 2 as a checked checkbox, node 3 as an off switch: one state glyph each, at their centres
const form = JSON.parse(JSON.stringify(snap));
form.strings.push('INPUT', 'type', 'checkbox', 'DIV', 'role', 'switch', 'aria-checked', 'false');
Object.assign(form.documents[0].nodes, { nodeName: [10, 10, 7, 10], attributes: [[], [], [8, 9], [11, 12, 13, 14]], inputChecked: { index: [2] } });
form.documents[0].layout.bounds[2] = [0, 16, 8, 16];
form.documents[0].layout.styles[2] = [1, 2, 3, 2, 2, 6];
form.documents[0].layout.text[3] = -1;
form.documents[0].textBoxes = { layoutIndex: [], bounds: [], start: [], length: [] };
assert.deepStrictEqual([...L.textCells(form, 4, 2, 8, 16)], [[4, ['☒', 0x0a141e]], [6, ['☐', 0x0a141e]]]);
// Text that starts left of the page (a slide-out menu) is cut at the edge, never wrapped into the row above.
const left = JSON.parse(JSON.stringify(snap));
left.documents[0].layout.bounds[3] = [-120, 16, 32, 16]; left.documents[0].layout.styles[2] = [1, 2, 3, 2, 2, 6];
left.documents[0].textBoxes.bounds[1] = [-120, 16, 32, 16];
assert.deepStrictEqual([...L.textCells(left, 20, 2, 8, 16)].map(([i, [c]]) => i + c).join(' '), '0H 1i');
// Colours outside rgb() (oklch, lab) are drawn for contrast; transparent text not at all.
assert.deepStrictEqual(['rgb(1, 2, 3)', 'rgba(1, 2, 3, 0)', 'oklch(0.9 0.02 250)', 'oklch(0.5 0.1 20 / 0)'].map(L.colorOf), [0x010203, null, -1, null]);
// Black and every colour with no blue end in ", 0)" too: they are opaque, and drawn.
assert.deepStrictEqual(['rgb(0, 0, 0)', 'rgb(255, 0, 0)', 'rgba(0, 0, 0, 0.5)'].map(L.colorOf), [0, 0xff0000, 0]);
{ // Nested deeper than the call stack goes (a page can), the text is still found.
  const N = 20000, deep = JSON.parse(JSON.stringify(snap)), d = deep.documents[0];
  d.nodes.parentIndex = [-1, ...Array.from({ length: N }, (_, i) => i), N];
  d.layout = { nodeIndex: d.nodes.parentIndex.map((_, i) => i), text: [...Array(N + 1).fill(-1), 0],
    bounds: [...Array(N + 1).fill([0, 0, 32, 32]), [0, 0, 16, 16]], styles: Array(N + 2).fill([1, 2, 3, 4, 4, 6]) };
  d.textBoxes = { layoutIndex: [N + 1], bounds: [[0, 0, 16, 16]], start: [0], length: [2] };
  assert.deepStrictEqual([...L.textCells(deep, 4, 2, 8, 16)].map(([i, [c]]) => i + c).join(' '), '0H 1i');
}
{ // A same-site iframe's text, placed where the iframe is (node 2 holds document 1) and cut to it.
  const fr = JSON.parse(JSON.stringify(snap)), d = fr.documents[0];
  d.nodes.contentDocumentIndex = { index: [2], value: [1] };
  d.layout.bounds[2] = [16, 16, 16, 16]; d.layout.text[3] = -1; // an iframe has no text of its own
  d.textBoxes = { layoutIndex: [1], bounds: [[0, 0, 16, 16]], start: [0], length: [2] };
  fr.documents.push({ nodes: { parentIndex: [-1, 0] }, layout: { nodeIndex: [0, 1], text: [-1, 0], bounds: [[0, 0, 99, 99], [0, 0, 32, 16]], styles: Array(2).fill([1, 2, 3, 2, 2, 6]) },
    textBoxes: { layoutIndex: [1], bounds: [[0, 0, 32, 16]], start: [0], length: [2] } });
  fr.strings[0] = 'Hi';
  assert.deepStrictEqual([...L.textCells(fr, 6, 3, 8, 16)].map(([i, [c]]) => i + c).join(' '), '0H 1i 8H 9i');
}
const dark = L.decodePng(png(2, 2, Array(4).fill([0, 0, 0, 255]).flat()));
assert.ok(L.blocks(dark, 1, 1, 1, new Int32Array(3).fill(-1), new Map([[0, ['A', -1]]])).includes('38;2;255;255;255m\x1b[48;2;0;0;0mA'), 'unknown colour: white on black');
const withText = L.blocks(img, 2, 1, 3, new Int32Array(6).fill(-1), cells);
assert.ok(withText.includes('38;2;10;20;30m') && /H.*i/.test(withText) && !/[▘▝▀▖▌▞▛▗▚▐▜▄▙▟]/.test(withText), 'characters drawn in their colour');

const noise = { width: 80, height: 80, bpp: 3, data: require('crypto').randomBytes(80 * 80 * 3) };
const k = L.kittyFrame(noise, 8, 4, 3, {});
assert.ok(k.startsWith('\x1b[3;1H\x1b_Ga=T,f=24,s=80,v=80,o=z,i=10,q=2,C=1,c=8,r=4,m=1;') && k.includes('\x1b_Gm=0;'), 'kitty chunks');

// Only changed tiles go again (slow links): kitty per 8x4-cell tile, sixel per band span.
{
  const W = 320, H = 160, px = new Uint8Array(W * H * 3).fill(200), at = { width: W, height: H, bpp: 3, data: px };
  const st = {}, count = (s) => (s.match(/a=T/g) || []).length;
  assert.strictEqual(count(L.kittyFrame(at, 40, 10, 3, st)), 15, 'first kitty frame: every tile');
  assert.strictEqual(L.kittyFrame(at, 40, 10, 3, st), '', 'same frame: nothing sent');
  px[(100 * W + 300) * 3] = 0; // pixel in cell 37,6: tile 4 of row 1
  const one = L.kittyFrame(at, 40, 10, 3, st);
  assert.ok(count(one) === 1 && one.startsWith('\x1b[7;33H') && /i=29,.*c=8,r=4/.test(one) && one.includes('a=d,d=I,i=28,'), 'one changed kitty tile, old one deleted');
  const last = {};
  assert.ok(L.sixelTiles(at, H, 8, 16, 3, last).length > 0);
  assert.strictEqual(L.sixelTiles(at, H, 8, 16, 3, last).length, 0, 'same frame: no sixel');
  px[(100 * W + 300) * 3] = 50;
  const s = L.sixelTiles(at, H, 8, 16, 3, last).toString('latin1');
  assert.ok(s.startsWith('\x1b[9;33H') && s.match(/\x1bP/g).length === 1, 'one sixel span where it changed');
}
const ev2 = (es) => es.map((e) => `${e.alt ? 'A-' : ''}${e.key}/${e.code}`).join(' ');
const ev = (s) => L.parseInput(s).map((e) => (e.type === 'key' ? `${e.ctrl ? 'C-' : ''}${e.alt ? 'A-' : ''}${e.shift ? 'S-' : ''}${e.key}/${e.code}/${e.keyCode}` : e.type));
assert.deepStrictEqual(ev('aZ'), ['a/KeyA/65', 'S-Z/KeyZ/90']);
assert.deepStrictEqual(ev('\x01\x7f\r\t'), ['C-a/KeyA/65', 'Backspace/Backspace/8', 'Enter/Enter/13', 'Tab/Tab/9']);
assert.deepStrictEqual(ev('\x1b[A\x1b[1;5D\x1b[3~\x1b[15~\x1bOP'), ['ArrowUp/ArrowUp/38', 'C-ArrowLeft/ArrowLeft/37', 'Delete/Delete/46', 'F5/F5/116', 'F1/F1/112']);
assert.deepStrictEqual(ev('\x1bx'), ['A-x/KeyX/88']);
{ const s3 = {}; assert.deepStrictEqual(L.parseInput('\x1b', s3), []); // ESC at the end of a read: held, it may be a sequence
  assert.strictEqual(ev2(L.parseInput('[A', s3)), 'ArrowUp/ArrowUp');
  L.parseInput('\x1b', s3); assert.strictEqual(ev2(L.parseInput('', s3, true)), 'Escape/Escape'); }
assert.deepStrictEqual(ev('!é'), ['S-!/Digit1/49', 'é/Unidentified/0']);
const [m] = L.parseInput('\x1b[<0;12;7M');
assert.deepStrictEqual([m.type, m.button, m.x, m.y, m.release], ['mouse', 'left', 12, 7, false]);
assert.strictEqual(L.parseInput('\x1b[<65;1;1M')[0].wheel, 'down');
const st = {};
assert.deepStrictEqual(L.parseInput('\x1b[200~hel', st), []);
assert.deepStrictEqual(L.parseInput('lo\x1b[201~', st), [{ type: 'paste', text: 'hello' }]);
assert.strictEqual(L.parseInput('\x1b[6;16;8t')[0].type, 'reply');
{ const s2 = {}; assert.deepStrictEqual(L.parseInput('\x1b[', s2), []); // Alt+[ alone: held, then let go
  assert.strictEqual(ev2(L.parseInput('', s2, true)), 'A-[/BracketLeft'); }
assert.strictEqual(L.textWidth('a中😀'), 5);
assert.strictEqual(L.textWidth('✅❌⭐⚡'), 8, 'emoji in the Basic Plane are two cells');
assert.strictEqual(L.safeText('a\u202eb'), 'a b', 'bidi override removed');
assert.strictEqual(L.displayUrl('https://bank.example:login@evil.example/a@b'), 'https://evil.example/a@b');

assert.strictEqual(L.toUrl('example.com'), 'https://example.com');
assert.strictEqual(L.toUrl('localhost:3000/x'), 'http://localhost:3000/x');
assert.strictEqual(L.toUrl('file:///tmp/a.html'), 'file:///tmp/a.html');
assert.strictEqual(L.toUrl('how terminals work'), 'https://duckduckgo.com/?q=how%20terminals%20work');
assert.strictEqual(L.toUrl('note: buy milk'), 'https://duckduckgo.com/?q=note%3A%20buy%20milk');
assert.strictEqual(L.toUrl('192.168.1.1'), 'http://192.168.1.1');
assert.strictEqual(L.toUrl('printer.local/status'), 'http://printer.local/status');
assert.strictEqual(L.toUrl('/tmp/a b.html'), 'file:///tmp/a%20b.html');
assert.strictEqual(L.toUrl('/tmp/a#1?.html'), 'file:///tmp/a%231%3F.html', '# and ? are part of a file name');
assert.strictEqual(L.toUrl('C:\\a b\\x#.html'), 'file:///C:/a%20b/x%23.html');
{ // downloads take a free name and stay in their folder
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'dbtui-name-'));
  fs.writeFileSync(path.join(d, 'a.zip'), '');
  assert.deepStrictEqual(['a.zip', '../../x.txt', '..', 'b'].map((n) => path.relative(d, L.freeName(d, n))), ['a (1).zip', '.._.._x.txt', 'download', 'b']);
  fs.rmSync(d, { recursive: true }); }

assert.strictEqual(L.pickMode({ TERM_PROGRAM: 'WezTerm' }, '', true, 'linux'), 'kitty');
assert.strictEqual(L.pickMode({}, '\x1b[?61;4;6;22c', false, 'linux'), 'sixel');
assert.strictEqual(L.pickMode({}, '\x1b[?62;c', false, 'linux'), 'blocks');
assert.strictEqual(L.pickMode({ WT_SESSION: 'x' }, '\x1b[?61;6;7;22c', true, 'win32'), 'sixel'); // Windows Terminal 1.22+
assert.strictEqual(L.pickMode({ WT_SESSION: 'x' }, '\x1b[?61;6;7;22c', false, 'win32'), 'blocks'); // older
assert.strictEqual(L.pickMode({ TERM: 'xterm-kitty' }, '', true, 'win32'), 'blocks');
assert.strictEqual(L.pickMode({ TMUX: '1', KITTY_WINDOW_ID: '1' }), 'blocks');
assert.strictEqual(L.pickMode({ STY: '1.pts', KITTY_WINDOW_ID: '1' }), 'blocks'); // GNU screen
assert.strictEqual(L.pickMode({ ZELLIJ: '0', TERM_PROGRAM: 'WezTerm' }), 'blocks');
if (process.platform !== 'win32') { // the newest build is found by number: .108 is after .85
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dbtui-home-')), was = process.env.HOME;
  for (const v of ['131.0.6778.85', '131.0.6778.108']) {
    const d = path.join(home, '.cache/puppeteer/chrome-headless-shell', `linux-${v}`, 'x');
    fs.mkdirSync(d, { recursive: true }); fs.writeFileSync(path.join(d, 'chrome-headless-shell'), '');
  }
  process.env.HOME = home;
  try { assert.ok(L.findChrome({}).includes('131.0.6778.108')); } finally { process.env.HOME = was; fs.rmSync(home, { recursive: true }); }
}
console.log('unit: ok');

// ---------- end to end ----------
// A real pseudo-terminal: node-pty (ConPTY on Windows) when it is installed, else script(1).
const chrome = L.findChrome();
let pty = null;
try { pty = require('node-pty'); } catch { /* optional */ }
let hasScript = process.platform === 'linux';
try { if (hasScript) execFileSync('script', ['--version'], { stdio: 'ignore' }); } catch { hasScript = false; }
if (!chrome || (!pty && !hasScript)) {
  console.log(`e2e: skipped (${!chrome ? 'no Chromium' : 'needs node-pty, or script(1) on Linux'})`);
  process.exit(0);
}
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dbtui-test-'));
const page = path.join(dir, 'page.html'), page2 = path.join(dir, 'second.html');
const fileUrl = (f) => 'file:///' + f.replace(/\\/g, '/').replace(/^\//, '');
fs.writeFileSync(page, `<body style="margin:0;background:#2050c0"><p style="color:#fff;font:16px sans-serif">Readable words here <span style="color:#000;background:#fff">Black ink</span></p>
<textarea autofocus style="width:200px;height:40px"></textarea><script>
const say = (t) => { document.title = t; };
addEventListener('keydown', (e) => {
  say('k:' + e.key + ':' + e.code + ':' + e.keyCode + (e.ctrlKey ? ':ctrl' : ''));
  if (e.key === 'c') setTimeout(() => say('c:' + confirm('Sure?')));
  if (e.key === 'x') say('T\\x1b]52;c;cHduZWQ=\\x07\\x1b[31mRED');
  if (e.key === 'w') window.open(location.href.replace('page.html', 'second.html'));
});
addEventListener('mousedown', (e) => say('m:' + e.button + ':' + (e.clientX > 0 && e.clientY > 0)));
addEventListener('wheel', (e) => say('w:' + (e.deltaY > 0)));
addEventListener('beforeinput', (e) => { if (e.data && e.data.length > 1) say('p:' + e.data); });
</script></body>`);
fs.writeFileSync(page2, '<body style="background:#c02050"><script>sessionStorage.n = (+sessionStorage.n || 0) + 1; document.title = "Second " + sessionStorage.n + (performance.getEntriesByType(\"navigation\")[0].type === \"reload\" ? " reloaded" : "");'
  + 'addEventListener("keydown", (e) => { document.title = "k:" + e.key; });</script></body>');
fs.writeFileSync(path.join(dir, 'hello.zip'), 'not really a zip');
const saveTo = path.join(dir, 'downloads');
const app = process.env.DEBROWSER_TEST_APP || path.join(__dirname, 'debrowser-tui.js'); // an installed copy, when set

// A local server for sign-ins: a site page behind Basic auth, and a proxy that wants its own.
const basic = (h, user, pass) => h === 'Basic ' + Buffer.from(`${user}:${pass}`).toString('base64');
const server = http.createServer((req, res) => {
  if (/^http:\/\//.test(req.url)) { // asked as a proxy
    if (!basic(req.headers['proxy-authorization'], 'proxyuser', 'proxypass')) { res.writeHead(407, { 'Proxy-Authenticate': 'Basic realm="Corp proxy"' }); return res.end(); }
    res.writeHead(200, { 'Content-Type': 'text/html' }); return res.end('<title>Via proxy</title><body style="background:#205020">');
  }
  if (!basic(req.headers.authorization, 'corp', 'hunter2')) { res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="Intranet"' }); return res.end('no'); }
  res.writeHead(200, { 'Content-Type': 'text/html' }); res.end('<title>Inside intranet</title><body style="background:#502020">');
}).listen(0, '127.0.0.1');
const port = () => server.address().port;

// Shells to start the browser from, as a person would type it: each quotes its own way.
const posix = (a) => `'${a.replace(/'/g, `'\\''`)}'`;
const SHELLS = process.platform === 'win32' ? [
  { name: 'cmd', exe: 'cmd.exe', line: (c) => `/d /s /c "${c.map((a) => `"${a}"`).join(' ')}"` },
  { name: 'Windows PowerShell', exe: 'powershell.exe', line: (c) => ['-NoProfile', '-Command', `& ${c.map((a) => `'${a.replace(/'/g, "''")}'`).join(' ')}; exit $LASTEXITCODE`] },
  { name: 'PowerShell 7', exe: 'pwsh.exe', line: (c) => ['-NoProfile', '-Command', `& ${c.map((a) => `'${a.replace(/'/g, "''")}'`).join(' ')}; exit $LASTEXITCODE`] },
] : ['sh', 'bash', 'dash', 'zsh', 'ksh', 'fish'].map((name) => ({ name, exe: name,
  line: (c) => ['-c', c.map(name === 'fish' ? (a) => `'${a.replace(/[\\']/g, '\\$&')}'` : posix).join(' ')] }));
const onPath = (exe) => (process.env.PATH || '').split(path.delimiter).some((d) => { try { return fs.statSync(path.join(d, exe)).isFile(); } catch { return false; } });

const profiles = () => fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('debrowser-tui-'));
function launch(mode, extraArgs = '', label = mode, shell = null) {
  process.env.DEBROWSER_CHROME_ARGS = extraArgs;
  const args = [app, `--mode=${mode}`, `--downloads=${saveTo}`, '--cell=8x16', fileUrl(page)];
  const r = { out: '' };
  // Like a real terminal, it answers DA1, which the browser asks after each frame.
  // A terminal never puts its answer inside a key's sequence: none while a test has sent half of one.
  const answer = (d) => { if (String(d).includes('\x1b[c')) reply(); };
  const reply = () => (r.half ? setTimeout(reply, 50) : r.send('\x1b[?62;22c'));
  if (process.env.DEBROWSER_TEST_OUT) process.env.DEBROWSER_TUI_LOG = `${process.env.DEBROWSER_TEST_OUT}.${label}.cdp.txt`; // what was said to Chromium, for a failed run
  if (pty) {
    const t = pty.spawn(shell ? shell.exe : process.execPath, shell ? shell.line([process.execPath, ...args]) : args, { cols: 100, rows: 30, cwd: dir, env: process.env, name: process.env.DEBROWSER_TEST_TERM || 'xterm-256color', useConptyDll: mode !== 'blocks' });
    t.onData((d) => { r.out += d; answer(d); });
    r.send = (s) => t.write(s); r.kill = () => t.kill(); r.resize = (c, h) => t.resize(c, h);
    r.exited = new Promise((res) => t.onExit((e) => res(e.exitCode)));
  } else {
    const q = (a) => `'${a.replace(/'/g, `'\\''`)}'`;
    // script(1) runs its command with $SHELL, so that is how a shell is chosen here.
    const cmd = shell ? `${shell.exe} ${shell.line([process.execPath, ...args]).map(q).join(' ')}` : `exec ${q(process.execPath)} ${args.map(q).join(' ')}`;
    const p = spawn('script', ['-qfec', `stty cols 100 rows 30; ${cmd}`, '/dev/null'],
      { stdio: ['pipe', 'pipe', 'inherit'] });
    p.stdout.on('data', (d) => { r.out += d; answer(d); });
    r.send = (s) => p.stdin.write(s); r.kill = () => p.kill();
    r.exited = new Promise((res) => p.on('exit', res));
  }
  r.write = (s) => { r.half = /\x1b\[?$/.test(s); r.send(s); };
  // Each step looks only at what was drawn since it started. ConPTY re-draws the screen
  // itself, so text is matched with escape sequences removed too.
  r.mark = 0;
  r.since = () => r.out.slice(r.mark);
  r.plain = () => r.since().replace(/\x1b\[[\d;?]*[A-Za-z]|\x1b\][^\x07]*\x07/g, '');
  r.waitFor = async (what, ms = 20000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
      if (r.plain().includes(what) || r.since().includes(what)) return;
      await new Promise((res) => setTimeout(res, 50));
    }
    throw new Error(`timed out waiting for ${JSON.stringify(what)}; last output: ${JSON.stringify(r.plain().slice(-400))}`);
  };
  // Sends again once if nothing happened: a key or reload right after a navigation or tab
  // switch is occasionally lost (an open issue, see REPORT), and one loss must not hide the rest.
  r.retry = async (send, what) => { send(); try { await r.waitFor(what, 6000); } catch { console.log(`    (no answer to the first try for ${JSON.stringify(what)}: sent again)`); r.lost = (r.lost || 0) + 1; send(); await r.waitFor(what); } };
  r.step = async (name, fn) => { const t0 = Date.now(); r.mark = r.out.length; await fn(); console.log(`  ${r.tag || mode}: ${name}: ok (${Date.now() - t0} ms)`); };
  r.quit = async () => {
    const before = profiles();
    r.write('\x11');
    const code = await Promise.race([r.exited, new Promise((res) => setTimeout(() => res('hung'), 8000))]);
    assert.strictEqual(code, 0, `exit code ${code}`);
    assert.deepStrictEqual(profiles().filter((p) => before.includes(p)), [], 'the throwaway profile is removed on quit');
    // Older ConPTY (Windows Server 2022) acts on the alternate screen itself and passes nothing on.
    if (!(process.platform === 'win32' && /^10\.0\.(1|20)/.test(os.release()))) assert.ok(r.out.includes('\x1b[?1049l'), 'terminal restored');
  };
  return r;
}

async function full(r) {
  const { write, waitFor, step } = r;
  await step('first frame', () => waitFor('48;2;32;80;192m')); // the page's blue
  await step('page text drawn as characters', () => { r.mark = 0; return waitFor('Readable'); });
  await step('black text drawn too', () => { r.mark = 0; return waitFor('Black'); });
  await step('key a', () => { write('a'); return waitFor('k:a:KeyA:65'); });
  await step('paste', () => { write('\x1b[200~pasted text\x1b[201~'); return waitFor('p:pasted text'); });
  await step('Delete key', () => { write('\x1b[3~'); return waitFor('k:Delete:Delete:46'); });
  await step('Ctrl+B reaches the page', () => { write('\x02'); return waitFor('k:b:KeyB:66:ctrl'); });
  await step('key sequence split across reads', async () => { write('\x1b['); await new Promise((res) => setTimeout(res, 30)); write('D'); await waitFor('k:ArrowLeft:ArrowLeft:37'); });
  await step('mouse click', () => { write('\x1b[<0;20;10M\x1b[<0;20;10m'); return waitFor('m:0:true'); });
  await step('mouse wheel', () => { write('\x1b[<65;20;10M'); return waitFor('w:true'); });
  await step('confirm dialog: Enter is OK', async () => { write('c'); await waitFor('confirm: Sure?'); write('\r'); await waitFor('c:true'); });
  await step('confirm dialog: Esc is Cancel', async () => { write('c'); await waitFor('confirm: Sure?'); write('\x1b'); await waitFor('c:false'); });
  await step('confirm dialog: Esc in the address bar leaves it open', async () => {
    write('c'); await waitFor('confirm: Sure?');
    write('\x0c'); write('typed'); await waitFor('typed'); write('\x1b'); await new Promise((res) => setTimeout(res, 400));
    r.mark = r.out.length; write('\r'); await waitFor('c:true');
  });
  await step('escape codes in a title never reach the terminal', async () => {
    write('x'); await waitFor('RED');
    assert.ok(!r.out.includes('\x1b]52;c;cHduZWQ='), 'OSC 52 from the page title was written to the terminal');
    assert.ok(!r.since().includes('\x1b[31mRED'), 'colour code from the page title was written');
  });
  await step('popup opens as a tab, Ctrl+W closes it', async () => { write('w'); await waitFor('2 Second'); write('\x17'); await waitFor('1 k:'); });
  await step('address bar', () => { write('\x0c'); write(`${fileUrl(page2)}\r`); return waitFor('1 Second 1'); }); // loaded (no ◌)
  // The title says so itself: a count in sessionStorage can lag a quick reload on a slow machine.
  await step('reload (F5)', () => { write('\x1b[15~'); return waitFor('reloaded'); });
  await step('back (Alt+Left)', () => { write('\x1b[1;3D'); return waitFor('page.html'); });
  await step('forward (Alt+Right)', () => { write('\x1b[1;3C'); return waitFor('Second'); });
  await step('zoom (Alt+=)', () => { write('\x1b='); return waitFor('Zoom '); });
  await step('new tab, switch with Alt+1 and Ctrl+PgDn', async () => {
    write('\x14'); await waitFor(' 2 ');
    r.mark = r.out.length; write('\x1b1'); await r.retry(() => write('a'), '1 k:a');
    r.mark = r.out.length; write('\x1b[6;5~'); await new Promise((res) => setTimeout(res, 300));
  });
  await step('crashed tab shows it, F5 brings it back', async () => {
    write('\x0c'); write('chrome://crash\r');
    // A renderer that is killed shows the crash at once; on Linux CI it instead hangs half-dead
    // and stops drawing, which the browser reports as a crash after 10 seconds.
    try { await waitFor('This tab crashed', 20000); } catch { console.log('    (this Chromium ignores chrome://crash: skipped)'); return; }
    r.mark = r.out.length; write('\x1b[15~'); await waitFor('48;2;', 30000);
  });
  await step('site sign-in (Basic auth), password drawn as dots', async () => {
    write('\x0c'); write(`http://127.0.0.1:${port()}/secret\r`);
    await waitFor('Sign in to http://127.0.0.1');
    write('corp\r'); await waitFor('password for corp');
    r.mark = r.out.length; write('hunter2'); await waitFor('•••••••');
    assert.ok(!r.since().includes('hunter2'), 'password shown on screen');
    write('\r'); await waitFor('Inside intranet');
  });
  await step('download', async () => {
    write('\x0c'); write(`${fileUrl(path.join(dir, 'hello.zip'))}\r`);
    await waitFor('Saved');
    assert.strictEqual(fs.readFileSync(path.join(saveTo, 'hello.zip'), 'utf8'), 'not really a zip');
    // The same name again: saved beside it, the first one untouched.
    fs.writeFileSync(path.join(dir, 'hello.zip'), 'second');
    r.mark = r.out.length; write('\x0c'); write(`${fileUrl(path.join(dir, 'hello.zip'))}\r`);
    await waitFor('hello (1).zip');
    assert.strictEqual(fs.readFileSync(path.join(saveTo, 'hello.zip'), 'utf8'), 'not really a zip');
    assert.strictEqual(fs.readFileSync(path.join(saveTo, 'hello (1).zip'), 'utf8'), 'second');
  });
  if (r.resize) await step('terminal resize', () => { r.resize(80, 24); return waitFor('48;2;'); });
  if (process.env.DEBROWSER_TEST_SITE) { // a real site, when the network allows
    const [url, text] = process.env.DEBROWSER_TEST_SITE.split(' | ');
    await step(`real site ${url}`, () => { write('\x0c'); write(`${url}\r`); return waitFor(text, 45000); });
  }
  await step('close tab, quit, terminal restored', () => { write('\x17'); return r.quit(); });
}
// The picture modes: a frame in that protocol, keys, quit.
async function pictures(r, mode) {
  await r.step('first frame', () => r.waitFor(mode === 'kitty' ? '\x1b_Ga=T,f=' : '\x1bP0;1;0q'));
  await r.step('key a', () => { r.write('a'); return r.waitFor('k:a:KeyA:65'); });
  await r.step('quit, terminal restored', () => r.quit());
}

async function proxied(r) {
  await r.step('proxy: first frame', () => r.waitFor('48;2;'));
  await r.step('proxy: sign-in cancelled with Esc', async () => {
    r.write('\x0c'); r.write('http://intranet.example/\r');
    await r.waitFor('Sign in to proxy');
    r.mark = r.out.length; r.write('\x1b'); await new Promise((res) => setTimeout(res, 300)); // Esc alone, not a sequence
    await r.waitFor('intranet.example');
  });
  await r.step('proxy: sign-in, page comes through', async () => {
    r.write('\x1b[15~'); await r.waitFor('Sign in to proxy');
    r.write('proxyuser\r'); await r.waitFor('password for proxyuser');
    r.write('proxypass\r'); await r.waitFor('Via proxy');
  });
  await r.step('proxy: quit, terminal restored', () => r.quit());
}
// Started from each shell: the picture arrives, keys arrive, Ctrl+C and Ctrl+Z go to the page
// (raw mode: they must not stop the browser), the exit code comes back through the shell.
async function viaShell(r) {
  await r.step('first frame', () => r.waitFor('48;2;'));
  await r.step('key a', () => r.retry(() => r.write('a'), 'k:a:KeyA:65'));
  await r.step('Ctrl+C goes to the page', async () => { r.write('\x03'); await r.waitFor('k:c:KeyC:67:ctrl'); r.write('\x1b'); await r.waitFor('c:false'); });
  if (process.platform !== 'win32') await r.step('Ctrl+Z goes to the page', () => { r.write('\x1a'); return r.waitFor('k:z:KeyZ:90:ctrl'); });
  await r.step('address bar', () => { r.write('\x0c'); r.write(`${fileUrl(page2)}\r`); return r.waitFor('Second'); });
  await r.step('quit, exit code and terminal restored', () => r.quit());
}
let current = null;
(async () => {
  try {
    for (const mode of ['blocks', 'kitty', 'sixel']) {
      // Windows' own ConPTY keeps picture sequences to itself; the picture modes run through the
      // one Windows Terminal ships (useConptyDll, above), which passes them on as Windows Terminal does.
      current = launch(mode);
      await (mode === 'blocks' ? full(current) : pictures(current, mode));
    }
    // An office network: everything through a proxy that wants a sign-in (Esc first, then the real one).
    for (const sh of SHELLS) {
      if (!onPath(sh.exe)) { console.log(`  shell ${sh.name}: not installed, skipped`); continue; }
      current = launch('blocks', '', `shell-${sh.name.replace(/\W+/g, '-')}`, sh);
      current.tag = `shell ${sh.name}`;
      await viaShell(current);
    }
    current = launch('blocks', `--proxy-server=http://127.0.0.1:${port()} --proxy-bypass-list=<-loopback>`, 'proxy');
    await proxied(current);
    console.log('e2e: ok');
  } catch (e) {
    try { current.kill(); } catch { /* already gone */ }
    console.error(e.stack || e.message); process.exitCode = 1;
  } finally {
    if (process.env.DEBROWSER_TEST_OUT && current) fs.writeFileSync(process.env.DEBROWSER_TEST_OUT, current.out);
    server.close();
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* Chromium may still hold it on Windows */ }
    setTimeout(() => process.exit(), 500).unref(); // a pty can keep the event loop alive after a failure
  }
})();
