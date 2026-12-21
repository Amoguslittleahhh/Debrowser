'use strict';

/**
 * Tier transitions: the concrete actions behind each resource level.
 *
 * The ladder is deliberately graduated rather than binary. Chrome's model is
 * essentially "resident or discarded"; the useful states are in between, and
 * they differ in *what* they cost the user to undo:
 *
 *   WARM      timers throttled. Undo cost: nothing.
 *   COLD      no renderer action; marks the tab as a discard candidate. See
 *             the note in `demote` - forcing a collection here was measured
 *             and cost more than it saved.
 *   FROZEN    page's task queues stopped. CPU falls to ~0 while the heap, DOM
 *             and compositor tiles survive intact. Undo cost: one CDP round
 *             trip, imperceptible. Note this tier *costs* a few megabytes
 *             rather than saving any - it also stops the renderer tasks that
 *             reclaim memory in the background - so the governor applies it
 *             only to tabs still consuming CPU out of sight.
 *   HIBERNATED frozen, then the renderer's cold pages handed to the OS
 *             compressor. Undo cost: the pages fault back, measured at 4-12ms.
 *             Nothing is lost, which is what makes it the one reclaim available
 *             on a tab the protections refuse to destroy.
 *   DISCARDED renderer destroyed. Undo cost: a reload. Reserved for memory
 *             contention and for tabs left unvisited past `discardAfterMs`.
 *
 * Promotion always runs the inverse in the right order, and always completes
 * before the tab is shown.
 */

const { Tier, tierRank, isStopped } = require('../config');
const platform = require('../platform');

/**
 * Move a tab to a tier. Idempotent: re-applying the current tier is a no-op
 * apart from refreshing process priority, which other subsystems may have
 * changed underneath us.
 *
 * A demotion can stop short: freezing is refused, or the trim behind
 * HIBERNATED is unavailable. So `promote` and `demote` return *the tier the tab
 * actually reached*, never a success flag, and this is the one place that
 * records a tier change. Those paths used to assign `tab.tier` themselves and
 * report failure, which left the tab in a tier nobody was told about -
 * `tierChangedAt` stale, no `updated` event, and the governor's counters keyed
 * off a transition reported as not having happened.
 *
 * @param {object} tab
 * @param {string} target
 * @param {object} ctx - { cfg, ipcHub, log }
 * @returns {Promise<string|null>} the tier now in effect, or null if unmoved
 */
async function applyTier(tab, target, ctx) {
  const { cfg, log } = ctx;
  const current = tab.tier;
  if (current === target && target !== Tier.ACTIVE) {
    refreshPriority(tab, cfg);
    return null;
  }

  // `<=`, not `<`, and the difference is 400ms on the tab-switch path.
  //
  // ACTIVE is deliberately exempt from the early return above, so that
  // re-activating the foreground tab still re-asserts its priority and detaches
  // the protocol agents. But with a strict `<`, ACTIVE -> ACTIVE is not "going
  // up", so it fell through to `demote` - which captures page state, waits up
  // to 400ms for the renderer to answer, and on a page that never does, waits
  // all of it. Measured: switch p50 0.3ms, p95 401ms, the p95 being entirely
  // this. Nothing about re-activating the tab already in front of the user
  // needs a snapshot; that is what demotion takes one for.
  //
  // Every other same-tier case returned above, so this only ever routes ACTIVE
  // -> ACTIVE, where `promote` is a no-op that reaches the tier it started at
  // and is discarded as unmoved.
  const goingUp = tierRank(target) <= tierRank(current);
  // What it held before going down, for "gave back 240 MB" on the sleeping
  // tab (the strip's tooltip): read now, since a discarded tab has no
  // renderer left to measure.
  const heldMB = goingUp ? 0 : Math.round(tab.memNowMB ?? tab.rssMB ?? 0);
  const reached = goingUp
    ? await promote(tab, target, ctx)
    : await demote(tab, target, ctx).finally(() => { tab.freezing = false; });

  if (!reached || reached === current) return null;

  tab.tier = reached;
  tab.tierChangedAt = Date.now();
  if (reached === Tier.DISCARDED && heldMB > 0) tab.gaveBackMB = heldMB;
  else if (tierRank(reached) < tierRank(Tier.FROZEN)) tab.gaveBackMB = 0;
  log(`tab ${tab.id}: ${current} -> ${reached}`);
  tab.emit('updated');
  return reached;
}

