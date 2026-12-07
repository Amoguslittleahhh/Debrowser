# Debrowser: research-build

> [!WARNING]
> **This is the testing branch, not the released browser.** Work here is tried
> out before it reaches
> [`claude/master-build`](https://github.com/Amoguslittleahhh/Debrowser/tree/claude/master-build)
> and a release. Some of it is alpha or beta, may change or be dropped, and is
> not in any download. For Debrowser itself, what it does, and where to get
> it, see [master-build's README](https://github.com/Amoguslittleahhh/Debrowser/tree/claude/master-build#readme)
> or [the latest release](https://github.com/Amoguslittleahhh/Debrowser/releases/latest).

This branch has everything master-build has, plus the work below.

## Not released yet

### Faster ad blocking, in Rust (Labs, alpha)

Settings → Labs → Faster ad blocking checks each request with Brave's
open-source engine, adblock-rust (`native/adblock`), instead of Ghostery's.
It is about twice as fast per request with less memory churn while pages
load, and uses about 7 MB more at rest, because Ghostery still handles element
hiding. Rules that would swap in a stand-in script block the script instead,
a site's own content security rules stay in force alongside the filters, and a
followed link is judged by the site it goes to.

This branch's release workflow builds the engine on Windows, macOS and Linux,
and the smoke test checks it. It has only been tried against test rules, not
the real filter lists in daily use. To build it yourself: `npm run
build:adblock` (needs Rust), then turn the setting on.

### Private windows: which relays a tab uses (beta)

Under the padlock in a private window, the site panel shows the Tor circuit
the site uses, as Tor Browser does: this browser, then the guard (or bridge),
middle and exit relays with flag, country and address, then the site, and
"New circuit for this site". Each relay's country comes from the GeoIP
database Tor itself ships (`src/main/incognito/geoip.js`), so no relay address
leaves your computer to be looked up. "New circuit" and moving a tab to
another site close the old circuit first, and decoy loads wait for their own
circuit. Also on `claude/master-build`, not yet in a release.

### Tab groups and a small window for links (Labs, beta)

Settings → Labs → Tab groups: right-click a tab to start a group; a folded
group goes to sleep. Settings → Labs → A small window for links from other apps: links opened
from other apps open in a small window instead of a tab. Both are also in
releases, still off by default.

## Testing tools here only

- **Appearance matrix** (`experiments/appearance-matrix.mjs`,
  `.github/workflows/appearance-matrix.yml`): walks every Settings →
  Appearance combination and checks every surface for unreadable text and
  layout problems.
- **Private-window matrices** (`test/private-matrix.js`,
  `test/private-settings-combos.js`): the leak test under every runtime
  combination, and every combination of private-window settings.
- **Memory experiments** (`experiments/`) and a Windows layout probe
  (`experiments/band-probe.mjs`): measuring tools, never shipped in the app and
  never moved to master-build.

## Running from source

```bash
npm install
npm run build:memtrim   # before the smoke test, or two memory checks fail
npm start               # run it
npm run smoke           # the end-to-end test suite, against real pages
npm run build:adblock   # optional: the Rust engine (needs Rust)
```

Needs Node 22.13 or later, on Windows, macOS or Linux. The private-window leak
test is `node test/incognito-leak.js` (add `--kill-switch` after `npm run
build:netns`).

## More

- [What's new](CHANGELOG.md): the `Unreleased` section lists what the next
  release will carry, and `In Labs` what is still being tried.
- [The full guide](docs/GUIDE.md) · [Privacy](docs/PRIVACY.md) ·
  [Architecture](docs/ARCHITECTURE.md) · [Contributing](.github/CONTRIBUTING.md) ·
  [Security](.github/SECURITY.md) · [Roadmap](docs/ROADMAP.md)
- Open source under the [MIT licence](LICENSE). Bundled components keep their
  own licences.
