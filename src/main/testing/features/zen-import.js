'use strict';

/**
 * Importing a Zen profile from Settings brings its setup, not just its data:
 * each space becomes a space (matched by name, so importing twice adds
 * nothing), a space with its own cookies keeps them apart, Essentials are
 * pinned in Home, and a pinned tab opens on the page it was pinned on.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const pages = require('../../pages');

/** A `.jsonlz4` file: one literal-only LZ4 sequence, which is valid LZ4. */
function mozLz4(value) {
  const json = Buffer.from(JSON.stringify(value));
  const ext = []; { let n = json.length - 15; while (n >= 255) { ext.push(255); n -= 255; } ext.push(n); }
  const size = Buffer.alloc(4); size.writeUInt32LE(json.length);
  return Buffer.concat([Buffer.from('mozLz40\0', 'latin1'), size, Buffer.from([0xf0, ...ext]), json]);
}

module.exports = async function zenImport(t) {
  const { check, waitFor, inTime, tabs, spaces, prefs, getExtensions } = t;
  if (process.platform !== 'linux' || !spaces) return; // the stand-in home is Linux's ~/.zen
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'debrowser-zen-test-'));
  const profile = path.join(tmp, '.zen', 'abc.Default');
  fs.mkdirSync(profile, { recursive: true });
  const db = new DatabaseSync(path.join(profile, 'places.sqlite'));
  db.exec(`CREATE TABLE moz_places (id INTEGER PRIMARY KEY, url TEXT, title TEXT, visit_count INT, hidden INT, last_visit_date INT);
           CREATE TABLE moz_bookmarks (id INTEGER PRIMARY KEY, type INT, fk INT, parent INT, title TEXT, dateAdded INT)`);
  db.close();
  fs.writeFileSync(path.join(profile, 'zen-sessions.jsonlz4'), mozLz4({
    spaces: [{ uuid: '{w1}', name: 'Zen Test Work', containerTabId: 1 }, { uuid: '{w2}', name: 'Home' }],
    tabs: [
      { entries: [{ url: 'https://essential.zen.example/', title: 'Mail' }], index: 1, pinned: true, zenEssential: true, zenWorkspace: '{w1}' },
      { entries: [{ url: 'https://pinned.zen.example/later' }], index: 1, pinned: true, zenWorkspace: '{w1}',
        _zenPinnedInitialState: { entry: { url: 'https://pinned.zen.example/', title: 'Pinned' } } },
      { entries: [{ url: 'https://open.zen.example/', title: 'Open' }], index: 1, zenWorkspace: '{w2}' }] }));

  // One extension of its own, one turned off: only the first is added.
  const xpi = path.join(tmp, 'xpi');
  fs.mkdirSync(path.join(profile, 'extensions'));
  fs.mkdirSync(xpi);
  fs.writeFileSync(path.join(xpi, 'manifest.json'), JSON.stringify({ manifest_version: 2, name: 'Zen Test Extension', version: '1.0',
    browser_specific_settings: { gecko: { id: 'zen-test@debrowser.example' } } }));
  require('child_process').execFileSync('zip', ['-q', path.join(profile, 'extensions', 'zen-test@debrowser.example.xpi'), 'manifest.json'], { cwd: xpi });
  fs.copyFileSync(path.join(profile, 'extensions', 'zen-test@debrowser.example.xpi'), path.join(profile, 'extensions', 'off@debrowser.example.xpi'));
  fs.writeFileSync(path.join(profile, 'extensions.json'), JSON.stringify({ addons: [
    { id: 'zen-test@debrowser.example', type: 'extension', location: 'app-profile', active: true, defaultLocale: { name: 'Zen Test Extension' } },
    { id: 'off@debrowser.example', type: 'extension', location: 'app-profile', active: false, userDisabled: true }] }));
  const extensionsWas = prefs.get('extensions');
  const ext = getExtensions();
  const ourExtension = () => (ext ? ext.list().filter((e) => e.name === 'Zen Test Extension') : []);

  const settings = tabs.create({ url: pages.SETTINGS_URL, activate: true, realise: true });
  const js = (code) => inTime(settings.wc.executeJavaScript(code), 8000, null);
  const realHome = process.env.HOME;
  const ours = () => tabs.all().filter((x) => /zen\.example/.test(x.url));
  let first = null;
  let again = null;
  try {
    await waitFor(() => settings.isLive && !settings.loading, { timeoutMs: 10_000 });
    process.env.HOME = tmp;
    const file = JSON.stringify(path.join(profile, 'places.sqlite'));
    prefs.set('extensions', true);
    first = await js(`window.debrowser.request('import-from-profile', { path: ${file}, withTabs: true, withExtensions: true })`);
    const made = ours().map((x) => ({ url: x.url, pinned: x.pinned, spaceId: x.spaceId }));
    const added = ourExtension().length;
    again = await js(`window.debrowser.request('import-from-profile', { path: ${file}, withTabs: true, withExtensions: true })`);
    const work = spaces.list.find((s) => s.name === 'Zen Test Work');
    const at = (url) => made.find((x) => x.url === url) || {};
    check('Zen: its spaces, Essentials and pinned tabs come over, and importing again adds nothing',
      first?.ok && first.opened === 3 && again?.ok && again.opened === 0 && ours().length === 3 &&
        work && work.container === true && spaces.list.filter((s) => s.name === 'Home').length === 1 &&
        at('https://essential.zen.example/').pinned && at('https://essential.zen.example/').spaceId === 'home' &&
        at('https://pinned.zen.example/').pinned && at('https://pinned.zen.example/').spaceId === work.id &&
        !at('https://open.zen.example/').pinned && at('https://open.zen.example/').spaceId === 'home',
      JSON.stringify({ first, again, made, spaces: spaces.list.map((s) => s.name) }));
    check('Zen: its turned-on extensions are added from the profile, once',
      !ext || (first?.extensionsAdded === 1 && added === 1 && again?.extensionsAdded === 0 && ourExtension().length === 1),
      JSON.stringify({ first: first?.extensionsAdded, again: again?.extensionsAdded, added, now: ourExtension().length }));
  } finally {
    if (realHome === undefined) delete process.env.HOME; else process.env.HOME = realHome;
    for (const x of ours()) tabs.close(x.id);
    for (const e of ourExtension()) ext.remove(e.id);
    prefs.set('extensions', extensionsWas);
    const work = spaces.list.find((s) => s.name === 'Zen Test Work');
    if (work) spaces.remove(work.id);
    tabs.close(settings.id);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
};