/* ------------------------------------------------------------------ */
/* Promotion                                                           */
/* ------------------------------------------------------------------ */

async function promote(tab, target, ctx) {
  const { cfg, log } = ctx;

  // A discarded tab has no renderer at all; rebuild it first.
  if (!tab.isLive) {
    tab.realise();
    // `realise` restores navigation and sets its own provisional tier.
  }

  // Undo the trim before the unfreeze. On Linux this is a no-op - paged-out
  // memory faults back on its own, measured at 4-12ms - but the ordering is
  // what a platform needing a real undo would require, and getting it wrong
  // there means a restored tab that stays throttled.
  if (tab.tier === Tier.HIBERNATED) platform.untrimProcessMemory(tab.pid);

  // A demotion that has frozen the page and is still waiting on the trim -
  // 0.2-0.6s for an ordinary tab, nearly 3s for a 1GB one - has not recorded
  // the tier yet, so the check below would pass over it and leave a stopped
  // page on screen until the trim returned (measured 310ms). Thaw it now;
  // the demotion sees it was overtaken and leaves it alone.
  if (tab.freezing && tab.cdp) {
    tab.freezing = false;
    await tab.cdp.unfreeze();
  }

  // Undo freezing before anything else: a stopped page cannot run the script
  // that would repaint it, so showing it first would flash stale content.
  if (tab.cdp && tierRank(tab.tier) >= tierRank(Tier.FROZEN)) {
    // The answer matters. A CDP call that times out returns false, and
    // reporting the tier anyway recorded the tab as ACTIVE while its document
    // was still stopped - after which `tierRank(active) >= tierRank(FROZEN)` is
    // false, so no later promotion ever tried the unfreeze again and the tab
    // stayed dead for the rest of the session. Staying at the tier we are
    // actually in leaves the next tick free to retry, which is the same posture
    // freezing already takes when it fails.
    if (!await tab.cdp.unfreeze()) {
      log(`tab ${tab.id}: unfreeze did not take, staying ${tab.tier}`);
      return tab.tier;
    }
  }

  // The foreground tab needs no instrumentation: nothing freezes, collects or
  // measures it. Detaching stops the protocol agents Chromium instantiated
  // inside that renderer from doing any more work, and it guarantees the
  // governor has no channel open to the one page the user is actually looking
  // at. It does not hand their memory back: measured, five tabs attached once
  // and detached settled where five left attached did (365-366MB against
  // 362MB untouched). The memory is spent at the first attach, which is why
  // the governor attaches as rarely as it can (samplePerTabMetrics).
  if (target === Tier.ACTIVE && tab.cdp) {
    tab.cdp.detach();
  }

  // Out of efficiency mode at once, not at the next tick (governor,
  // applyEfficiency): on battery that is up to five seconds of a page in
  // front of the user running throttled.
  if (target === Tier.ACTIVE && tab.pid) platform.setEfficiency(tab.pid, false);

  // Note: background throttling is deliberately left to Chromium, which
  // already throttles a hidden page's timers and rAF on its own. Toggling
  // `setBackgroundThrottling` at runtime would add nothing on top of that -
  // a visible page is not throttled either way - while touching renderer
  // preferences on a page the governor may have just frozen.
  refreshPriority(tab, cfg, target);
  return target;
}

/* ------------------------------------------------------------------ */
/* Demotion                                                            */
/* ------------------------------------------------------------------ */

