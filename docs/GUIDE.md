# Debrowser guide

Everything about Debrowser in one place: installing it, using it, private windows, running it from source, how it keeps tabs cheap, what was measured, and the limits worth knowing. The [README](../README.md) is the short version.

A web browser built around a single idea: **a tab should hold the least memory
and CPU it can get away with, and you should never be able to tell.**

It is a complete browser application written from scratch - window, tab strip,
omnibox, session handling, task manager, and a resource governor that decides
what every tab is allowed to hold - built on Chromium via Electron for the web
platform itself. Writing a new HTML/CSS/JS engine would not have served the
goal here: the requirement is that *real websites run properly*, and a
hand-rolled engine would fail that on the first site you tried.

The interesting part is `src/main/governor/`.

**Contents:** [Installing](#installing-it) ·
[Using it](#using-it) · [Keyboard](#keyboard) ·
[Private windows](#private-windows) ·
[Running from source](#running-from-source) ·
[How it keeps tabs cheap](#how-it-keeps-tabs-cheap) ·
[Measured results](#measured-results) ·
[Limits worth knowing](#limits-worth-knowing)

---

## Five designs

Ledger, Paper, Grid, Calm and Legacy share one foundation and differ in shape, type and colour. Pick one in Settings → Appearance.

![Debrowser's five designs side by side](screenshots/designs.png)

## Installing it

**[Download the latest release](https://github.com/Amoguslittleahhh/Debrowser/releases/latest)**
- or any earlier one from the [releases page](https://github.com/Amoguslittleahhh/Debrowser/releases).
Installers are built by `.github/workflows/release.yml` from this repository's
source, on GitHub's runners, and attached to each release.

| | Download | Then |
|---|---|---|
| **Windows** | `Debrowser-Windows-Setup.exe` | Run it: it installs for you alone, with no questions, and opens Debrowser. SmartScreen or Smart App Control may stop it once — see the note above. |
| **macOS** | `Debrowser-macOS-arm64.dmg` (Apple silicon) or `Debrowser-macOS-x64.dmg` (Intel) | Open it and drag Debrowser into Applications. The first launch needs Open Anyway — see below. |
| **Ubuntu, Debian, Mint** | `Debrowser-Linux.deb` | Open it to install it in your software centre, or `sudo apt install ./Debrowser-Linux.deb` |
| **Fedora, RHEL, openSUSE** | `Debrowser-Linux.rpm` | Open it to install it in your software centre, or `sudo dnf install ./Debrowser-Linux.rpm` (`sudo zypper install` on openSUSE) |
| **Any other Linux** | `Debrowser-Linux.AppImage` | `chmod +x` and run. It offers to add itself to your apps - or, on the systems above once their repositories are signed, to install itself as their package. |

[The download page](https://amoguslittleahhh.github.io/Debrowser/download.html) picks the right one for the computer it is opened on. The release's other files are for updates and package managers.

**Windows builds are signed through the SignPath Foundation** - free code
signing provided by [SignPath.io](https://signpath.io), certificate by
[SignPath Foundation](https://signpath.org) - once signing is switched on for
a release; until then the Windows builds are unsigned, and the macOS builds
are ad-hoc signed but not notarized. Windows SmartScreen then shows "Windows
protected your PC" (More info → Run anyway). macOS refuses the first launch
with "Apple could not verify Debrowser": open System Settings → Privacy &
Security, scroll down and choose **Open Anyway**, once. Those warnings are
accurate: no certificate vouches for these builds. On macOS, Debrowser tells
you when a new version is out, but you install it yourself (download, drag
into Applications); updating itself needs a notarized build. See the
[code signing policy](#code-signing-policy) below.

The build is wired for signing — set two repository secrets and the release
workflow signs, with no code change. Getting the certificate is the hard part,
and worth reading `docs/PACKAGING.md` before spending money on one: since 2023
no CA will sell you a downloadable `.pfx`, and an OV certificate does **not**
stop the SmartScreen warning on its own — only EV or Azure Trusted Signing
clear it from the first release.

**Hibernation needs one more step on Linux**, and only on the `.deb` or
`.rpm`:

```bash
sudo setcap cap_sys_nice+ep /opt/Debrowser/resources/tools/mem-trim
```

It cannot work from an AppImage at all — a file capability cannot be set on a
file inside a read-only mount. The task manager says so by name rather than
quietly doing nothing.

### Licence

Debrowser is open source under the [MIT licence](../LICENSE). The components it
bundles - Chromium and Electron, Tor, Mozilla's Readability, the Ghostery
ad-blocking engine and the filter lists - keep their own licences.

### Code signing policy

Free code signing provided by [SignPath.io](https://signpath.io), certificate
by [SignPath Foundation](https://signpath.org).

- **What is signed:** only the Windows installer that
  `.github/workflows/release.yml` builds from this repository's source, on
  GitHub's own runners. Nothing built elsewhere, and nothing from another
  project, is signed with this certificate.
- **Committers and reviewers:** [Amoguslittleahhh](https://github.com/amoguslittleahhh)
  (owner). Changes from anyone else arrive as pull requests and are reviewed
  before they are merged.
- **Approvers:** [Amoguslittleahhh](https://github.com/amoguslittleahhh)
  approves each signing request, by hand, for each release.
- **Privacy:** Debrowser sends nothing about you or your browsing anywhere by
  itself. The connections it makes on its own are to fetch: updates (from this
  repository's GitHub releases; can be turned off in Settings), the ad-blocking
  and dangerous-site lists (the lists' own servers; no record of what you
  visit), and secure DNS (the provider chosen in Settings). Checking passwords
  against Have I Been Pwned happens only when you ask, and sends only the first
  five characters of a scrambled form of each password. Private windows connect
  through Tor. Crash reports are never sent automatically - you see a prefilled
  GitHub issue and choose whether to submit it (Help › Report by email opens a
  prefilled email instead, for anyone without GitHub).

### Check the build you downloaded

Every packaged build carries the full test suite and can run it against its own
renderers, on your machine:

```
Debrowser.exe --smoke-test              # Windows
/opt/Debrowser/debrowser --smoke-test   # Linux
```

Over 700 checks on real pages. Worth doing here rather than taking it on trust: this
project is tested on Linux and only *expected* to work on Windows and macOS.

---

## Using it

Everything a browser is expected to do, without the parts you have to learn.
The details below are the ones people tend to ask about.

**Address bar.** Type and it suggests open tabs (picking one switches to it
instead of opening it twice), bookmarks, history and a search, with your search engine's own suggestions
for what you are typing (Google, DuckDuckGo, Bing or Startpage; never in a
private window, and off with Settings → Show search suggestions). The new tab
page's search field suggests the same way. The top row is
always what Enter will do. Esc puts back what you typed, and pressing it again
puts back the page's address. Click into an empty address bar and, before you
type, it lists the sites you visit most. At rest the bar shows a tidy address
without `https://` (Calm shows just the site); clicking shows the full address,
and an address hiding a user name before an `@` reads as the real site. Local addresses (`localhost:3000`, `192.168.1.1`,
`printer.local`) open over `http://` without a detour.

**Designs.** Settings → Appearance → Design picks the look: **Ledger** (the default: sage by day, near-black green by night), **Paper** (warm paper, tabs as underlined words, a serif search), **Grid** (black and white, square, numbered tabs, the one in front inverted) **Calm** (quiet colours and calm motion, after Arc and Zen: across the top, the open tab is the toolbar's own colour and runs straight into it, as in Chrome) or **Legacy design**, the look Debrowser had up to 1.7. Each works in light and dark, tabs across the top or down the side, and keeps your accent colour, tab bar colour and translucency; the window's Mica or Acrylic stays behind the tab and address bars, never behind pages. The interface is set in Calibri; Settings → Appearance → Font offers your system's own font or IBM Plex Sans instead (a Mac keeps San Francisco, and Grid its own face). In every design but Legacy the new tab page shows the mark above a search field boxed like an address bar, and "Continue with these tabs" right under it, listing the sites you visit most with how many times you have gone to each, counted from this device's history only; its ⋮ menu hides it, and Settings brings it back. Private windows never show it.

**New tab wallpaper.** Settings → Appearance → New tab wallpaper puts a picture of your own behind the new tab page (PNG, JPEG, GIF, WebP, AVIF, BMP or SVG, up to 25 MB). The text stays readable over it in every design, websites cannot see it, and private windows show none.

**Toolbar.** Right-click it to choose what it shows: back and forward, reload,
the bookmark star, extensions, downloads, the memory meter and the bookmarks
bar.

**Tabs.** Drag to reorder, across the top or down the side (Settings →
Appearance). Down the side they can be detached (the button at the foot of the strip): the page gets the whole window, and pointing at the left edge brings the tabs out as a floating panel. Drag the strip's edge to make it wider or narrower, and double-click the edge to put it back; in a small window it narrows by itself to leave the page room. Right-click a tab to pin, mute, duplicate or close several at
once. The speaker appears while a tab plays sound; click it to mute. Each start
begins with a fresh tab unless you turn on "Reopen your tabs when you start"
in Settings. Importing from Zen, Firefox or Floorp (Settings → Bookmarks) also brings the tabs you had open there, pinned ones pinned, each asleep until you click it. From Zen it brings your spaces too (each with its tabs; Essentials become pinned tabs in Home), and with extensions turned on it offers that profile's own extensions, one by one. A tab you haven't looked at in a while gives its memory back and
reloads when you return to it, behind a picture of how you left it.

**Windows.** Ctrl+N opens another, and a tab dragged out of the strip and let
go anywhere but on another window's tabs becomes a window of its own - as many
as you like. Let go on another window's tabs, it joins them where you dropped
it. With more than one window open, each has a colour - Teal, Green, Copper,
Gold, Violet, Blue, Rose - shown as a band along its top edge, and a tab's menu
offers "Move to the Copper window" and so on for every other one, with the
same colour beside it. A window keeps its colour when Debrowser reopens it.

**Sign-in pop-ups.** Signing in with Google, Microsoft, Apple and other
providers opens a window of its own, with a strip naming the site it is really
on, as Chrome does, and the site that asked hears back when you finish. Other
pop-ups open as a Peek over the page. A pop-up you open yourself and click or
type in (Okta, a school or work account, any provider) keeps its cookies on
the site you came from until Debrowser restarts, so the sign-in works; one you
never touch gets nothing. Google's sign-in pages are told exactly what
Debrowser is, its own name and engine, which Google accepts; every other site
sees the plain Chrome description. If Google still refuses ("This browser or
app may not be secure"), Debrowser says so and offers to open the site in your
usual browser.

**Redirects and pop-ups.** Settings → Search and startup → Follow redirects to
other sites is on by default; turned off, Debrowser asks before any site sends
you to a different one. In Labs, "Stop sites sending you elsewhere on their
own" goes further: it blocks pop-ups you didn't ask for and stops a page
jumping to another site when you didn't click a link to it, in normal windows,
private windows and the terminal, with a notice and a button to go anyway.
Well-known sites, banks, government sites and the sites you have bookmarked or
saved passwords for are trusted.

**Blocking.** The built-in blocker (Settings → Search and startup → Block ads
and trackers) uses the EasyList, Peter Lowe's and uBlock Origin lists, plus
the fingerprinting and cryptomining lists Firefox blocks by default, the
latter only on other companies' sites. A page that keeps asking for something
blocked gets a slower answer each time, so it cannot burn the processor.

**Passwords.** Off until you set a passcode (Settings → Passwords and
payment). Then the browser offers to remember sign-ins, fills a site's own
when exactly one matches, and keeps them, with your cards, on
`debrowser://passwords` (also in the menu). That page opens locked: Windows
Hello or Touch ID unlocks it where the computer has one, the passcode always
does, and it locks itself after five minutes without use. Removing the
passcode deletes what was saved.

**The padlock** opens a panel for the site: whether the connection is secure,
what it may use (camera, microphone, location, notifications), its zoom, and
Clear data for this site. When a site asks for one of those, the question
appears under the padlock and your answer is remembered for that site.

**When a page won't load** it says why in plain words and offers Try again.
If the cause could be your connection, it retries by itself when you're back
online. A tab that crashes says so and offers Reload. A mistyped
`debrowser://` address says there is no such page, and `debrowser://bookmarks`
and `debrowser://extensions` open those sections of Settings.

**Bookmarks, history and downloads.** Ctrl+D bookmarks the page; the bar
(Ctrl+Shift+B) shows what fits and puts the rest behind `»`. Bookmarks can be
imported from other browsers in Settings. History (Ctrl+H) is searchable and
can be paused. Downloads show progress on the toolbar button, which opens a small
list; Ctrl+J and the menu's Downloads open the Downloads page in a tab of its own, which notices when a file has been moved or deleted.

**Menu.** The ⋮ menu keeps the everyday items; Save page, Install this site
as an app, Screenshot page, Print, Task manager and Developer tools are under
More tools, and Keyboard shortcuts, Report a problem, Report by email (for
anyone without a GitHub account) and Copy version info are under Help. The arrow keys open and leave them.

**Settings** (Ctrl+,) has a search box and a side list. An option that doesn't
apply on your system is greyed out and says why. Labs holds experiments, off
until you turn them on: tab groups, a small window for links from other apps,
the redirect guard above, and Faster ad blocking, which checks each request
with Brave's open-source engine, about twice as fast for a few MB more memory.

**Task manager** (Ctrl+M) shows what each tab costs and the memory budget; set
the budget in Settings → Memory.

### Keyboard

`Ctrl` is `⌘` on a Mac. **Ctrl+/ shows every shortcut** in the browser itself,
alternative keys included.

| | Keys |
|---|---|
| **Tabs** | |
| New tab · close · reopen closed | `Ctrl+T` · `Ctrl+W` · `Ctrl+Shift+T` |
| Next · previous tab | `Ctrl+Tab` · `Ctrl+Shift+Tab` (or `Ctrl+PgDn` · `Ctrl+PgUp`) |
| Tab 1–8 · last tab | `Ctrl+1`…`Ctrl+8` · `Ctrl+9` |
| **Page** | |
| Back · forward | `Alt+←` · `Alt+→` (Mac: `⌘[` · `⌘]`) |
| Reload · ignoring cache | `Ctrl+R` or `F5` · `Ctrl+Shift+R` |
| Stop loading | `Esc` |
| Address bar | `Ctrl+L`, `Alt+D` or `F6` |
| Find · next · previous | `Ctrl+F` · `F3` or `Ctrl+G` · `Shift+F3` or `Ctrl+Shift+G` |
| Zoom in · out · reset | `Ctrl+=` · `Ctrl+-` · `Ctrl+0` (or Ctrl and the wheel) |
| Save · print · page source | `Ctrl+S` · `Ctrl+P` · `Ctrl+U` |
| Full screen | `F11` |
| **Browser** | |
| Bookmark this page · bookmarks bar · all bookmarks | `Ctrl+D` · `Ctrl+Shift+B` · `Ctrl+Shift+O` |
| History · downloads · settings | `Ctrl+H` · `Ctrl+J` · `Ctrl+,` |
| Task manager · developer tools | `Ctrl+M` · `F12` or `Ctrl+Shift+I` |
| **Private windows** | |
| New private window | `Ctrl+Shift+N` |
| New circuit for this tab · new identity | `Ctrl+Shift+L` · `Ctrl+Shift+U` |
| Close and erase now | `Ctrl+Shift+Delete` |

Every shortcut works wherever the keyboard is: in a page, in a panel, in the
task manager. Two give way to the page: in a web app that uses `Ctrl+S` or
`Ctrl+/` itself (a document editor, a code editor), the app gets the key. They all come from one table, `src/main/shortcuts.js`, which is
also where the menus get the keys they print, so a label can't disagree with
its key.

### In a terminal

`debrowser --terminal` opens Debrowser inside the terminal you are in - on
Linux, macOS and Windows, and on Linux also over SSH, on the console after
Ctrl+Alt+F3, or on a server with no desktop at all. Give it an address or a
search to start there:

```sh
debrowser --terminal example.com
```

Where the command is:

- **Linux:** `debrowser`, as installed.
- **Windows:** `debrowser`, in Command Prompt, PowerShell or Windows Terminal -
  the installer adds it (a small script in your WindowsApps folder, which is
  already on your path). It waits for the browser and gives it the keyboard;
  starting `Debrowser.exe` itself would not, as Windows does not wait for a
  windowed program. Typed in Debrowser's own folder, a small `debrowser.com` there does the same.
- **macOS:** the program inside the app,
  `/Applications/Debrowser.app/Contents/MacOS/Debrowser --terminal`. To type
  just `debrowser`, link it once:
  `sudo ln -s /Applications/Debrowser.app/Contents/MacOS/Debrowser /usr/local/bin/debrowser`.
  It shows no Dock icon while it runs.

In kitty, WezTerm, Ghostty, Windows Terminal 1.22 or newer and terminals with sixel graphics, each page is
shown as a real picture at the window's own size, with the site's fonts and
images (`DEBROWSER_TERMINAL_GRAPHICS=kitty`, `sixel` or `blocks` forces one;
inside tmux it is always blocks). Only the parts of the picture that change are
sent, so it keeps up over SSH and slow connections. Elsewhere the picture - layout,
colours, buttons, images - is in coloured half blocks, two to a character, and
the words are laid over it as real characters, so they read sharply and can be
copied (with Shift held as you drag, in most terminals). Every page is shown in the terminal's own
kind of type, one character to a cell, so it is narrower and plainer than on a
screen; images are rough. It is the same engine as the desktop browser
underneath, so sites work as they do there, scripts and sign-ins included.

| | Keys |
|---|---|
| Address or search | `Ctrl+L`, then `Enter` (`Esc` to leave it) |
| Back · forward · reload | `Alt+←` · `Alt+→` · `Ctrl+R`, or the arrows above the page |
| Follow a link, use a field | click it, or `Tab` to it and `Enter` |
| Scroll | the wheel, the arrows, `Page Up` · `Page Down` |
| New tab · close tab | `Ctrl+T` · `Ctrl+W`, or `+` and `×` in the tab row |
| Next · previous tab · tab 1–8 · last tab | `Ctrl+Page Down` · `Ctrl+Page Up` · `Alt+1`…`Alt+8` · `Alt+9`, or click it |
| Downloads, now and before | `Ctrl+O` |
| Find on the page | `Ctrl+F`, then `Enter` or `↓` for the next, `↑` for the one before, `Esc` to close |
| Go where the redirect guard stopped a page | `Ctrl+G` (with the Labs redirect guard on) |
| Quit | `Ctrl+Q` or `Ctrl+C` |

Tabs are along the top row, the one in front highlighted; with more than fit,
the row follows the one in front and the bottom row says which of how many it
is, and the bottom-right corner shows how much memory the browser is using. A link that would open a new window opens a tab beside its page, and a tab
behind the one in front draws nothing until it is in front again. Closing the
last tab leaves a new one rather than quitting. Find marks the match it is on
and counts them, "2 of 5", as the desktop browser's find bar does.

The mouse needs a terminal that reports it, which nearly all do; the Linux
console needs `gpm` running for one. Colour follows the terminal: millions of
colours where it says it has them (`COLORTERM=truecolor`), 256 otherwise, and
16 on the Linux console, where the background has only eight, so words on a
white page sit on grey. `DEBROWSER_TERMINAL_COLORS=truecolor`, `256` or `16`
overrides it. Downloads go to your Downloads folder. It keeps its own profile (`Debrowser/Terminal`
in the config folder), so it runs beside the desktop browser without either
seeing the other's history or sign-ins, and writes the engine's own messages to
`terminal.log` there rather than over the page. As root, add `--no-sandbox`,
as the desktop browser needs too.

---

## Private windows

Ctrl+Shift+N opens a private window that your router and your ISP cannot
read: every request goes through a bundled Tor, reached by default through
Snowflake so that they cannot tell from the traffic that it is Tor either
(obfs4 bridges, your own bridge, or a direct connection are the other
choices, in Settings). They still see that you are online, when, and how
much - nothing can hide that. Private windows search with DuckDuckGo unless
you choose another engine for them.

- **The operating system keeps it off the network.** On Linux the private
  window runs in a network namespace with nothing but loopback, and Tor
  outside it; on Windows a firewall rule blocks the private copy of the
  browser from everything but Tor. A request that ignored every setting would
  have nowhere to go. Both come with the installers: the Windows installer
  adds the firewall rule (after one administrator prompt), and on Ubuntu the
  `.deb` adds the AppArmor profile that lets the namespace be made. The
  AppImage does without, as does
  macOS, which has no such control without root. The private window says
  which applies; where the system does not keep it off the network, a
  tripwire that watches every socket and closes the window is what it has.
- **A Tor circuit per tab**, a new one on request (Ctrl+Shift+L), and new
  identity (Ctrl+Shift+U). A site that blocks one exit is retried from others
  before you are told it refuses Tor. After ten minutes, a tab that is not
  loading anything moves to a new circuit with no reload; one still
  downloading or holding a live connection keeps its circuit until that ends.
- **See the circuit.** The padlock shows the site's Tor circuit: the guard,
  middle and exit relays with each one's country and address (a bridge shows
  only its kind), and "New circuit for this site". Countries are looked up on
  your computer from the GeoIP file that ships with Tor.
- **One fingerprint for every private window**: the same user agent (with no
  Electron or Debrowser in it), UTC, en-US, four cores, a letterboxed screen,
  no WebGL - checked by the window itself at start
  (`debrowser://fingerprint`).
- **HTTPS or an explanation**, no local-network addresses, certificate errors
  fatal, and JavaScript without its optimising compilers by default.
- **Nothing kept**: the profile is a temp directory deleted on exit.
  Ctrl+Shift+Delete deletes it immediately, Tor with it.
- **Nothing about this computer**: no graphics card, memory, battery, network
  speed, keyboard layout, voices, gamepads or dark-mode setting for a page to
  read; canvas and audio output vary per tab; on Linux, pages see only a fixed
  set of common fonts. Referrers are not sent between sites.
- **Files cleaned both ways**: photos lose their GPS and camera data before a
  page receives them - picked, dropped or pasted - and a downloaded PDF can be
  saved as a flat copy with no scripts, forms or links. Downloads open inside
  the private window where the browser can show them, and anything else only
  after a warning that another program is outside Tor.
- **Your own bridge**: `tools/tor/bridge-kit/` turns a cheap server into an
  unlisted bridge, the one thing that also hides Tor from an ISP matching
  addresses against published bridge lists.

What it is not: Tor Browser. Sites can tell this browser apart from others
more easily, and a program running as you on this computer can read what the
window holds. When someone's safety depends on it, use Tor Browser or Tails.
The threat model is in [docs/ARCHITECTURE.md](ARCHITECTURE.md#private-windows).

---

## Running from source

```bash
npm install
npm start                  # balanced
npm run start:economy      # less memory, isolation intact
npm run start:minimal      # least memory - DISABLES SITE ISOLATION, read below
npm run start:merged       # + page merging (KSM) - side-channel risk, read below
npm run start:performance  # most headroom

npm run smoke              # end-to-end test (over 700 checks) against real renderers
npm run bench              # memory benchmark
npm run speed              # how long new tabs, typed addresses and links take
```

Needs Node 22.13+ and runs on Windows, macOS and Linux. `npm run smoke` drives a
real browser, so it wants a display; on a headless Linux box or in CI use
`npm run smoke:headless`, which wraps it in `xvfb-run` and adds `--no-sandbox`
for running as root in a container. **A normal desktop install must never pass
`--no-sandbox`** — it is in the headless script only because Chromium refuses to
start sandboxed as root.

### What works on which platform

| | Linux | macOS | Windows |
|---|---|---|---|
| Browser, tabs, session restore, task manager | yes | yes | yes |
| Idle ladder: warm → cold → frozen → discarded | yes | yes | yes |
| Live-renderer cap, thumbnails, hover-prefetch | yes | yes | yes |
| Animation boost, background nice-down | yes | yes | yes |
| Proportional (PSS) memory accounting | yes | the system's own footprint figure, through a helper | through a helper |
| `HIBERNATED` tier — compress a tab's cold pages | with zram/swap **and** `CAP_SYS_NICE` | no public API | yes, no setup needed |
| Page merging (KSM) | opt-in, needs root | no | no |

Where a lever is unavailable the browser says so by name in the task manager
rather than silently doing nothing, and everything above it on the ladder still
works — the headline residency win comes from the live-renderer cap and
invisible discard, which are on everywhere.

> **Tested on Linux and Windows.** Every release must pass the smoke test on
> both. It runs on macOS too, but a failure there is reported rather than
> stopping the release, so treat macOS as less proven. Every OS-specific path is
> guarded and returns a neutral value where it doesn't apply. If something
> breaks, it is a bug and not a designed limitation.

### Profiles

| | `minimal` | `economy` | `balanced` | `performance` |
|---|---|---|---|---|
| **site isolation** | **off** | on | on | on |
| live renderer cap | off | 4 | **sized to the machine** | 24 |
| memory budget | 600 MB | 700 MB | sized to the machine | 3000 MB |
| discard idle tab after | 5 min | 3 min | 15 min | 2 hrs |
| simultaneous loads | 2 | 2 | 3 | 6 |
| renderer sharing | per site | per site | per site | per tab |
| V8 optimize-for-size | yes | yes | yes | no |

> **`minimal` disables site isolation.** That is a security setting, not a
> performance one: site isolation is what stops a malicious page — or a
> third-party ad frame inside a page you trust — from reading another site's
> memory, and it is the browser's main defence against Spectre-class and
> cross-site leak attacks. Turning it off saves real memory (below) and the
> browser will not do it on your behalf; it prints a warning on every launch.
> Use it for browsing you trust, on a machine where you need the memory.

**The cap is on how many tabs hold a renderer, not on how many you can open.**
There is no limit on tab count and there never will be — the goal is to make
each tab cheap, not to ration them. Past the cap the least-recently-used tab is
discarded: it stays open in the strip, keeps its history, scroll position and
anything you typed, and returning to it reloads the page behind a picture of how
you left it. Sized from host RAM (4 live at ≤4 GB, 6 at 8 GB, 8 at 16 GB, 12
above); `--max-live-tabs=0` turns it off, `--max-live-tabs=N` sets it.

`balanced` sizes its budget from the host's actual RAM. Override with
`--budget=1200`, or set it in Settings → Memory.

---

## How it keeps tabs cheap

Every tab sits in one of six tiers. The governor moves tabs between them on a
2-second tick, driven by how long they have been out of sight and how close the
browser is to its memory budget.

| Tier | What it means | Cost to undo |
|---|---|---|
| `ACTIVE` | Visible. Never throttled, never touched. | — |
| `WARM` | Hidden recently. Chromium throttles its timers. | Nothing |
| `COLD` | Hidden a while. No renderer action; now a discard candidate. | Nothing |
| `FROZEN` | Task queues stopped, CPU → ~0, memory and DOM intact. | One CDP round trip |
| `HIBERNATED` | Frozen, and its cold pages handed to the OS memory compressor. | ~4–12 ms of page faults |
| `DISCARDED` | Renderer destroyed. ~0 MB. | A reload, behind a thumbnail |

Against that sit the protections, which always win:

- The visible tab is **never** frozen, discarded, or deprioritised.
- Nothing that stalls a renderer runs while anything is animating.
- A tab playing audio is never frozen or discarded.
- A tab holding text you typed is never discarded — it is frozen, and its
  cold pages compressed, instead.
- A tab you left moments ago is never discarded, at any pressure.
- A tab with developer tools open is never frozen or discarded.
- A tab already near its floor is left alone entirely.

### Animation-aware boosting

A page that is animating gets the CPU it needs to hold its frame rate, and
gives it back the moment it stops.

- **Engage fast, release slow.** Boost applies on the first tick that sees
  animation, because being late is a visible stutter at the start of every
  transition. It releases only after a quiet period long enough to ride through
  the gap between two bursts, so priority never drops mid-motion.
- **Two signals, fused.** An in-page probe reports CSS animations, Web
  Animations and media playback. It runs in an isolated world, so it cannot see
  a script-driven `requestAnimationFrame` loop — renderer CPU covers that blind
  spot, and the stronger signal wins.
- **Everything expensive stands down.** While the foreground tab animates, the
  governor defers all freezing and discarding anywhere in the browser. This is
  the difference between a memory saver and a janky one.
- **Priority actually moves.** Background renderers are niced *down*, which
  needs no privileges on any platform, so the animating tab wins the CPU by
  everyone else standing aside.

### Keeping each tab cheap

The aim is that opening a lot of tabs is affordable, not that you are stopped
from doing it. What makes a tab cheap:

- **One renderer per site.** Fifteen tabs on the same site share one process
  instead of taking fifteen. This is the largest per-tab lever there is, and it
  is exactly the case that comes up when you open a lot of tabs at once: 30
  same-site tabs cost ~12.6 MB each, against ~20.8 MB each across 30 different
  sites. Site isolation — the boundary between *different* sites — is untouched;
  what is traded is crash isolation between tabs of the same site.
- **V8 biased toward small heaps** (`--optimize-for-size`). A 13-20% per-tab
  reduction on a DOM-heavy page, depending on the run, for a modest JIT cost.
  The only flag of its kind that survived measurement - seven others did not.
- **No spare renderer.** Chromium keeps one warm to save ~100 ms on the next
  navigation; it costs a whole process.
- **Lazy background tabs.** A tab opened in the background gets no renderer at
  all until first viewed, so twenty middle-clicked links cost one renderer.
- **Load admission.** At most a few tabs load at once, because peak memory is a
  loading-time phenomenon — a page mid-load holds its parser, network buffers
  and pre-compaction heap simultaneously. Queued tabs cost nothing while they
  wait, and anything you click loads immediately.

### Hibernation: the lever for tabs that must not be discarded

A tab holding text you typed, or a half-drawn canvas, is never discarded — the
protections cap it at `FROZEN`, and there it holds its **whole** footprint for as
long as the browser runs. Freezing saves nothing on its own; measured here, it
*costs* about 3 MB. So those tabs, the ones most worth reclaiming from, were the
ones nothing could touch.

Hibernation freezes the tab and then asks the OS to take its cold pages, which
the kernel's compressor holds at roughly 2:1. The process stays alive and its
state is untouched, so waking it is a few milliseconds of page faults rather than
a reload. Measured net of what the compressor itself allocates:

| private before | returned to the system | wake |
|---|---|---|
| 37 MB | 10.9 MB | 4.0 ms |
| 83 MB | 32.5 MB | 3.9 ms |
| 194 MB | 94.4 MB | 3.0 ms |
| 303 MB | 146.1 MB | 12.0 ms |

Roughly 29–49% of a renderer's private memory, rising with size. Note *net*: the
pages reappear as the compressor's own allocation, so a per-process reading alone
overstates this by about double — the figures above subtract it.

That subtraction is no longer something a person has to remember to do. Every
hibernation is measured against what the *machine* has spare, read from the OS
immediately before and after the trim, and it is that figure the tier's
self-disable is judged on. The check used to compare the renderer's own memory
before and after, which is the syscall agreeing with itself: on a host where
compression achieved nothing, the per-process drop would still have looked large
and the feature would have kept running forever. The task manager prints both —
what left the renderers, and what came back to the machine.

**On Windows it needs nothing.** The mechanism there is
`SetProcessWorkingSetSizeEx`, which empties a renderer's working set and lets
Windows Memory Compression take what it can; it needs `PROCESS_SET_QUOTA`, which
one process holds over another of the same user with no elevation and no
one-time setup. macOS has no public API to force its compressor at all —
`memorystatus_control` is private and `MADV_FREE_REUSABLE` only works on your own
memory — so there the tier says so by name rather than pretending.

**On Linux it needs two things your system probably does not have yet:**

```bash
npm run build:memtrim
sudo setcap cap_sys_nice+ep native/helpers/mem-trim   # process_madvise on another process
sudo swapon /dev/zram0                       # somewhere to compress into
```

Without either, the tier is inert and the task manager says which piece is
missing rather than showing a silent zero.

Unlike page merging, this is on by default where available and carries no
warning. The distinction is real: KSM shares identical pages *between* processes
and other programs, which is a cross-site inference channel; paging to a
compressor keeps each process's data to itself, leaving only a timing signal on
the compression ratio of your own memory.

### Where the savings come from

Not from squeezing live renderers — that was measured repeatedly and does not
work. Forcing a garbage collection on an idle tab costs more in instrumentation
than it reclaims, and `forciblyPurgeJavaScriptMemory` reclaims nothing at all
while breaking the page. Chromium already reclaims a backgrounded renderer on
its own, and goes further than forcing it does, so an idle tab is left alone.

What does work: **not paying for a renderer you do not need** (lazy background
tabs, no spare renderer, one renderer per site, the live-renderer cap) and
**making the renderer you do need smaller** (`--optimize-for-size`). Freezing is
applied only to tabs still burning CPU out of sight, because it costs memory
rather than saving any — measured again with whole-renderer freezing, which
changes nothing (`docs/MEASUREMENTS.md`).

The largest single lever turned out to be residency rather than renderer size.
A hidden tab used to cost almost exactly what a visible one costs, and the
per-renderer floor is not movable — so what moved the number was discarding more
of them, once discarding stopped being something you could see.

---

## Measured results

From `npm run bench` on a 4-core, 16 GB Linux host. Where a table says "all
live", nothing was discarded and no cap applied; the governed figures say so.

### How this is measured

In **proportional set size**, not RSS. This matters enough to state plainly:
every figure this project reported before was summed RSS, which counts pages
shared between processes — chiefly the Chromium binary, mapped into every
renderer — once per process. On six tabs of a trivial page:

```
summed RSS   810 MB        <- what was previously reported
summed PSS   247 MB        <- actual physical memory
```

So earlier claims here overstated both the problem and the improvement by
roughly 3x. PSS divides each shared page by the number of processes mapping it,
so summing it corresponds to real memory. It is a Linux figure
(`/proc/pid/smaps_rollup`); on macOS and Windows the code falls back to RSS and
labels itself as doing so.

### How fast things open

From `npm run speed` on the same host: the time from the command (a key, a
click) to the first paint of what was asked for, read from the page's own
performance timeline, median of 15 runs. Pages are served locally, so this is
the browser's own overhead with the network taken out; the link rows add a
server that takes 150 ms to answer, to show what fetching early buys.

| Moment | Before | Now |
|---|---:|---:|
| New tab (Ctrl+T) | 58 ms | 30 ms |
| Typed address, on a site | 88 ms | 88 ms |
| Link, clicked at once | 206 ms | 206 ms |
| Link, a person's click (button held ~90 ms) | 202 ms | 117 ms |
| Link, pointer rested on it first | 206 ms | 54 ms |
| Switch to an open tab | 21 ms | 21 ms |

Where the time went:

- **A new tab page is already built.** A spare one is kept loaded and drawn
  beside any of the browser's own pages, where it measured 0.3 MB, and Ctrl+T
  shows it instead of building one. Otherwise it is kept for 30 seconds after
  the last one closes, and never under memory pressure. Ctrl+T now takes about
  as long as switching to a tab that is already open.
- **A link's page is fetched on the way to the click.** A pointer resting on a
  link for 120 ms, or a mouse button going down, fetches that one page, so
  the click finds it waiting. At most eight per page, never where the page's
  content security policy would refuse it, and never in a private window.
  Chromium also declines on its own for a cross-site link to a site you hold
  cookies for, so a signed-in page is never fetched without being opened.
- **The connection is opened while you type.** When Enter would go to a site
  you have been to before, or to your search engine, the connection (DNS,
  TCP, TLS) is set up before the key goes down. Only the connection is made;
  nothing is requested on it, and an address typed for the first time gets
  none. The local numbers above cannot show this; on a real network it is
  most of the first 100-300 ms of a page.

All three are off in private windows, and the last two are off together with
"Preload pages you point at" in Settings.

### Per tab

| page | PSS per tab | private per tab |
|---|---|---|
| trivial page | 19.8 MB | 10.0 MB |
| DOM-heavy page (4000 nodes, retained arrays) | 33.0 MB | 21.3 MB |

The private figure is the marginal cost of one more tab; the rest is that tab's
share of one copy of Chromium.

### Thirty tabs

All live, nothing discarded, no cap — one site per tab, which is what real
browsing looks like to Chromium's process model:

| | total | per tab | renderers |
|---|---|---|---|
| 30 different sites | **624 MB** | 20.8 MB | 31 |
| 30 tabs on one site | 377 MB | 12.6 MB | 2 |

Then with the governor and the live-renderer cap doing their job:

| | total | per tab | renderers |
|---|---|---|---|
| 30 tabs, cap 6 | **330 MB** | 11.0 MB | 7 |
| 30 tabs, cap 4 | **311 MB** | 10.4 MB | 5 |
| 30 tabs, cap 3 | **291 MB** | 9.7 MB | 4 |
| 40 tabs, cap 4 | **304 MB** | **7.6 MB** | 5 |

Read that last row carefully, because it is the most useful thing in this file:
**forty tabs cost less per tab than thirty do.** About 238 MB exists before the
first tab does — browser, GPU, network and zygote processes — and it is divided
across whatever is open, so the per-tab figure falls as you open more. Below
roughly 25 tabs it cannot reach 10 MB at any setting, because that fixed cost
alone exceeds it. The number is meaningless without its tab count.

> Figures published before the accounting fix in `docs/MEASUREMENTS.md` are low
> by about 29 MB: `app.getAppMetrics()` omits Chromium's zygote processes, and
> everything here went through it. The two all-live rows above are corrected;
> the same-site row carries the correction rather than a fresh run.

### What site isolation costs (the `minimal` profile)

Most real pages carry cross-site subframes — ads, embeds, social buttons — and
with strict isolation each one gets its own renderer. Measured on a fixture with
six cross-site frames per page:

| 12 tabs of an embed-heavy page | renderers | total |
|---|---|---|
| `balanced` (isolation on) | 19 | 486 MB |
| `minimal` (isolation off) | 13 | **414 MB (−15%)** |

On tabs with *no* subframes, disabling isolation saves nothing — each top-level
site still needs its own process. The saving comes entirely from collapsing
subframes, which is why it only shows up on a fixture that has them. Adding a
renderer process limit on top forces cross-site reuse as well, taking 12 tabs of
a DOM-heavy page from 463 MB to 376 MB (−19%) at 4 renderers.

### What `--optimize-for-size` is worth

| | per tab | total (30 tabs) |
|---|---|---|
| V8 default | 37.9 - 41.2 MB | 614 MB |
| optimize-for-size | **33.0 MB** | **591 MB** |

13-20% on a DOM-heavy page depending on the run; ~4% across a mixed workload,
where lighter pages have less heap to shrink. Toggle with
`--no-optimize-for-size` to re-measure.

### Flags that did not survive measurement

Tested per-tab, in PSS, and rejected:

| flag | result |
|---|---|
| `--enable-low-end-device-mode` | saves the same as optimize-for-size and does not stack (33.5 MB combined vs 33.0 MB alone), while shrinking image caches and disabling visible features |
| `--max-semi-space-size` (2 / 16 / unset) | no difference at any value; it had been shipping here on an unmeasured assumption, which summed RSS could not have detected |
| `--num-raster-threads=1` | **worse** — 40.4 MB against 37.9 MB |
| `--disable-features=BackForwardCache` | no difference |
| `webPreferences.spellcheck: false` | no difference (0.1 MB) |
| `--disable-features=Translate,OptimizationHints,MediaRouter` | no difference, slightly worse |

### Page merging across the renderer pool (opt-in)

`native/helpers/ksm-launch.c` marks the browser's process tree eligible for **kernel
same-page merging**, so identical anonymous pages across renderers collapse onto
one physical copy.

This is the applicable form of the page-merging idea in
[Mesh](https://arxiv.org/abs/1902.04738). Mesh merges pages *within* a process by
finding spans whose occupied slots do not overlap, which needs the allocator's
knowledge of object layout — unreachable without replacing PartitionAlloc inside
Chromium. KSM attacks the same waste from the other side: across processes, by
content equality. A browser runs many renderers over identical code and similar
structures, so a lot of their pages are byte-identical.

Measured, 8 DOM-heavy tabs on distinct sites, two runs each:

| | per-tab PSS | per-tab private | whole app |
|---|---|---|---|
| plain | 30.8 / 30.9 MB | 21.3 / 21.3 MB | 375 / 376 MB |
| merged | **25.1 / 25.6 MB** | **15.2 / 15.4 MB** | **325 / 332 MB** |

**−12% total, −28% of per-tab private memory.** KSM's own accounting agrees
independently (`general_profit` ≈ 40 MB, `pages_sharing` ≈ 12 000 pages collapsed
onto ~1 500), which is why this is stated as causal rather than as a difference
between two runs.

```bash
sudo sh -c 'echo 1 > /sys/kernel/mm/ksm/run'   # enable the kernel scanner
npm run start:merged
```

> **Why this is opt-in and warns at every launch.** Memory deduplication is a
> known timing side channel: writing to a merged page triggers copy-on-write and
> is measurably slower, which lets code in one page test whether specific content
> exists elsewhere in memory — including in other applications, since KSM merges
> system-wide. A browser runs untrusted code by design, which is the worst case
> for this class of attack. The same principle is demonstrated for memory
> *compression* in [Schwarzl et al.](https://arxiv.org/abs/2111.08404), and
> remote-timer work shows such channels are exploitable without local access.
> KSM is off by default on essentially every distribution and needs root to
> enable — treat that as the design telling you something.

### Optimal heap limits: implemented, and off by default

`src/main/governor/heap-limit.js` implements the square-root heap limit rule from
[Kirisame, Shenoy & Panchekha, *Optimal Heap Limits for Reducing Browser Memory
Use*](https://arxiv.org/abs/2204.10455) (OOPSLA 2022), whose MemBalancer
prototype reports ~16% less memory at constant GC time by patching V8:

```
M = L + sqrt(L * g / (c * s))
```

It is implemented faithfully — including the paper's note that *c* may be
weighted per heap, so hidden tabs get a tighter limit since their GC pauses are
invisible — and it is **disabled by default, on a measured negative result**:

- **V8's heap is not where the memory is.** A settled DOM-heavy page reports
  ~2 MB of committed heap against ~21 MB of private memory. Even a perfect
  collection leaves ~90% of the tab untouched; the rest is DOM, Blink structures
  and malloc, which no garbage collector reaches.
- **V8 already does it.** A backgrounded heap is collected on its own within
  ~10 s, so forcing it earlier mostly just does sooner what happens anyway.
  Across 20 tabs, with and without, the settled total differed by 1 MB.

The gap between that and the paper's 16% is the implementation, not the rule:
they set a real V8 heap limit, which changes *how V8 schedules its own
collections*. Nothing in Electron's API or the DevTools protocol can set that
limit, so the rule can only be used here as a trigger for collections we request
ourselves — which is both more expensive (a debugger session, ~2.4 MB per tab)
and strictly later. Enable with `--heap-limit` if your tabs allocate heavily in
the background, where the steady-state rule has something to act on.

---

## Cross-platform

Everything OS-specific is confined to `src/main/platform.js`: process priority
(nice values on Linux/macOS, priority classes on Windows), memory sizing from
host RAM, and the Chromium switch list. The policy in `governor/` is written
once and behaves identically everywhere.

The Chromium flag list is deliberately short — nothing goes in it unless it is
both verifiable and load-bearing.

---

## Layout

```
src/main/
  governor/     the resource policy: tick loop, tiers, boost, metrics
  tabs/         tab lifecycle, discard/restore, session capture
  platform.js   everything OS-specific
  cdp.js        DevTools protocol wrapper
  window.js     window layout: chrome, tab views, side panel
src/preload/    activity probe (pages) and the chrome bridge
src/renderer/   the browser UI, written from scratch
  theme.css     the design system: type, colour, space, elevation, motion
src/terminal/   `debrowser --terminal`: pages as character cells, keys and mouse back
test/pages/     benchmark and test fixtures
bench/          memory benchmark harness
```

See [`docs/ARCHITECTURE.md`](ARCHITECTURE.md) for the design in depth.

The measurements behind the design decisions — including the levers that were
tried, measured and removed — live on the `claude/research-build` branch.

---

## Limits worth knowing

### Private windows

- **Private windows are not Tor Browser.** Nothing about your computer is
  readable from a page - hardware, settings, installed fonts (on Linux),
  canvas and audio output - and every private window on one OS looks the same.
  But a site can still tell this is a Chromium-based browser and not Tor
  Browser's crowd, and on Windows and macOS the installed fonts remain
  readable: neither system lets an application choose which fonts it sees.
- **Traffic timing can still hint at a site.** Camouflage (opt-in) makes that
  harder, not impossible, at about twice the data.
- **Linux cannot block screenshots of a private window**; Windows and macOS
  can, and do.

### Tabs and memory

- Restoring a discarded tab replays navigation history, scroll offset and
  unsubmitted form input. It does **not** restore in-page JavaScript state — a
  half-finished canvas drawing or an open WebSocket does not survive. That is
  why unsubmitted input is protected from discard rather than restored from it.
- Form restore keys off element `id`. Fields without one are captured but not
  replayed, since an index-based path is not stable across a reload.
- Per-tab memory is quoted **per open tab**, and that figure depends on how many
  tabs are open. Roughly 238 MB of browser, GPU, utility and zygote processes
  exists before the first tab does, and it is amortised across whatever is open,
  so the per-tab number *improves* as you open more: ~10.4 MB/tab at 30 tabs and
  ~7.6 MB/tab at 40, at the same live cap. Below about 25 tabs it cannot reach
  10 MB at any setting, because the fixed cost alone exceeds it. Always read the
  figure with its tab count.
- That fixed overhead is Electron's, not this project's. A bare Electron app
  with one blank view already holds 82 MB in its browser process, and collapsing
  the GPU, network and zygote processes was measured: every variant either saved
  nothing or stopped the browser rendering. See `docs/MEASUREMENTS.md`.
- The live-renderer cap is **on** by default, scaled to the machine. It bounds
  how many tabs hold a renderer, never how many can be open: past the cap the
  least-recently-used tab is discarded, and returning to it reloads the page
  behind a picture of how you left it. `--max-live-tabs=0` turns it off.
- Developer tools are Chromium's own, opened detached. The tab being inspected
  is held at `WARM` for as long as they are open — never frozen, never
  discarded — because freezing a page stops the task queues the inspector is
  driving. That is one resident renderer for as long as you are debugging.
- A restored tab is covered by a thumbnail while it reloads. Pages carrying a
  password or payment field are never photographed, the images live in the OS
  temp directory, and they are deleted on close, on quit and again on startup.
- Per-tab CPU is exact only when a tab owns its renderer. With one-renderer-
  per-site (the default) several same-site tabs share one, and nothing Chromium
  reports splits a renderer between its pages, so each tab is shown an even
  share. A background tab is not frozen for CPU while a tab of the same site is
  in front, since that tab may be the busy one.
- **The memory figure is measured per platform, and each measure is named.**
  Linux reads a real proportional figure (Pss) from `smaps_rollup`. Windows and
  macOS have no such thing, so a small native helper ships beside the app and
  is asked instead — the browser no longer sums working set and warns you about
  it. Two caveats, both reported rather than hidden: on Windows the figure is a
  true proportional set size, computed by walking each process's working set
  and dividing every shared page by its share count, but that count is three
  bits wide and saturates at seven — a page shared by more than seven processes
  is counted slightly high, and a Chromium browser runs close to that many. On
  macOS the figure is `phys_footprint`, the number the OS charges each process
  and shows in Activity Monitor; it excludes the clean file-backed pages that
  caused the over-counting, but it does not divide shared dirty pages, so it is
  not proportional set size and is not described as though it were. If the
  helper is missing or refused, the old summed-working-set figure returns with
  its "over-counts" label intact — and the panel now says how many processes
  were measured and why the rest were not, because "summed" on its own gives
  nobody a way to find out which of those two it is.

### Your data

- **Site icons are fetched by the browser, without cookies, and never stored.**
  A tab, a history row and a task-manager row all show the real favicon, with
  the site's initial on a colour derived from its hostname underneath it — what
  you see while the icon loads, and what stays for the many sites that serve
  none. Measured: Chromium reports an icon address for *every* page, falling
  back to `<origin>/favicon.ico` even when the page declares nothing, so an
  address is always available and often 404s; the letter is the answer to that
  rather than a broken image.
  The fetch does **not** happen in the page. An `<img>` pointed at a site is
  loaded by the page showing it, with that session's cookies — so a history
  list would send a cookie-bearing request to every site on screen, announcing
  that you are reading your history. The views ask `debrowser://icon` instead
  and the browser process fetches it with credentials omitted; the pages'
  content policies allow no other image source, so that is enforced rather than
  intended. Only two addresses are fetchable: the well-known `/favicon.ico`,
  and one Chromium reported for a page actually loaded — because a *website*
  can reference `debrowser://` subresources (measured), and without that
  restriction the route would be a fetch proxy pointed wherever a page liked.
  History keeps an icon address only for sites whose icon is somewhere other
  than the default, because the default one can be worked out from the page's
  own address.
- **History is plain JSON in your profile directory, not a secret store.** It is
  the one record here that is deliberately readable: encrypting a list of the
  pages you visited would hide it from you and from nobody else, since anything
  that can read the file can also reach the key. It keeps one row per page
  rather than one per visit — with a counter and the last time — so it stays
  proportional to the number of distinct pages seen, and it is capped at ten
  thousand of them. An address a page swaps for another within five seconds, as
  a map does while you drag it, is not kept. `debrowser://history` searches it, forgets single entries,
  clears all of it, and has the switch that stops it recording; turning that off
  leaves what is already stored alone, because not adding to a record and
  deleting one are different decisions.
- Password and payment fields are deliberately never read into the session
  store, so a discarded tab will not restore them. Saving one is a separate,
  explicit act: the browser asks after you sign in, and stores nothing unless
  you say yes - and asks nothing until a passcode is set. The passcode itself
  is never stored, only a salted scrypt hash, and wrong guesses cost more each
  time. Records are AES-256-GCM under a key held by the OS keystore —
  DPAPI, Keychain or libsecret — and if no real keystore is available the store
  **refuses to save** rather than falling back to something weaker. Passwords
  fill automatically only when exactly one saved sign-in matches the page's
  origin; payment details are never filled without a click, because a page can
  hide a card field and a card number is not bound to any one site.

### Platforms and updates

- **Updates are differential on Windows and on the Linux AppImage, and absent
  on macOS.** Only the changed blocks of the installer are downloaded rather
  than the whole ~110MB, almost all of which is Chromium and identical between
  releases. macOS is not a missing feature but a signing prerequisite:
  Squirrel.Mac validates that an update is signed by the same identity as the
  running app and refuses when there is none, and this build is unsigned. The
  `.deb` and `.rpm` update through their repositories, not by themselves.
  Settings, the browsing session and saved data live in `userData`, which an
  installer does not touch.
- **An Intune-shaped Windows installer exists and is experimental.** It is
  per-machine and silent, because the Intune Management Extension runs install
  commands as SYSTEM. It has never been run against a real tenant — it was built
  with no access to Windows or Intune — and being unsigned is likely to be the
  actual blocker in any estate enforcing WDAC or Smart App Control. See
  `build/intune/README.md`. A machine-wide install turns its own updater off,
  since it cannot write to its install directory and update scheduling belongs
  to whoever deployed it.
- **The interface is set in Calibri** on Windows, with Settings → Appearance →
  Font to use the system font or IBM Plex Sans instead. Calibri is Microsoft's
  and cannot be shipped, so Linux uses Carlito, its free twin, where it is
  installed, and the system font where it is not. Grid keeps its own face and a
  Mac keeps San Francisco. IBM Plex Sans is bundled (`src/renderer/fonts/`,
  Latin only, SIL Open Font License). Atkinson Hyperlegible Next, drawn by the Braille Institute
  so that I, l and 1 or O and 0 are never mistaken, is bundled too and backs
  up the Ledger and Paper stacks. Secondary text is at least 7:1 against its background (WCAG AAA)
  and nothing is set below 12px. The new tab page keeps its original face and
  colours, as its layout is frozen.
- **Extensions are off until you turn them on.** Settings → Extensions →
  Chrome and Firefox extensions adds them from the Chrome Web Store, Edge Add-ons or Firefox Add-ons, or from
  a file, and the puzzle button by the address bar lists them. A popup opens
  under the button; a side panel - Claude's, for one - opens down the right of
  the window, for the tab it was opened on, and choosing the extension again
  closes it. Ones from a store update themselves in the background, as in
  Chrome, unless the update asks for new permissions. Extensions can sign in to their own service and, if they asked
  for the debugger permission, read and operate a tab, which Debrowser says
  when it starts. Extensions that work with a desktop program (Claude in Chrome
  with Claude Code or the Claude app, for one) reach it as they do from Chrome,
  using the setup that program already made for Chrome. Not everything Chrome
  lets an extension do is here yet: the keyboard shortcuts it declares and
  tab groups do nothing so far. Never in private windows.
- Anything not in Settings is not a setting yet, which is deliberate: a control
  that does nothing is worse than a short page.
- `legacy/debrowser.hta` ports the residency model to MSHTML for machines that
  can only run an HTA. It is a curiosity, not a supported browser: unsandboxed,
  untested, and unable to do anything this project measures per-tab. See
  `legacy/README.md`.
