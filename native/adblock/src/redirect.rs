//! Redirect guard: decides whether a tab may be moved to another site.
//!
//! Fed by src/main/protection/redirect-guard.js with what the browser saw -
//! real input, the link the user pressed, pop-ups, navigations and their
//! initiator - as registrable sites (eTLD+1, worked out on the JS side with
//! tldts). Pure state and rules, so every rule is unit-tested below.
//!
//! The rules (research/redirect-guard/PLAN.md):
//! - a move the user started (typed, link, control) goes where they meant;
//! - a click on nothing in particular, or on a full-page layer, starts nothing;
//! - one pop-up per gesture, and the tab that opened it may not then leave
//!   for another site on the same gesture (tab-under);
//! - another site's frame may not move the tab without a gesture;
//! - no gesture at all: ask, and stop a chain of three sites or more;
//! - onion pages asking to leave for the clearnet or another onion: ask, and
//!   an onion address that looks like one the user knows: ask.
//! Trusted sites (sign-in, banks, government, the user's own sites) are
//! neither held as a source nor as a destination - except a frame inside
//! them, which is an ad, not the site.

use std::collections::{HashMap, HashSet};

use napi_derive::napi;
use sha3::{Digest, Sha3_256};

/// How long a click or key counts as the user's (Chromium's transient user activation).
const GESTURE_MS: f64 = 5000.0;
/// Sites in a row, with no gesture between, at which a chain is stopped.
const CHAIN_STOP: usize = 3;
/// How much earlier than its input-event the probe's press report may be stamped.
const PRESS_SLACK_MS: f64 = 50.0;

#[derive(Default, Clone)]
struct Press {
  at: f64,
  /// Site of the link pressed; empty for a control (button, form) or nothing.
  link: String,
  /// The press was on a control the page offers (button, form field, role=button).
  control: bool,
  /// The element under the pointer covered the whole page (an invisible layer).
  overlay: bool,
  /// The link's address changed between pointerdown and click.
  swapped: String,
}

#[derive(Default)]
struct Tab {
  input_at: f64,
  /// The last input was a key, not a click or tap.
  key: bool,
  press: Press,
  /// Pop-ups opened since the last gesture began.
  popups: u32,
  /// Sites this navigation chain has passed through, from where it started.
  chain: Vec<String>,
  /// Who started the chain: the user (typed, back/forward, a gesture) or the page.
  by_user: bool,
  /// Where the user meant to go, when they said (typed address or pressed link).
  meant: String,
  /// The site on show when the chain started.
  home: String,
  /// The page on show is an onion site.
  onion: bool,
  /// Sites since the user last started somewhere, across page loads: a
  /// sign-in or payment that comes back to one of them by itself (an
  /// auto-submitted form, a server redirect) is the same errand.
  journey: Vec<String>,
  journey_at: f64,
}

/// How long an errand the user started may keep coming back by itself.
const JOURNEY_MS: f64 = 120_000.0;

#[napi]
pub struct Guard {
  tabs: HashMap<u32, Tab>,
  trusted: HashSet<String>,
  offenders: HashSet<String>,
  onions: Vec<String>,
}

fn is_onion(site: &str) -> bool { site.ends_with(".onion") }

#[napi]
impl Guard {
  #[napi(constructor)]
  pub fn new() -> Self {
    Guard { tabs: HashMap::new(), trusted: HashSet::new(), offenders: HashSet::new(), onions: Vec::new() }
  }

  /// Sites never held, as a source or a destination (replaces the set).
  #[napi]
  pub fn set_trusted(&mut self, sites: Vec<String>) { self.trusted = sites.into_iter().collect(); }

  #[napi]
  pub fn trust(&mut self, site: String) { self.trusted.insert(site); }

  /// Onion addresses the user knows (bookmarks, history), for lookalikes.
  #[napi]
  pub fn set_onions(&mut self, hosts: Vec<String>) {
    // Onion keys are ASCII; anything else would only break the byte slicing below.
    self.onions = hosts.into_iter().filter(|h| h.is_ascii()).collect();
  }

