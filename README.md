# Debrowser

> [!IMPORTANT]
> **Windows 11: if Smart App Control blocks the installer or uninstaller, run it again a minute later.**
> Debrowser is not code-signed yet, so Windows checks each new file with Microsoft first, and the first
> run can be blocked while that check finishes. If SmartScreen says "Windows protected your PC" instead,
> choose More info → Run anyway. [Why the builds are unsigned](#code-signing-policy)

![Debrowser in its default design, Ledger, on a new tab](docs/screenshots/hero.png)

A web browser built around one idea: **a tab should hold the least memory and
CPU it can get away with, and you should never be able to tell.** Built on
Chromium 156 (through Electron 45), so real websites work. The current release
is **2.6.3**; see [what's new](CHANGELOG.md).

- **Tabs that cost almost nothing in the background:** they sleep when you
  leave them, on a schedule you choose, and wake as you come back.
- **A task manager and memory meter** that show what each tab really costs.
- **Ads, trackers, fingerprinting scripts and dangerous sites blocked** by the
  browser itself, with third-party cookies kept off other sites.
- **Private windows through Tor**, with nothing kept after they close.
- **Chrome and Firefox extensions**, beside the address bar, each with its own
  page of settings as in Chrome, and a developer mode.
- **Install any site as an app**, in its own window with a Start menu or
  applications-menu shortcut.
- **Sync between your computers** through a folder you already sync, encrypted
  with a passphrase you choose.
- **Passwords, passkeys, addresses and cards**, filled only when you choose.
- **Search suggestions as you type** from your search engine, never sent from
  private windows, and sign-in pop-ups (Google, Microsoft, Apple) in a window of
  their own, as in Chrome.
- **Translate a page or a selection**, and **dark versions of light websites**.
- **Import from other browsers**, Safari included on macOS, and bring your
  open tabs over from Zen, Firefox or Floorp.
- **Spaces, split view, reader view and a command bar (Ctrl+K).**
- **Battery mode** that puts background tabs in your system's efficiency mode.
- **Five designs** (Ledger, Paper, Grid, Legacy and the quieter Calm), light
  and dark, with Release Notes laid out to match after every update.

## This branch: research-build

This is the branch where new work is tried before it reaches
[`claude/master-build`](https://github.com/Amoguslittleahhh/Debrowser/tree/claude/master-build)
and a release. It has everything master has, plus the following, which are
**not ready** and may change or go:

- **Faster ad blocking, in Rust (Labs, not ready).** Settings → Labs → Faster
  ad blocking checks each request with Brave's adblock-rust instead of
  Ghostery's engine. The engine (`native/adblock`) is not built by the release
  workflow yet, so downloaded builds say they were built without it. To try it
  from source: `npm run build:adblock` (needs Rust), then turn the setting on.
- **Tab groups (Labs, beta).** Settings → Labs → Tab groups: right-click a tab
  to start a group; a folded group goes to sleep. Also in releases, still off by
  default.
- **A small window for links from other apps (Labs, beta).** Links opened from
  other apps open in a small window instead of a tab. Also in releases, still
  off by default.
- **Memory experiments** (`experiments/`) and a Windows layout probe
  (`tools/band-probe.mjs`): measuring tools, never shipped in the app.

Beta releases, when there are any, are offered only to the Beta update channel
(Settings → Updates).

## Download

**[Download Debrowser](https://amoguslittleahhh.github.io/Debrowser/download.html)** - the page works out which file your computer needs.

Or pick it yourself from [the latest release](https://github.com/Amoguslittleahhh/Debrowser/releases/latest):

| | Download | Then |
|---|---|---|
| **Windows** | `Debrowser-Windows-Setup.exe` | Run it. It installs for you alone and opens Debrowser. |
| **macOS** | `Debrowser-macOS-arm64.dmg` (Apple silicon) or `Debrowser-macOS-x64.dmg` (Intel) | Drag Debrowser into Applications. The first launch needs System Settings → Privacy & Security → **Open Anyway**. |
| **Ubuntu, Debian, Mint** | `Debrowser-Linux.deb` | Open it to install it in your software centre, or `sudo apt install ./Debrowser-Linux.deb` |
| **Fedora, RHEL, openSUSE** | `Debrowser-Linux.rpm` | Open it to install it in your software centre, or `sudo dnf install ./Debrowser-Linux.rpm` (`sudo zypper install` on openSUSE) |
| **Any other Linux** | `Debrowser-Linux.AppImage` | `chmod +x` and run. It offers to add itself to your apps. |

**On Linux, from a terminal** - Ubuntu, Debian, Mint, Fedora, openSUSE, Arch, Manjaro and the rest:

```sh
curl -fsSL https://amoguslittleahhh.github.io/Debrowser/install.sh | sh
```

It installs the right package for your system (on Arch, a `debrowser-bin` package built with makepkg), checks it against the release first, and updates it when run again.

**In a terminal** - on Linux, macOS and Windows, and on Linux even over SSH or with no desktop at all - `debrowser --terminal` opens it inside the terminal: pages drawn in coloured blocks with their words as real text, in tabs, with find on the page, the keyboard and the mouse working as on a screen. See [In a terminal](docs/GUIDE.md#in-a-terminal).

The release's other files are for updates and package managers.

## Code signing policy

Free code signing provided by [SignPath.io](https://signpath.io), certificate
by [SignPath Foundation](https://signpath.org), once signing is switched on;
until then the Windows builds are unsigned and the macOS builds are not
notarized, which is what the warnings above are about.

- **What is signed:** only the Windows installer that
  `.github/workflows/release.yml` builds from this repository on GitHub's runners.
- **Committers and reviewers:** [Amoguslittleahhh](https://github.com/amoguslittleahhh)
  (owner). Changes from anyone else arrive as reviewed pull requests.
- **Approvers:** [Amoguslittleahhh](https://github.com/amoguslittleahhh), by hand, for each release.
- **Privacy:** Debrowser sends nothing about you or your browsing anywhere by
  itself. On its own it only fetches updates (turn them off in Settings), the
  blocking lists, and secure DNS from the provider you choose. Private windows
  connect through Tor. Crash reports are never sent automatically.

## Running from source

```bash
npm install
npm start          # run it
npm run smoke      # the end-to-end test suite, against real pages
```

Needs Node 22.13 or later, on Windows, macOS or Linux.

## More

- **[Privacy](docs/PRIVACY.md):** every connection the browser makes by itself,
  what it carries, and how to turn it off.
- **[The full guide](docs/GUIDE.md):** using it, keyboard shortcuts, private
  windows, profiles, how it keeps tabs cheap, measurements, and limits worth knowing.
- [What's new](CHANGELOG.md) · [Architecture](docs/ARCHITECTURE.md) ·
  [Contributing](.github/CONTRIBUTING.md) · [Security](.github/SECURITY.md) · [Roadmap](docs/ROADMAP.md)
- Open source under the [MIT licence](LICENSE). Bundled components (Chromium,
  Electron, Tor, Readability, the Ghostery engine, the filter lists and the
  IBM Plex Sans typeface) keep their own licences.
