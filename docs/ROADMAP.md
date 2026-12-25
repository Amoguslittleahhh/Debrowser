# Roadmap

What is being worked on, and roughly when. Nothing here is a promise;
anything that slips moves to the next release rather than holding it back.

## Calendar

Releases come when a batch of work is ready, not one small fix at a time.
Fixes wait under `## Unreleased` in [CHANGELOG.md](../CHANGELOG.md) until the
next release. A beta goes to the Beta update channel first when a change needs
wider trying, and a release can be offered to a share of installs at first.
The latest release is 3.0.0, on Electron 45.2.1 (Chromium 156) with Tor 16.0.1.

## Next release

Waiting under `## Unreleased` in [CHANGELOG.md](../CHANGELOG.md): a choice of
interface font and toolbar buttons, a side tab bar you can resize, Zen's spaces,
Essentials and extensions on import, store extensions that update themselves, a
Downloads tab, a shorter welcome tour, fresh ad-block and dangerous-site lists,
and Electron 45.5.0 with Tor 16.0.4. The terminal browser's npm
package, `terminal-debrowser`, is at 0.2.0, released with Debrowser 3.0.0.

In Labs, to try before they become ordinary settings: **tab groups**, **a
small window for links from other apps**, and **stop sites sending you
elsewhere on their own**. On this research branch only, also **faster ad
blocking** with Brave's open-source engine, which stays here until it has
been tried for real.

## After that

- **Labs features out of Labs,** once they have been used for a release and
  what people report has been dealt with.
- **Bringing more over from Arc:** spaces and pinned sets, not only history,
  bookmarks and passwords. Zen's already come over; its folders do not yet.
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