  /// A real click, tap or key in the tab (Electron's input-event, never page script).
  #[napi]
  pub fn input(&mut self, tab: u32, now: f64, key: bool) {
    let t = self.tabs.entry(tab).or_default();
    if now - t.input_at > GESTURE_MS { t.popups = 0; }
    t.input_at = now;
    t.key = key;
  }

  /// What the user pressed, from the page probe: `link` the pressed link's
  /// site ("" for none), `swapped` the site its address became at click.
  #[napi]
  pub fn pressed(&mut self, tab: u32, now: f64, link: String, control: bool, overlay: bool, swapped: String) {
    let t = self.tabs.entry(tab).or_default();
    t.press = Press { at: now, link, control, overlay, swapped };
    t.popups = 0;
  }

  /// The browser itself started a load (address bar, bookmark, back/forward,
  /// "Go there"): a new chain, the user's own, meant for `site`.
  #[napi]
  pub fn typed(&mut self, tab: u32, now: f64, site: String) {
    let t = self.tabs.entry(tab).or_default();
    t.chain = vec![site.clone()];
    t.by_user = true;
    t.journey = vec![t.home.clone(), site.clone()];
    t.journey_at = now;
    t.meant = site;
  }

  /// A page committed: the chain ends where it landed.
  #[napi]
  pub fn committed(&mut self, tab: u32, site: String) {
    let t = self.tabs.entry(tab).or_default();
    t.onion = is_onion(&site);
    t.home = site.clone();
    t.chain = vec![site];
    t.by_user = false;
    t.meant.clear();
  }

  #[napi]
  pub fn close(&mut self, tab: u32) { self.tabs.remove(&tab); }

  fn gesture(t: &Tab, now: f64) -> bool { t.input_at > 0.0 && now - t.input_at <= GESTURE_MS }

  /// The probe's report belongs to the latest input, not an earlier one: a
  /// click inside a frame (a video player) reaches no top-frame probe.
  fn fresh(t: &Tab, now: f64) -> bool { now - t.press.at <= GESTURE_MS && t.press.at + PRESS_SLACK_MS >= t.input_at }

  /// A page asks for a pop-up to `to`. "allow" or "block".
  #[napi]
  pub fn popup(&mut self, tab: u32, now: f64, from: String, to: String) -> String {
    let trusted_from = self.trusted.contains(&from);
    let trusted_to = self.trusted.contains(&to);
    let t = self.tabs.entry(tab).or_default();
    let gesture = Self::gesture(t, now);
    let press = if Self::fresh(t, now) { t.press.clone() } else { Press::default() };
    let allow = if !gesture {
      false
    } else if trusted_from || trusted_to {
      true
    } else if t.popups > 0 {
      false                                       // one per gesture
    } else if press.overlay {
      false
    } else if !press.link.is_empty() {
      // A link opening in a new tab: where it says, or the opener's own site.
      to.is_empty() || to == press.link || to == from || to == press.swapped
    } else {
      // A control (button) may open a window of any site; a press on
      // nothing in particular, only one of the page's own.
      press.control || to.is_empty() || to == from
    };
    if allow { t.popups += 1; }
    else if !from.is_empty() { self.offenders.insert(from); }
    (if allow { "allow" } else { "block" }).into()
  }

  /// The tab is asked to go `from` -> `to` (sites; `to_host` the full host,
  /// for onion checks). `kind`: "page" (the page itself), "frame" (another
  /// site's frame inside it), "opener" (a window it opened), "redirect" (the
  /// server). Returns "allow", "ask" or "stop".
  #[napi]
  pub fn navigate(&mut self, tab: u32, now: f64, from: String, to: String, to_host: String, kind: String) -> String {
    let was_user = self.tabs.get(&tab).map(|t| t.by_user).unwrap_or(false);
    let verdict = self.judge(tab, now, &from, &to, &to_host, &kind);
    let t = self.tabs.entry(tab).or_default();
    if verdict == "allow" {
      if t.chain.last() != Some(&to) { t.chain.push(to.clone()); }
      if t.by_user && !was_user && kind == "page" { t.journey = vec![from.clone()]; t.journey_at = now; }
      if !t.journey.contains(&to) { t.journey.push(to.clone()); }
    } else if verdict == "stop" && !from.is_empty() {
      self.offenders.insert(from);
    }
    verdict.into()
  }

