# Debrowser Legacy

A whole browser in one file, `debrowser.hta`, run by Windows' own `mshta.exe`.
Download it and double-click it, or:

```
mshta.exe debrowser.hta [url ...]
```

Use the 64-bit `C:\Windows\System32\mshta.exe` (the default on 64-bit
Windows). If the file came from the internet, Windows may block it: right-click
it, choose Properties, and tick Unblock if you trust where it came from. Smart
App Control and some workplace policies block `.hta` files outright; the app
can't and won't get around that.

## Two engines

| | Classic | Modern |
|---|---|---|
| Engine | MSHTML, Internet Explorer 11's | Microsoft Edge WebView2 (Chromium) |
| Sandboxed | no | yes |
| Modern sites (YouTube, GitHub, Google) | no | yes |
| Needs | nothing | one-time setup, about 10 MB |

**Classic** is always there. Its tabs are frames inside the app, with page
scripts **off** by default: today's JavaScript fails on IE11's engine, every
failure is a modal error box, and without scripts the unsandboxed engine has
far less to be attacked through. Reading sites (Wikipedia, docs, blogs, Bing
search) work. Sites that refuse to be framed (GitHub, Google, DuckDuckGo) are
handed to Modern automatically once it's set up. Settings has a switch to let
Classic run scripts for older sites.

**Modern** is opt-in, from Settings. The `.hta` carries a small PowerShell
host. Nothing is compiled and nothing needs admin rights; setting it up:

1. writes the host to `%LOCALAPPDATA%\Debrowser Legacy\engine`,
2. runs it in Windows' own signed `powershell.exe`, which downloads Microsoft's
   official WebView2 package from nuget.org and deletes it unless its SHA-256
   matches the one in the file,
3. extracts three of Microsoft's signed DLLs and checks the WebView2 Runtime
   is installed.

The host then shows Modern tabs in a window kept exactly over the page area,
and talks to the `.hta` through files in an `ipc` folder (no ports, no firewall
prompt). Pop-ups open as tabs, and F12 opens real developer tools. After setup,
new tabs open in Modern. If Windows security blocks any step, Settings says
which one and Classic keeps working.

## What's in it

Tabs with a memory limit (unused tabs unload and come back on click; automatic
limit from measured memory), session restore, history, bookmarks, downloads
(saved to Downloads, never opened automatically, marked as from the internet),
find, zoom, print, view source, keyboard shortcuts (Ctrl+T/W/L/D/F/H/J/P/U/E,
Ctrl+Tab, Alt+arrows, F5, F12), and a second launch hands its links to the
running window. Settings, history and bookmarks are JSON files in
`%APPDATA%\Debrowser Legacy`.

On first start it writes a few per-user Internet Explorer feature settings for
`mshta.exe` only (IE11 mode, GPU drawing, high-DPI scaling, modern touchpad,
no navigation click sound, script-URL hardening) and restarts once, since
Windows reads them at process start. Turning the setting off removes them,
except IE11 mode, which Classic needs.

## Tested on Windows

`.github/workflows/hta.yml` runs it for real on Windows Server 2022 and 2025
(`mshta debrowser.hta /selftest:<file.json> /modern`): it checks the profile,
settings, TLS (1.3 through WinINet), Classic page loads, residency, session,
sets up Modern end to end and loads pages in it, writes the results, and the
workflow screenshots it. Results and screenshots are the run's artifacts.

Learned on those runs, and now in the code: `<hta:application>` settings are
ignored in IE11-mode documents (so the app maximises itself and reads its
command line from WMI); `GetObject("winmgmts:")` doesn't exist in that mode
(the `SWbemLocator` object does); the WebBrowser control is locked by Windows
once it loads another site, so it can't be a tab; and IE's "don't show script
errors" preferences don't reach `mshta`'s frames.

## Limits

- Classic: no content blocking, and frozen at about 2015's web.
- Modern runs in a separate host window, so it can trail a window drag by a
  frame, and keyboard shortcuts only reach the app when its own bar has focus.
- No Windows 7/8.1 Modern engine (WebView2 ended there in 2023).
- Microsoft supports MSHTML and `mshta.exe` until at least 2029; nothing
  guarantees them after that.
