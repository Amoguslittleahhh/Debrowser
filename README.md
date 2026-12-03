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
is **2.7.0**; see [what's new](CHANGELOG.md).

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

**With no desktop at all** - over SSH, on a server, on the console - `debrowser --terminal` opens it inside the terminal: pages drawn in coloured blocks with their words as real text, in tabs, with find on the page, the keyboard and the mouse working as on a screen. See [Debrowser in a terminal](#debrowser-in-a-terminal) below.

The release's other files are for updates and package managers.

## Debrowser in a terminal

There are two ways to use Debrowser inside a terminal. Both run a real, current Chromium, so sites, scripts, sign-ins and video work as they do on a desktop; only the drawing is different.

| | Built in: `debrowser --terminal` | Standalone: `debrowser-tui` |
|---|---|---|
| Needs | Debrowser installed (Linux) | Node 22 and a Chromium. No Debrowser app |
| Draws pages as | coloured half blocks, words as real text | real pixels (kitty graphics or sixel), or quarter blocks with words as real text |
| Where the code is | this branch, `src/terminal/` | the `claude/headless-debrowser` branch, `terminal/` (not in a release yet) |
| Systems | Linux | Windows, macOS and Linux |

### How it works

**Built in.** `debrowser --terminal` starts the same Electron engine as the desktop browser, but on Chromium's headless platform, so no display is needed (the process restarts itself with `--ozone-platform=headless` before anything else loads). Each page is rendered off-screen at the terminal's size and turned into character cells: the picture as coloured half blocks, two pixels to a character, and the page's words laid over it as real characters, so they read sharply and can be copied. It keeps its own profile (`Debrowser/Terminal` in the config folder), so it can run while the desktop browser is open, and Chromium's log goes to `terminal.log` there rather than over the page. Pages get only clipboard writing and fullscreen without asking, because there is no one to ask.

**Standalone.** `debrowser-tui` is a single Node script with no dependencies. It starts `chrome-headless-shell` (or another Chromium) and talks to it over the DevTools protocol through a pipe, so no port is opened. Chromium renders only when asked (begin-frame control): up to 15 times a second while something changes, 4 times a second otherwise, and background tabs not at all. Each changed frame is drawn the best way the terminal allows:

| Terminal | How it draws |
|---|---|
| kitty, WezTerm, Ghostty | kitty graphics: real pixels, rendered at 1920x1080 or more and scaled into the window |
| Windows Terminal 1.22 or newer, foot, mlterm, xterm started with `-ti vt340` | sixel: real pixels, 252 colours |
| Any other terminal, and anything inside tmux | quarter blocks, with the page's text drawn as real characters from Chromium's layout |

Row 1 is the tabs, row 2 the address bar, the last row the status line.

### Install and run

**Built in** (Linux): install Debrowser from [Download](#download), then

```sh
debrowser --terminal example.com
```

**Standalone, without the Debrowser app.** There is no package or release for it yet: it runs from the `claude/headless-debrowser` branch. Install [Node 22](https://nodejs.org) or newer, then:

```sh
git clone --depth 1 -b claude/headless-debrowser https://github.com/Amoguslittleahhh/Debrowser
cd Debrowser
npx @puppeteer/browsers install chrome-headless-shell@stable --path ~/.cache/puppeteer   # once
node terminal/debrowser-tui.js wikipedia.org
```

On Windows it runs natively (no WSL) from cmd, Windows PowerShell or PowerShell 7; use `$HOME\.cache\puppeteer` for the path and `node terminal\debrowser-tui.js`. Nothing needs `npm install`: only the `terminal/` folder is used.

It finds `chrome-headless-shell` in the Puppeteer or Playwright caches, then `chromium` or `google-chrome` on the PATH, then an installed Chrome or Edge (Windows) or Chrome, Chromium or Edge in `/Applications` (macOS). `DEBROWSER_CHROME=path` picks one. `chrome-headless-shell` is the lightest: a full Chrome or Edge works, but costs a little more CPU on animated pages because it renders on its own. With no address it opens DuckDuckGo.

Options: `--mode=kitty|sixel|blocks` (normally detected), `--zoom=1.25` (0.25 to 4), `--fps=15` (1 to 60), `--cell=8x16` if the terminal will not report its cell size, `--profile=DIR` to keep cookies and sign-ins (by default a private throwaway profile is used and deleted on quit), `--downloads=DIR` (default: your Downloads folder). `DEBROWSER_CHROME_ARGS` passes extra Chromium flags, for example `--proxy-server=...`.

### Keys

| | Built in | Standalone |
|---|---|---|
| Address bar | `Ctrl+L`, then `Enter` (`Esc` leaves) | `Ctrl+L` or `F6`; starts selected, so just type |
| Back · forward | `Alt+←` · `Alt+→` | `Alt+←` · `Alt+→` |
| Reload | `Ctrl+R` | `F5` or `Ctrl+R` |
| New tab · close tab | `Ctrl+T` · `Ctrl+W` | `Ctrl+T` · `Ctrl+W` |
| Switch tab | `Ctrl+PgUp/PgDn`, `Alt+1`…`Alt+8`, `Alt+9` last, or click | `Ctrl+PgUp/PgDn`, `Alt+1`…`Alt+9`, or click |
| Find on the page | `Ctrl+F` | none |
| Zoom | none | `Alt+=` · `Alt+-` · `Alt+0` |
| Quit | `Ctrl+Q` | `Ctrl+Q` |

Every other key goes to the page with its real `key`, `code` and `keyCode`, so site shortcuts, games and `Ctrl+C` inside a page work. The mouse clicks, drags, hovers and scrolls in any terminal with SGR mouse reporting (almost all of them; the Linux console needs `gpm`). Pasting types the text into the page. Typing words that are not an address searches DuckDuckGo.

### What to expect

- **Picture quality.** In kitty, WezTerm, Ghostty and Windows Terminal 1.22+ pages look like pages: real pixels, readable at small font sizes (smaller fonts give more pixels). In block mode the layout and colours are right but images are rough, and text is one character per cell, so proportional text can crowd and clipped text can show through. The built-in mode always uses blocks; colour follows the terminal (`COLORTERM=truecolor` for millions, 256 otherwise, 16 on the Linux console; `DEBROWSER_TERMINAL_COLORS` overrides it).
- **Windows.** The standalone browser is tested on Windows Server 2022 and 2025 through ConPTY, the layer Windows Terminal uses, with chrome-headless-shell and with Edge. Use WezTerm (kitty graphics) or Windows Terminal 1.22+ (sixel) for pixels; older consoles get blocks. ConPTY hides picture sequences from automated tests, so kitty and sixel output on Windows is unit-tested rather than checked end to end.
- **Tested on** Windows Server 2022/2025, Ubuntu 22.04 and 26.04, Rocky Linux 9 and macOS, from cmd, PowerShell, sh, bash, dash, zsh, ksh and fish, over SSH-style sessions (`TERM=screen`, `vt100`, `LANG=C`) and the Linux console in tmux.
- **Downloads** go to your Downloads folder with progress in the status line, and never replace a file: a taken name gets " (1)".
- **Dialogs.** `alert` shows in the status line; `confirm`, `prompt` and "leave this page?" wait for `Enter` (OK) or `Esc` (Cancel). Sites and proxies that ask for a user name and password ask in the address bar (password shown as dots).
- **Not supported:** file pickers, printing and permission prompts. Background tabs do not draw, so animations there pause until you switch back. kitty graphics inside tmux fall back to blocks.
- **Proxies.** From `HTTPS_PROXY`/`HTTP_PROXY` on Linux and from system settings on Windows and macOS. Behind TLS inspection, the company's root certificate must be trusted the way Chrome trusts it.
- **Safety.** Titles, addresses, dialog text and download names are cleaned of control characters before drawing, so a page cannot send escape codes to your terminal. Sites keep their Content Security Policy.

### Performance

Measured on Linux with the standalone browser, whole process tree, 1400x812 page area:

| | Still page | Animated page | Full-width video |
|---|---|---|---|
| kitty graphics | 0.7% CPU, 206 MB | 34% CPU, 272 MB | 41% CPU, 219 MB |
| sixel | 0.9% CPU | 73% CPU, 330 MB | about 75% CPU, 247 MB |
| quarter blocks | 0.8% CPU | 11% CPU, 261 MB | 24% CPU, 218 MB |

About 200 MB on a still page is Chromium's own floor. kitty mode in a window smaller than 1080p renders at up to 4x the window's pixels to stay sharp, which costs nothing on a still page but 2 to 2.7 cores while a page animates; `--fps=8` or `--mode=blocks` lowers it. Sixel is encoded in JavaScript, so it is the heaviest mode for video.

**Low-end machines.** The full feature test passes inside hard limits, with no out-of-memory kills:

| Limit | First frame | Key to screen | Peak memory |
|---|---|---|---|
| 4 cores, no limit | 1.1 s | about 50 ms | about 190 MB |
| 1 core at 50%, 1 GB RAM | 1.6 s (9 s on a cold disk) | about 550 ms | about 370 MB |
| 1 core at 25%, 512 MB RAM | 2.4 to 2.7 s | about 450 ms | about 165 MB |

On a slow machine, block mode and a lower `--fps` are the lightest choice.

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