  fn judge(&mut self, tab: u32, now: f64, from: &str, to: &str, to_host: &str, kind: &str) -> &'static str {
    let lookalike = is_onion(to_host) && self.lookalike(to_host);
    let offender = self.offenders.contains(from);
    let trusted_from = self.trusted.contains(from);
    let trusted_to = self.trusted.contains(to);
    let t = self.tabs.entry(tab).or_default();
    if lookalike { return "ask"; }
    if from == to || from.is_empty() || to.is_empty() { return "allow"; }
    let gesture = Self::gesture(t, now);
    let back_home = (!t.home.is_empty() && to == t.home) ||
      (now - t.journey_at <= JOURNEY_MS && t.journey.iter().any(|s| s == to));

    // Another site's frame: an ad, whatever site it is inside.
    if kind == "frame" { return if gesture && !t.press.overlay { "allow" } else { "stop" }; }
    // A window this tab opened, moving the tab behind it: tab-under, unless
    // it brings the tab back to its own site (checkouts) or somewhere trusted.
    if kind == "opener" { return if back_home || trusted_to { "allow" } else { "stop" }; }

    if kind == "redirect" {
      // The server's word, in a chain already let through.
      if t.onion && !is_onion(to) && !t.by_user { return "ask"; }
      if t.by_user || trusted_from || trusted_to || back_home { return "allow"; }
      let distinct: HashSet<&str> = t.chain.iter().map(|s| s.as_str()).chain(std::iter::once(to)).collect();
      return if distinct.len() >= CHAIN_STOP { "stop" } else { "allow" };
    }

    // The page itself ("page").
    if trusted_from || trusted_to || back_home { return "allow"; }
    if gesture {
      let press = &t.press;
      let recent = Self::fresh(t, now);
      // Its pop-up already spent this gesture: tab-under.
      if t.popups > 0 && !(recent && to == press.link) { return "stop"; }
      if recent {
        if press.overlay { return "stop"; }
        if !press.swapped.is_empty() && to == press.swapped && press.swapped != press.link { return "stop"; }
        if !press.link.is_empty() {
          if to == press.link { t.by_user = true; t.meant = to.to_string(); return "allow"; }
          return "stop";
        }
        if press.control { t.by_user = true; return if t.onion && !is_onion(to) { "ask" } else { "allow" }; }
        // A press on nothing in particular: the page's own idea.
        return "stop";
      }
      // A key (Enter in a field, a shortcut): the user's.
      if t.key {
        t.by_user = true;
        return if t.onion && !is_onion(to) { "ask" } else { "allow" };
      }
      // A click the page's probe never saw (inside a frame): the page's own idea.
      return "stop";
    }
    // No gesture at all.
    if offender || t.chain.len() + 1 >= CHAIN_STOP { return "stop"; }
    "ask"
  }

  /// An onion address that is not valid v3, or looks like one the user knows
  /// (same first or last six characters of the key, a different key).
  fn lookalike(&self, host: &str) -> bool {
    let label = host.trim_end_matches(".onion").rsplit('.').next().unwrap_or("");
    if self.onions.iter().any(|k| k.trim_end_matches(".onion").rsplit('.').next() == Some(label)) { return false; }
    if !valid_v3(label) { return true; }
    self.onions.iter().any(|known| {
      let k = known.trim_end_matches(".onion").rsplit('.').next().unwrap_or("");
      k.len() == 56 && k != label && (k[..6] == label[..6] || k[48..54] == label[48..54])
    })
  }
}