async function demote(tab, target, ctx) {
  const { cfg, ipcHub, log } = ctx;

  if (target === Tier.DISCARDED) {
    return discard(tab, ctx);
  }

  if (!tab.isLive) return null;

  refreshPriority(tab, cfg, target);

  // Re-snapshot scroll position and unsubmitted input on every step down,
  // while the page can still answer. A frozen page cannot reply, and by
  // discard time a tab usually is frozen, so the snapshot has to be taken
  // before that - and refreshed each step, because the page may have gone on
  // running (and the user may have typed into it) since the last one.
  //
  // This deliberately does not key off the ACTIVE -> WARM transition alone. A
  // tab opened in the background never makes that transition: it is realised
  // straight into WARM. Keying off it meant a background tab holding a filled-
  // in form was never snapshotted, so `hasDirtyInput` stayed false and the
  // protection against discarding unsubmitted input silently did not apply to
  // exactly the tabs most likely to be discarded.
  const from = tab.tier;
  await tab.capturePageState(ipcHub);
  if (superseded(tab, from)) return null;

  // COLD performs no action on the renderer, and that is deliberate rather
  // than unfinished. Forcing a collection here was measured as a net loss
  // (see CdpSession's header), and Chromium reclaims a backgrounded renderer
  // on its own, more deeply than a forced collection does. The tier exists to
  // mark a tab as having been idle long enough to be a discard candidate -
  // which is the reclaim that actually returns memory.

  // Only when the freeze step lies between where the tab is and where it is
  // going. A tab stepping from FROZEN to HIBERNATED has already been through
  // it, and freezing again would re-attach the debugger session the freeze
  // below deliberately detached - paying ~2.4MB inside the renderer, on the
  // tier whose entire purpose is to give memory back, moments before trimming.
  if (tierRank(target) >= tierRank(Tier.FROZEN) && tierRank(tab.tier) < tierRank(Tier.FROZEN)) {
    // Guarded like every other cdp use here. The `capturePageState` above is
    // awaited, which is all the time a renderer needs to die - and teardown
    // nulls `tab.cdp`, so this threw a TypeError straight out of the governor
    // tick. A tab with no renderer is already holding nothing, so there is
    // nothing to freeze and COLD is the honest answer.
    const frozen = tab.cdp ? await tab.cdp.freeze() : false;
    tab.freezing = frozen;
    // Shown while the freeze was in flight. The promotion that ran meanwhile
    // saw a tier below FROZEN and so did not unfreeze, which would leave the
    // page the user is now looking at stopped.
    if (superseded(tab, from)) return backOut(tab, { frozen });
    if (!frozen) {
      // Freezing is the one step that can legitimately fail (DevTools
      // attached, page in an unfreezable state such as holding a lock). Stay
      // at COLD rather than reporting a tier we are not actually in.
      log(`tab ${tab.id}: freeze refused; holding at cold`);
      // A timeout is reported as a refusal, but the command was sent and can
      // still land; nothing at COLD would thaw it. CDP keeps order, so this
      // undoes a late freeze and is a no-op on a page that never froze.
      tab.cdp?.unfreeze();
      return Tier.COLD;
    }

    // A frozen page stays frozen after the debugger goes away, so there is no
    // reason to keep a session open on it, and nothing is left attached to the
    // long tail of tabs that spend most of their life in this state. (It
    // does not return the ~0.7MB the attach cost the renderer - see promote.)
    // Unfreezing re-attaches on demand.
    tab.cdp.detach();
  }

  if (target === Tier.HIBERNATED) {
    // Strictly after the freeze. Trimming a page still running its own tasks
    // just means it faults everything straight back in, and the freeze is what
    // makes the pages cold enough to be worth taking.
    //
    // Deduplicating repeat trims of one renderer is `trimProcessMemory`'s job,
    // not this function's: a trim acts on a process, several tabs of a site
    // share one, and the tier ladder walks tabs. It reports 0 bytes for a
    // redundant call, which is a fine outcome here - null is the only refusal.
    const advised = await platform.trimProcessMemory(tab.pid, log);
    if (advised == null) {
      // Trimming is unavailable or was refused. The tab is frozen, which is a
      // legitimate tier, so report that rather than a state it is not in -
      // or, if it was shown while the trim was asked for, thaw it.
      if (superseded(tab, from)) return backOut(tab, { frozen: true });
      log(`tab ${tab.id}: trim unavailable; holding at frozen`);
      return Tier.FROZEN;
    }
    tab.trimmedAt = Date.now();
    // As after the freeze: the promotion that overtook this saw the tier we
    // started from, so the undo is ours to do.
    if (superseded(tab, from)) return backOut(tab, { frozen: true, trimmed: true });
  }

  return target;
}

