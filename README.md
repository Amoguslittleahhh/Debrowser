# Debrowser in a terminal

There are two ways to use Debrowser inside a terminal. Both run a real, current Chromium, so sites, scripts, sign-ins and video work as they do on a desktop; only the drawing is different.

| | Built in: `debrowser --terminal` | Standalone: `terminal-debrowser` |
|---|---|---|
| Needs | Debrowser installed | Node 22 and a Chromium. No Debrowser app |
| Draws pages as | real pixels (kitty graphics or sixel) where the terminal shows them, otherwise coloured half blocks with words as real text | real pixels (kitty graphics or sixel), or quarter blocks with words as real text |
| Where to get it | Debrowser 3.0.0 or newer ([latest release](https://github.com/Amoguslittleahhh/Debrowser/releases/latest)) | [npm](https://www.npmjs.com/package/terminal-debrowser) (0.2.0); code in `terminal/` on this branch |
| Systems | Windows, macOS and Linux | Windows, macOS and Linux |

## How it works

**Built in.** `debrowser --terminal` starts the same Electron engine as the desktop browser, drawing into the terminal instead of a window. On Linux no display is needed (the process restarts itself with `--ozone-platform=headless` before anything else loads); on Windows it uses the console that started it. Each page is rendered off-screen at the terminal's size. In kitty, WezTerm, Ghostty and sixel terminals it is shown as a real picture, with the site's own fonts and images (`DEBROWSER_TERMINAL_GRAPHICS=kitty|sixel|blocks` forces a mode). Elsewhere, inside tmux, and in practice on Windows consoles, it is drawn as coloured half blocks with the page's words laid over them as real characters, so they read sharply and can be copied. It keeps its own profile (`Debrowser/Terminal` in the config folder), so it can run while the desktop browser is open, and Chromium's log goes to `terminal.log` there rather than over the page. Pages get only clipboard writing and fullscreen without asking, because there is no one to ask.

**Standalone.** `terminal-debrowser` is a single Node script (`debrowser-tui.js`); its only npm dependency fetches Chromium on first run. It starts `chrome-headless-shell` (or another Chromium) and talks to it over the DevTools protocol through a pipe, so no port is opened. Chromium renders only when asked (begin-frame control): up to 15 times a second while something changes, 4 times a second otherwise, and background tabs not at all. Each changed frame is drawn the best way the terminal allows, and in kitty and sixel only the parts of the picture that changed are sent, so it keeps up over SSH and slow connections:

| Terminal | How it draws |
|---|---|
| kitty, WezTerm, Ghostty | kitty graphics: real pixels, rendered at 1920x1080 or more and scaled into the window |
| Windows Terminal 1.22 or newer, foot, mlterm, xterm started with `-ti vt340` | sixel: real pixels, 252 colours (frames too big for stock xterm are sent as tiles) |
| Any other terminal, and anything inside tmux | quarter blocks, with the page's text drawn as real characters from Chromium's layout |

Row 1 is the tabs, row 2 the address bar, the last row the status line.

## Install and run

**Built in** (Debrowser 3.0.0 or newer, on Windows, macOS and Linux): install Debrowser from [the latest release](https://github.com/Amoguslittleahhh/Debrowser/releases/latest), then

```sh
debrowser --terminal example.com
```

Where the command is: on Linux, `debrowser` as installed. On Windows, `debrowser` in Command Prompt, PowerShell or Windows Terminal; the installer adds a small script to your WindowsApps folder that waits for the browser and gives it the keyboard (starting `Debrowser.exe` itself would not). On macOS, `/Applications/Debrowser.app/Contents/MacOS/Debrowser --terminal`, or link it once with `sudo ln -s /Applications/Debrowser.app/Contents/MacOS/Debrowser /usr/local/bin/debrowser`; it shows no Dock icon while it runs. As root, add `--no-sandbox`.

**Standalone, without the Debrowser app**, as one npm package on Windows, macOS and Linux. Install [Node 22.12](https://nodejs.org) or newer. Then:

```sh
npx terminal-debrowser wikipedia.org   # run without installing
npm i -g terminal-debrowser            # or install the terminal-debrowser command
```

To try this branch before its version is on npm, pack and install it from a clone:

```sh
git clone --depth 1 -b claude/terminal-debrowser https://github.com/Amoguslittleahhh/Debrowser
cd Debrowser/terminal
npm pack                               # makes terminal-debrowser-<version>.tgz
npm i -g ./terminal-debrowser-*.tgz
```

On the first run with no Chromium found, the package downloads `chrome-headless-shell` (stable, about 100 MB) into `~/.cache/puppeteer` once; after that it checks once a day, in the background, for a newer stable build to use from the next start, and removes older copies it fetched itself (`DEBROWSER_NO_UPDATE=1` turns this off). It uses `HTTPS_PROXY` when set (Node 22.21 or newer). It runs natively on Windows (no WSL) from cmd, Windows PowerShell or PowerShell 7. Running straight from the clone also works with no `npm install` (`node terminal/debrowser-tui.js`), but then nothing is downloaded for you: `npx @puppeteer/browsers install chrome-headless-shell@stable --path ~/.cache/puppeteer` once.

It finds `chrome-headless-shell` in the Puppeteer or Playwright caches, then `chromium` or `google-chrome` on the PATH, then an installed Chrome or Edge (Windows) or Chrome, Chromium or Edge in `/Applications` (macOS). `DEBROWSER_CHROME=path` picks one. `chrome-headless-shell` is the lightest: a full Chrome or Edge works, but costs a little more CPU on animated pages because it renders on its own. With no address it opens DuckDuckGo.

Options: `--mode=kitty|sixel|blocks` (normally detected), `--zoom=1.25` (0.25 to 4), `--fps=15` (1 to 60), `--cell=8x16` if the terminal will not report its cell size, `--profile=DIR` to keep cookies and sign-ins (by default a private throwaway profile is used and deleted on quit), `--downloads=DIR` (default: your Downloads folder). `DEBROWSER_CHROME_ARGS` passes extra Chromium flags, for example `--proxy-server=...`.

## Keys

| | Built in | Standalone |
|---|---|---|
| Address bar | `Ctrl+L`, then `Enter` (`Esc` leaves) | `Ctrl+L` or `F6`; starts selected, so just type |
| Back · forward | `Alt+←` · `Alt+→` | `Alt+←` · `Alt+→` |
| Reload | `Ctrl+R` | `F5` or `Ctrl+R` |
| New tab · close tab | `Ctrl+T` · `Ctrl+W` | `Ctrl+T` · `Ctrl+W` |
| Switch tab | `Ctrl+PgUp/PgDn`, `Alt+1`…`Alt+8`, `Alt+9` last, or click | `Ctrl+PgUp/PgDn`, `Alt+1`…`Alt+9`, or click |
| Find on the page | `Ctrl+F` | none |
| Zoom | none | `Alt+=` · `Alt+-` · `Alt+0` |
| Quit | `Ctrl+Q` or `Ctrl+C` | `Ctrl+Q` |

Every other key goes to the page with its real `key`, `code` and `keyCode`, so site shortcuts, games and `Ctrl+C` inside a page work. The mouse clicks, drags, hovers and scrolls in any terminal with SGR mouse reporting (almost all of them; the Linux console needs `gpm`). Pasting types the text into the page. Typing words that are not an address searches DuckDuckGo.

## What to expect

- **Picture quality.** In kitty, WezTerm, Ghostty and Windows Terminal 1.22+ pages look like pages: real pixels, readable at small font sizes (smaller fonts give more pixels). In block mode the layout and colours are right but images are rough, and text is one character per cell, so proportional text can crowd and clipped text can show through. The built-in mode draws pictures the same way (kitty or sixel, detected, at the window's own size with the site's fonts) and otherwise half blocks, where colour follows the terminal (`COLORTERM=truecolor` for millions, 256 otherwise, 16 on the Linux console; `DEBROWSER_TERMINAL_COLORS` overrides it).
- **Windows.** The standalone browser is tested on Windows Server 2022 and 2025 through ConPTY, the layer Windows Terminal uses, with chrome-headless-shell and with Edge. Use WezTerm (kitty graphics) or Windows Terminal 1.22+ (sixel) for pixels; older consoles get blocks. ConPTY hides picture sequences from automated tests, so kitty and sixel output on Windows is unit-tested rather than checked end to end. The built-in mode on Windows runs in Command Prompt, PowerShell and Windows Terminal.
- **Tested on** Windows Server 2022/2025, Ubuntu 22.04 and 26.04, Rocky Linux 9 and macOS, from cmd, PowerShell, sh, bash, dash, zsh, ksh and fish, over SSH-style sessions (`TERM=screen`, `vt100`, `LANG=C`) and the Linux console in tmux.
- **Downloads** go to your Downloads folder with progress in the status line, and never replace a file: a taken name gets " (1)".
- **Dialogs.** `alert` shows in the status line; `confirm`, `prompt` and "leave this page?" wait for `Enter` (OK) or `Esc` (Cancel). Sites and proxies that ask for a user name and password ask in the address bar (password shown as dots).
- **Not supported:** file pickers, printing and permission prompts. Background tabs do not draw, so animations there pause until you switch back. kitty graphics inside tmux fall back to blocks.
- **Proxies.** From `HTTPS_PROXY`/`HTTP_PROXY` on Linux and from system settings on Windows and macOS. Behind TLS inspection, the company's root certificate must be trusted the way Chrome trusts it.
- **Safety.** Titles, addresses, dialog text and download names are cleaned of control characters before drawing, so a page cannot send escape codes to your terminal. Sites keep their Content Security Policy.

## Performance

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

## Tested

Every change runs `node terminal/test.js`: unit checks plus an end-to-end run in a real pseudo-terminal (script(1) on Linux, node-pty on the Windows CI runners; `.github/workflows/terminal.yml`). It covers:

- **Block mode:** first frame, page text as characters, typing, paste, Delete, Ctrl+key, split key sequences (as over SSH), mouse click and wheel, confirm OK/Cancel, a hostile page title, pop-up as tab, Ctrl+W, address bar, F5, back/forward, zoom, new tab, Alt+1 and Ctrl+PgDn, crash and recovery, two downloads of the same name, resize, a real site (Wikipedia), quit and terminal restore.
- **kitty and sixel:** first frame in that protocol, typing, quit (Linux and macOS; ConPTY keeps picture sequences to itself on Windows, so there the encoders are unit-tested only).
- **Shells:** each shell starts the browser quoted its own way, then checks the first frame, a key, Ctrl+C and Ctrl+Z reaching the page instead of stopping the browser, the address bar, and the exit code and terminal state. Windows: cmd, Windows PowerShell 5.1, PowerShell 7. Linux: sh, bash, dash, zsh, ksh, fish. macOS: sh, bash, dash, zsh, ksh.
- **Systems:** Windows Server 2022 and 2025 (Chrome and Edge), Ubuntu 22.04 and 26.04, Rocky Linux 9 (bare server image plus Chromium's libraries), macOS (Chrome and chrome-headless-shell).
- **Enterprise setups:** a non-admin user with Chromium's sandbox on, `LANG=C`, `TERM=screen`/`vt100`, the Linux console inside tmux, no writable home folder, no usable temp folder, a corporate proxy, and a proxy and an intranet page that ask for a sign-in.
- **By hand (Linux):** Wikipedia, GitHub, BBC News, The Verge and Bing render with real pixels in kitty 0.32 and xterm 390 sixel; DuckDuckGo search with live suggestions; a GitHub login form; WebGL (Aquarium); VP8 video at about 10 to 15 fps; resize small and back; `chrome://crash` marks the tab crashed and F5 brings it back. No crashes of the app itself in about 40 launches.

The built-in mode has its own end-to-end test (`tools/terminal-e2e.js` on `claude/master-build`, run by `terminal-mode.yml`) against packaged builds on Windows, macOS and Linux: first frame, keys, the address bar, quit and terminal restore, plus a pass as a pretend kitty terminal that checks the picture is the window's exact size in the site's own (not monospace) font.

Not covered: Windows domain sign-in without typing a password (NTLM or Kerberos) needs a domain controller.

## Compared with Carbonyl

Carbonyl (0.0.3, Chrome 111, unmaintained since 2023) is the closest existing terminal browser. It is lighter on animated pages (28% CPU against 34% for kitty mode here) because it draws at character resolution inside a patched Chromium, while this sends full-resolution pictures. In exchange this runs a current Chromium, sends pages real `key`, `code` and `keyCode` values (Carbonyl sends empty ones), starts the address bar selected, and shows real pixels where the terminal can.

## Known open items

- The sign-in prompt shows the server's realm text, which a server could word to look like another site. The origin is shown first, so the risk is small.
- Terminals without SGR mouse mode (1006) type stray characters into the page on a click. Almost every current terminal has it.
- CI installs `@puppeteer/browsers` and `node-pty@1` unpinned. Its npm package job packs the folder, installs it globally and through npx on all three systems, lets the package fetch chrome-headless-shell, and runs the test against the installed copy (`DEBROWSER_TEST_APP`).
- Client hints say HeadlessChrome while the user agent says Chrome (same engine and version; some sites refuse "headless" visitors).

Debugging: `DEBROWSER_TUI_LOG=file` logs the DevTools traffic, with typed text and passwords left out.

## Licence

Open source under the [MIT licence](LICENSE). Chromium keeps its own licence.