/// A v3 onion address: 56 base32 characters encoding key, checksum, version 3.
pub fn valid_v3(label: &str) -> bool {
  if label.len() != 56 { return false; }
  let mut bits: u64 = 0;
  let mut n = 0;
  let mut out = Vec::with_capacity(35);
  for c in label.bytes() {
    let v = match c { b'a'..=b'z' => c - b'a', b'2'..=b'7' => c - b'2' + 26, _ => return false };
    bits = (bits << 5) | v as u64;
    n += 5;
    if n >= 8 { n -= 8; out.push((bits >> n) as u8); }
  }
  if out.len() != 35 || out[34] != 3 { return false; }
  let mut h = Sha3_256::new();
  h.update(b".onion checksum");
  h.update(&out[..32]);
  h.update([3u8]);
  let sum = h.finalize();
  sum[0] == out[32] && sum[1] == out[33]
}

#[cfg(test)]
mod tests {
  use super::*;
  const T: u32 = 1;
  // Tor Project's v3 onion.
  const TOR: &str = "2gzyxa5ihm7nsggfxnu52rck2vv4rvmdlkiu3zzui5du4xyclen53wid.onion";

  fn at(g: &mut Guard, site: &str) { g.committed(T, site.into()); }
  fn nav(g: &mut Guard, now: f64, to: &str, kind: &str) -> String {
    let from = g.tabs.get(&T).map(|t| t.home.clone()).unwrap_or_default();
    g.navigate(T, now, from, to.into(), to.into(), kind.into())
  }

  #[test]
  fn link_click_goes_where_it_says() {
    let mut g = Guard::new();
    at(&mut g, "a.com");
    g.input(T, 1000.0, false);
    g.pressed(T, 1000.0, "b.com".into(), false, false, "".into());
    assert_eq!(nav(&mut g, 1100.0, "b.com", "page"), "allow");
  }

  #[test]
  fn click_on_nothing_is_not_a_reason_to_leave() {
    let mut g = Guard::new();
    at(&mut g, "a.com");
    g.input(T, 1000.0, false);
    g.pressed(T, 1000.0, "".into(), false, false, "".into());
    assert_eq!(nav(&mut g, 1100.0, "ads.net", "page"), "stop");
  }

  #[test]
  fn swapped_link_and_overlay_are_stopped() {
    let mut g = Guard::new();
    at(&mut g, "a.com");
    g.input(T, 1000.0, false);
    g.pressed(T, 1000.0, "a.com".into(), false, false, "ads.net".into());
    assert_eq!(nav(&mut g, 1100.0, "ads.net", "page"), "stop");
    g.input(T, 9000.0, false);
    g.pressed(T, 9000.0, "b.com".into(), false, true, "".into());
    assert_eq!(nav(&mut g, 9100.0, "b.com", "page"), "stop");
  }

  #[test]
  fn tab_under_is_stopped_but_its_popup_allowed() {
    let mut g = Guard::new();
    at(&mut g, "a.com");
    g.input(T, 1000.0, false);
    g.pressed(T, 1000.0, "a.com".into(), false, false, "".into());
    assert_eq!(g.popup(T, 1050.0, "a.com".into(), "a.com".into()), "allow");
    assert_eq!(nav(&mut g, 1200.0, "ads.net", "page"), "stop");
    assert_eq!(nav(&mut g, 1300.0, "ads.net", "opener"), "stop");
  }

  #[test]
  fn popups_need_a_gesture_and_one_each() {
    let mut g = Guard::new();
    at(&mut g, "a.com");
    assert_eq!(g.popup(T, 500.0, "a.com".into(), "ads.net".into()), "block");
    g.input(T, 1000.0, false);
    g.pressed(T, 1000.0, "".into(), true, false, "".into());
    assert_eq!(g.popup(T, 1010.0, "a.com".into(), "pay.com".into()), "allow");
    assert_eq!(g.popup(T, 1020.0, "a.com".into(), "ads.net".into()), "block");
    g.input(T, 9000.0, false);
    g.pressed(T, 9000.0, "".into(), false, false, "".into());
    assert_eq!(g.popup(T, 9010.0, "a.com".into(), "ads.net".into()), "block");
  }

