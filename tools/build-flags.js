#!/usr/bin/env node
'use strict';

/**
 * Build the circuit panel's flags: src/renderer/flags.png, one sprite of every
 * country's flag at 40x30 (20x15 drawn, sharp at 2x), and flags.js, the
 * two-letter codes in sprite order. From the flag-icons package (MIT):
 *
 *     npm pack flag-icons && tar xzf flag-icons-*.tgz
 *     node tools/build-flags.js package/flags/4x3
 *
 * A sprite and not the SVGs: 2.7 MB of SVG, much of it coats of arms nobody
 * can see at 20 pixels, against ~150 KB here. Not emoji flags: Windows draws
 * those as two letters.
 */

const fs = require('fs');
const path = require('path');
/* global document */ // in the page
const { chromium } = require('playwright');

const W = 40;
const H = 30;
const COLS = 16;

(async () => {
  const dir = process.argv[2];
  if (!dir) throw new Error('usage: node tools/build-flags.js <flag-icons>/flags/4x3');
  const codes = fs.readdirSync(dir).map((f) => f.replace(/\.svg$/, '')).filter((c) => /^[a-z]{2}$/.test(c)).sort();
  const rows = Math.ceil(codes.length / COLS);
  const cells = codes.map((c, i) =>
    `<img src="data:image/svg+xml;base64,${fs.readFileSync(path.join(dir, `${c}.svg`)).toString('base64')}"
      style="position:absolute;left:${(i % COLS) * W}px;top:${Math.floor(i / COLS) * H}px;width:${W}px;height:${H}px">`).join('');
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: COLS * W, height: rows * H } });
  await page.setContent(`<body style="margin:0;background:transparent">${cells}</body>`);
  await page.waitForFunction(() => [...document.images].every((i) => i.complete));
  const out = path.join(__dirname, '..', 'src', 'renderer');
  await page.screenshot({ path: path.join(out, 'flags.png'), omitBackground: true });
  fs.writeFileSync(path.join(out, 'flags.js'), `'use strict';\n\n/** Built by tools/build-flags.js: where each country is in flags.png. */\n// eslint-disable-next-line no-unused-vars\nconst FLAGS = ${JSON.stringify({ w: W, h: H, cols: COLS, codes: codes.map((c) => c.toUpperCase()).join(' ') })};\n`);
  await browser.close();
  console.log(`${codes.length} flags`);
})().catch((err) => { console.error(err); process.exit(1); });