/**
 * Destroy the renderer, keeping everything needed to rebuild the page.
 *
 * The capture happens *before* teardown and is bounded by a timeout: a page
 * blocked in its own script must not be able to stall the reclaim that is
 * trying to relieve memory pressure.
 */
async function discard(tab, ctx) {
  const { ipcHub, log } = ctx;

  // Refresh the snapshot only if the page can still answer. A frozen tab
  // already has one, taken when it was demoted to COLD.
  // Only an unstopped page can answer; a hibernated one is as mute as a frozen
  // one and already had its snapshot taken on the way down.
  const from = tab.tier;
  if (!isStopped(tab.tier)) {
    try {
      await tab.capturePageState(ipcHub);
    } catch (err) {
      log(`tab ${tab.id}: page state capture failed: ${err.message}`);
    }
    if (superseded(tab, from)) return null;
  }

  tab.captureNavigation();

  // Started playing sound, or was given the camera or microphone, while the
  // snapshot was taken: no longer a tab to discard.
  if (tab.audible || tab.capturing || tab.signingIn) {
    log(`tab ${tab.id}: discard cancelled, now audible, capturing or signing in`);
    return tab.tier;
  }

  if (tab.hasDirtyInput) {
    // The snapshot revealed unsubmitted input after all. Freezing keeps the
    // page perfectly intact at near-zero CPU, so take that instead and lose
    // nothing; the memory stays, and that is the correct trade.
    log(`tab ${tab.id}: discard cancelled, holds unsubmitted input`);
    if (isStopped(tab.tier)) return tab.tier;       // already stopped; leave it there
    const frozen = tab.cdp ? await tab.cdp.freeze() : false;
    if (superseded(tab, from)) return backOut(tab, { frozen });
    return frozen ? Tier.FROZEN : tab.tier;
  }

  // A stopped tab skipped the capture above and with it the check after it.
  if (superseded(tab, from)) return null;
  tab.teardownView();
  return Tier.DISCARDED;
}

/**
 * Whether a demotion was overtaken while it awaited the page. The capture can
 * take up to its timeout, and the user can switch to the tab in that window;
 * carrying on would freeze or tear down the page now on screen. Returning null
 * from the step reports the tab as unmoved, which is what it should be.
 */
function superseded(tab, from) {
  return tab.visible || tab.activating === true || tab.tier !== from;
}

/** Undo what a superseded demotion had done so far, and report no move. */
async function backOut(tab, { frozen = false, trimmed = false } = {}) {
  if (trimmed) platform.untrimProcessMemory(tab.pid);
  // Unless the promotion that overtook us has already thawed it.
  if (frozen && tab.freezing) await tab.cdp?.unfreeze();
  return null;
}

/* ------------------------------------------------------------------ */

/**
 * Process priority for a tier. Background renderers are niced *down*, which
 * needs no privileges on any platform, and is what actually leaves CPU
 * headroom for whatever the user is looking at.
 */
function refreshPriority(tab, cfg, tier = tab.tier) {
  if (!tab.pid) return;
  if (tab.boosted) return; // the boost controller owns this tab's priority

  // In efficiency mode (battery mode, background) the helper has put it in
  // Windows' idle class, which is half of what that mode is; the usual
  // background priority would take it out again on the next pass.
  const priority = tier === Tier.ACTIVE
    ? cfg.boost.niceForeground
    : platform.isWindows && platform.efficiencyOf(tab.pid) ? 19 : cfg.boost.niceBackground;

  platform.setProcessPriority(tab.pid, priority);
  tab.priority = priority;
}

module.exports = { applyTier, refreshPriority };