  #[test]
  fn no_gesture_asks_and_chains_stop() {
    let mut g = Guard::new();
    at(&mut g, "a.com");
    assert_eq!(nav(&mut g, 100.0, "b.com", "page"), "ask");
    g.typed(T, 150.0, "short.ly".into());
    assert_eq!(g.navigate(T, 200.0, "short.ly".into(), "dest.com".into(), "dest.com".into(), "redirect".into()), "allow");
    at(&mut g, "x.com");
    g.navigate(T, 300.0, "x.com".into(), "y.com".into(), "y.com".into(), "redirect".into());
    assert_eq!(g.navigate(T, 310.0, "y.com".into(), "z.com".into(), "z.com".into(), "redirect".into()), "stop");
  }

  #[test]
  fn frames_cannot_move_the_tab_and_trust_does_not_cover_them() {
    let mut g = Guard::new();
    g.set_trusted(vec!["bank.com".into()]);
    at(&mut g, "bank.com");
    assert_eq!(nav(&mut g, 100.0, "ads.net", "frame"), "stop");
    assert_eq!(nav(&mut g, 100.0, "other.com", "page"), "allow");
  }

  #[test]
  fn sign_in_round_trip_is_allowed() {
    let mut g = Guard::new();
    at(&mut g, "shop.com");
    g.input(T, 1000.0, false);
    g.pressed(T, 1000.0, "".into(), true, false, "".into());
    assert_eq!(nav(&mut g, 1100.0, "idp.com", "page"), "allow");
    assert_eq!(g.navigate(T, 1200.0, "idp.com".into(), "shop.com".into(), "shop.com".into(), "redirect".into()), "allow");
  }

  #[test]
  fn auto_submitted_return_after_sign_in_is_allowed() {
    let mut g = Guard::new();
    at(&mut g, "shop.com");
    g.input(T, 1000.0, false);
    g.pressed(T, 1000.0, "".into(), true, false, "".into());
    assert_eq!(nav(&mut g, 1100.0, "idp.com", "page"), "allow");
    at(&mut g, "idp.com");
    assert_eq!(nav(&mut g, 30_000.0, "ads.net", "page"), "ask");
    assert_eq!(nav(&mut g, 30_000.0, "shop.com", "page"), "allow");
  }

  #[test]
  fn a_click_inside_a_frame_is_not_a_reason_to_leave() {
    let mut g = Guard::new();
    at(&mut g, "a.com");
    g.input(T, 1000.0, false);
    g.pressed(T, 1000.0, "b.com".into(), false, false, "".into());
    // A later click lands in a frame: no press report for it.
    g.input(T, 3000.0, false);
    assert_eq!(nav(&mut g, 3100.0, "b.com", "page"), "stop");
    assert_eq!(nav(&mut g, 3100.0, "ads.net", "page"), "stop");
    assert_eq!(g.popup(T, 3100.0, "a.com".into(), "ads.net".into()), "block");
    // A key is still the user's.
    g.input(T, 4000.0, true);
    assert_eq!(nav(&mut g, 4100.0, "c.com", "page"), "allow");
  }

  #[test]
  fn onion_checks() {
    assert!(valid_v3(TOR.trim_end_matches(".onion")));
    assert!(!valid_v3(&TOR.trim_end_matches(".onion").replace('2', "3")));
    let mut g = Guard::new();
    g.set_onions(vec![TOR.into()]);
    at(&mut g, TOR);
    assert_eq!(nav(&mut g, 100.0, "example.com", "redirect"), "ask");
    let fake = format!("{}aaaa{}", &TOR[..6], &TOR[10..]);
    assert_eq!(g.navigate(T, 200.0, "x.com".into(), fake.clone(), fake, "page".into()), "ask");
    // A short label that is the end of a known key is not that key.
    let tail = format!("{}.onion", &TOR[50..56]);
    assert!(g.lookalike(&tail));
    assert!(!g.lookalike(TOR));
    // Non-ASCII hosts are dropped, not sliced.
    g.set_onions(vec!["é".repeat(30), TOR.into()]);
    assert_eq!(g.onions.len(), 1);
  }
}
