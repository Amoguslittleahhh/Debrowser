# Roadmap

What is being worked on, and roughly when. Nothing here is a promise;
anything that slips moves to the next release rather than holding it back.

## Calendar

Releases come when a batch of work is ready, not one small fix at a time.
Fixes wait under `## Unreleased` in [CHANGELOG.md](../CHANGELOG.md) until the
next release. A beta goes to the Beta update channel first when a change needs
wider trying, and a release can be offered to a share of installs at first.
The latest release is 2.7.0, on Electron 45.2.1 (Chromium 156) with Tor 16.0.1.

## Next release

Everything under `## Unreleased` in [CHANGELOG.md](../CHANGELOG.md): a
wallpaper for the new tab page, the Tor circuit under the padlock in private
windows with circuits that change over time without reloading, sharp pictures
in `debrowser --terminal` on Kitty, WezTerm, Ghostty, Windows Terminal and
sixel terminals, Follow redirects to other sites as a setting, Google sign-in
and microsoft.com working again, and fixes. The terminal browser's npm
package, `terminal-debrowser`, ships its next version (0.2.0) with it.

In Labs, to try before they become ordinary settings: **tab groups**, **a
small window for links from other apps**, and **stop sites sending you
elsewhere on their own**. On this research branch only, also **faster ad
blocking** with Brave's open-source engine, which stays here until it has
been tried for real.

## After that

- **Labs features out of Labs,** once they have been used for a release and
  what people report has been dealt with.
- **Bringing more over from Zen and Arc:** spaces and pinned sets, not only
  history, bookmarks, passwords and open tabs.
- **iCloud Keychain passkeys on macOS,** once builds are signed and Apple's
  browser entitlement is granted. Until then Debrowser keeps its own passkeys
  on macOS and Linux; Windows uses Windows Hello's.
- **A signed Windows installer** through the SignPath Foundation, so the first
  run does not stop at a warning.
- **winget, Homebrew and Flathub** packages built by the release workflow.
- **Measured memory against Chrome and Edge,** with the method published.

## Not planned for now

- A built-in AI assistant, VPN or crypto wallet.
- A mobile companion app, enterprise policy controls, translations of the
  interface, and macOS notarization.
- Hardware-backed DRM (Widevine L1): Debrowser plays protected video at the
  level Electron can offer.
