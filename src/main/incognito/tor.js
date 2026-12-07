'use strict';

/**
 * Tor, as a child of the incognito process.
 *
 * Incognito's traffic goes to one SOCKS port, and this is what listens on it.
 * Tor is started from the Expert Bundle that `tools/tor/fetch-tor.js` downloaded
 * and verified against the Tor Project's signing key; nothing here fetches or
 * trusts anything on its own.
 *
 * Owned tightly, because a Tor that outlives the browser, or a browser that
 * carries on without Tor, are both failures:
 *
 *   - `__OwningControllerProcess` makes Tor exit if this process dies, however
 *     it dies - a crash, a kill, the tripwire.
 *   - Its data directory is inside this run's session directory, so the reaper
 *     that deletes the private profile deletes Tor's state with it.
 *   - Until Tor reports 100%, the proxy port answers nothing useful and every
 *     request fails. There is no "direct until Tor is ready".
 *
 * Progress comes from Tor's own log on stdout ("Bootstrapped 45% (...)"),
 * which needs no connection to read. The control port is used for what only
 * it can do: asking the network whether this Tor is obsolete, and asking for
 * new circuits.
 */

const fs = require('fs');
const net = require('net');
const path = require('path');
const { spawn } = require('child_process');

/** Where the unpacked bundle lives: beside the app when installed, vendor/ in a checkout. */
function bundleDir() {
  if (process.resourcesPath && __dirname.includes(`app.asar${path.sep}`)) {
    return path.join(process.resourcesPath, 'tor');
  }
  return path.join(__dirname, '..', '..', '..', 'vendor', 'tor', `${process.platform}-${process.arch}`);
}

const exe = (name) => (process.platform === 'win32' ? `${name}.exe` : name);

/** How long a bootstrap may sit at one percentage before it is reported as stuck. */
const STALL_MS = 45_000;

/**
 * The torrc lines every Tor here runs with, whichever process starts it.
 *
 * `socks` and `control` are where it listens: TCP on loopback when this
 * process starts Tor, Unix sockets in its directory when the Linux launcher
 * does (the browser is then in a namespace that cannot reach a TCP port
 * outside it). `owner` is the browser's pid: Tor exits when it does.
 */
/** The pool slot site icons are fetched through; see circuits.js. */
const ICON_SLOT = 1;

function baseConfig({ dir, socks, control, controlFile = null, owner, extra = [] }) {
  return [
    // One line per port of the pool: each is its own isolation boundary.
    // Slot 1 carries every tab's site icons (circuits.js), so on its own it
    // put one exit in sight of the icons of every site open in every tab -
    // linking the tabs the pool keeps apart. It isolates by destination
    // instead: each site's icon goes over a circuit of that site's own.
    // SessionGroup is the slot's own number: the same isolation Tor gives
    // each port by default, but named, so a stream event says which slot -
    // and so which tab - it belongs to (the circuit panel, circuitFor).
    ...[].concat(socks).map((s, i) => `SocksPort ${s} SessionGroup=${i}${i === ICON_SLOT ? ' IsolateDestAddr' : ''}`),
    // Loopback or a Unix socket, authenticated with a cookie only this user
    // can read.
    `ControlPort ${control}`,
    ...(controlFile ? [`ControlPortWriteToFile ${controlFile}`] : []),
    'CookieAuthentication 1',
    `CookieAuthFile ${dir}/control-cookie`,
    `DataDirectory ${dir}/data`,
    `__OwningControllerProcess ${owner}`,
    'ClientOnly 1',
    'AvoidDiskWrites 1',
    // The GeoIP databases are not shipped: a client does not need them, and
    // they are 25 MB. Pointing at a file that does not exist is how Tor is
    // told there is none.
    `GeoIPFile ${dir}/no-geoip`,
    `GeoIPv6File ${dir}/no-geoip6`,
    'Log notice stdout',
    ...extra
  ];
}

/**
 * The torrc for the Linux launcher, with its placeholders: "@DIR@" becomes the
 * run's Tor directory and "@PID@" the browser's pid, both known only to the
 * launcher at the moment it starts Tor.
 */
function launcherTemplate(extra = []) {
  const { POOL_SIZE } = require('./mode');
  const socks = Array.from({ length: POOL_SIZE }, (_, i) => `unix:@DIR@/socks-${i}`);
  return `${baseConfig({
    dir: '@DIR@', socks, control: 'unix:@DIR@/control', owner: '@PID@', extra
  }).join('\n')}\n`;
}

class Tor {
  /**
   * @param {object} deps
   * @param {object} deps.ctx     - incognito context (sessionDir, proxyPort)
   * @param {(status: object) => void} deps.onStatus
   * @param {Function} [deps.log]
   */
  constructor({ ctx, onStatus = () => {}, log = () => {} }) {
    this.ctx = ctx;
    this.onStatus = onStatus;
    this.log = log;
    this.dir = path.join(ctx.sessionDir, 'tor');
    this.child = null;
    this.controlPort = null;
    /**
     * Set when the Linux launcher started Tor outside the namespace: its pid,
     * and the file its log goes to. This process then follows Tor rather than
     * owning it, and cannot restart it - a Tor started from inside the
     * namespace would have no network at all.
     */
    this.attached = process.env.DEBROWSER_TOR_DIR && process.env.DEBROWSER_TOR_PID
      ? { pid: Number(process.env.DEBROWSER_TOR_PID), dir: process.env.DEBROWSER_TOR_DIR }
      : null;
    if (this.attached) this.dir = this.attached.dir;
    this.logOffset = 0;
    this.followTimer = null;
    this.status = {
      state: 'idle',          // idle | starting | bootstrapping | ready | failed | stopped
      progress: 0,
      tag: null,
      summary: null,
      warning: null,
      version: null,
      recommended: null,      // what the network says of this version, once asked
      transport: 'direct'
    };
    this.stallTimer = null;
    this.stopping = false;
    /** Whether this Tor ever finished connecting: only then is its state worth keeping. */
    this.everReady = false;
    /**
     * Set by the owner: `() => ({ command, lines })` for the bridges to move to
     * when the first ones make no progress (bridges.fallbackCommand), or null
     * when there is nothing to move to. Tried once per start.
     */
    this.fallback = null;
    this.fellBack = null;
  }

  /** `{available, reason}` - whether there is a Tor to start at all. */
  capability() {
    const binary = path.join(bundleDir(), exe('tor'));
    if (!fs.existsSync(binary)) {
      return {
        available: false,
        reason: process.resourcesPath && __dirname.includes('app.asar')
          ? `Tor is missing from this build (${binary})`
          : 'Tor is not unpacked (node tools/tor/fetch-tor.js)'
      };
    }
    return { available: true, reason: null };
  }

  set(patch) {
    Object.assign(this.status, patch);
    if (this.status.state === 'ready') this.watchStreams();
    this.onStatus({ ...this.status });
  }

  /** The torrc. Written, not passed as arguments, so it can be read back when something goes wrong. */
  config() {
    return `${baseConfig({
      dir: this.dir,
      socks: (this.ctx.poolPorts || [this.ctx.proxyPort]).map((port) => `127.0.0.1:${port}`),
      // Tor picks the control port and writes it to a file, so nothing
      // guesses at it.
      control: 'auto',
      controlFile: path.join(this.dir, 'control-port'),
      owner: process.pid,
      extra: this.extraConfig ? this.extraConfig() : []
    }).join('\n')}\n`;
  }

  /**
   * Follow a Tor the launcher started: its log for progress, its pid for
   * whether it is still there.
   */
  follow() {
    this.set({ state: 'starting', progress: 0, summary: 'Starting Tor', warning: null,
               transport: this.plannedTransport() });
    const logFile = path.join(this.dir, 'tor.log');
    const tick = () => {
      try {
        process.kill(this.attached.pid, 0);
      } catch {
        clearInterval(this.followTimer);
        this.followTimer = null;
        this.set({ state: this.stopping ? 'stopped' : 'failed', warning: this.status.warning || 'Tor exited' });
        return;
      }
      let size = 0;
      try { size = fs.statSync(logFile).size; } catch { return; }
      if (size <= this.logOffset) return;
      const fd = fs.openSync(logFile, 'r');
      const chunk = Buffer.alloc(size - this.logOffset);
      fs.readSync(fd, chunk, 0, chunk.length, this.logOffset);
      fs.closeSync(fd);
      this.logOffset = size;
      for (const line of chunk.toString().split('\n')) this.line(line.trim());
    };
    this.followTimer = setInterval(tick, 250);
    if (typeof this.followTimer.unref === 'function') this.followTimer.unref();
    tick();
    this.armStall();
    return true;
  }

  start() {
    if (this.attached) return this.follow();
    const cap = this.capability();
    if (!cap.available) {
      this.set({ state: 'failed', warning: cap.reason });
      return false;
    }
    if (this.child) return true;
    this.stopping = false;
    this.fellBack = null;

    fs.mkdirSync(path.join(this.dir, 'data'), { recursive: true, mode: 0o700 });
    const torrc = path.join(this.dir, 'torrc');
    fs.writeFileSync(torrc, this.config(), { mode: 0o600 });

    const dir = bundleDir();
    const env = { ...process.env };
    // The bundle carries its own OpenSSL and libevent beside the binary.
    if (process.platform === 'linux') env.LD_LIBRARY_PATH = dir;
    if (process.platform === 'darwin') env.DYLD_LIBRARY_PATH = dir;

    this.set({ state: 'starting', progress: 0, tag: null, summary: 'Starting Tor', warning: null,
               transport: this.plannedTransport() });
    try {
      this.child = spawn(path.join(dir, exe('tor')), ['-f', torrc], {
        cwd: dir, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true
      });
    } catch (err) {
      this.set({ state: 'failed', warning: `Tor could not start: ${err.message}` });
      return false;
    }

    let buffer = '';
    const onData = (chunk) => {
      buffer += chunk.toString();
      let nl;
      while ((nl = buffer.indexOf('\n')) !== -1) {
        this.line(buffer.slice(0, nl).trim());
        buffer = buffer.slice(nl + 1);
      }
    };
    this.child.stdout.on('data', onData);
    this.child.stderr.on('data', onData);
    this.child.on('error', (err) => this.set({ state: 'failed', warning: `Tor could not start: ${err.message}` }));
    this.child.on('exit', (code, signal) => {
      this.child = null;
      this.controlPort = null;
      clearTimeout(this.stallTimer);
      if (this.stopping) {
        this.set({ state: 'stopped' });
      } else {
        this.set({ state: 'failed', warning: this.status.warning || `Tor exited (${signal || code})` });
      }
    });
    this.armStall();
    return true;
  }

  /** One line of Tor's log. */
  line(text) {
    if (!text) return;
    const version = /Tor (\d+\.\d+\.\d+\.\d+)/.exec(text);
    if (version && !this.status.version) this.status.version = version[1];

    const boot = /Bootstrapped (\d+)% \(([^)]+)\): (.*)$/.exec(text);
    if (boot) {
      const progress = Number(boot[1]);
      // A complaint from before Tor got further is about something it has
      // since got past - with bridges raced, usually one dead bridge while
      // another connected - and left on screen it read as the reason for a
      // stall it had nothing to do with.
      const moved = progress > (this.status.progress || 0);
      this.set({
        state: progress >= 100 ? 'ready' : 'bootstrapping',
        progress,
        tag: boot[2],
        summary: boot[3],
        warning: progress >= 100 || moved ? null : this.status.warning
      });
      if (progress >= 100) {
        this.everReady = true;
        clearTimeout(this.stallTimer);
        this.askVersionStatus();
        this.learnTransport();
      } else {
        this.armStall();
      }
      return;
    }
    if (/\[(warn|err)\]/.test(text)) {
      // Kept for the bootstrap page: "stuck at 10%" means nothing to anyone,
      // and Tor's own last complaint usually names the reason.
      const message = text.replace(/^.*\[(warn|err)\]\s*/, '');
      // A transport program that ended cleanly was replaced (fallBack), not lost.
      // One bad descriptor (Tor's "Bogus ed25519 key in microdesc", "Unable
      // to parse microdescriptor") is dropped and fetched again; it says
      // nothing about why Tor would not connect.
      if (!/running Tor as root|GeoIP|died in state Completed|terminated with status code 0|in microdesc|microdescriptor/i.test(message)) {
        this.status.warning = message;
      }
      // Once: Tor logs a taken port several times, and each report moved the
      // port and restarted Tor again, using up every move on one collision.
      if (/Could not bind to/.test(message) && this.status.state !== 'failed') {
        this.set({ state: 'failed', warning: message });
      }
    }
    this.log('tor', text);
  }

  /** The Bridge lines this Tor was configured with, read back from its torrc. */
  bridgeLines() {
    if (this.fellBack) return this.fellBack;
    try {
      return fs.readFileSync(path.join(this.dir, 'torrc'), 'utf8').split('\n').filter((l) => l.startsWith('Bridge '));
    } catch {
      return [];
    }
  }

  /** What the connection goes through, as far as is known before it is up. */
  plannedTransport() {
    const used = [...new Set(this.bridgeLines().map((l) => l.split(/\s+/)[1]))];
    return used.length ? used.join(' or ') : 'direct';
  }

  /**
   * Which bridge actually carried the connection, once there is one: the first
   * hop of a built circuit, matched against the configured bridge lines.
   */
  async learnTransport() {
    const lines = this.bridgeLines();
    if (!lines.length) { this.set({ transport: 'direct' }); return; }
    try {
      const [reply] = await this.control(['GETINFO circuit-status']);
      for (const row of reply) {
        const hop = /\bBUILT (\$[0-9A-F]{40}[~=][^,\s]*)/.exec(row);
        const transport = hop && require('./bridges').transportFor(hop[1], lines);
        if (transport) { this.set({ transport }); return; }
      }
    } catch (err) {
      this.log('tor', `could not tell which bridge connected: ${err.message}`);
    }
  }

  /** Report a bootstrap that has stopped moving, rather than spinning forever. */
  armStall() {
    clearTimeout(this.stallTimer);
    this.stallTimer = setTimeout(() => {
      // A Tor the Linux launcher started is ours to watch too, though not our
      // child: without it the "no progress" warning, and its Retry, never came.
      if (this.status.state === 'ready' || (!this.child && !this.attached)) return;
      if (this.fallBack()) return;
      this.set({
        warning: this.status.warning ||
          `Stuck at ${this.status.progress}% for ${Math.round(STALL_MS / 1000)} seconds. ` +
          'Your network may be blocking Tor.'
      });
    }, STALL_MS);
    if (typeof this.stallTimer.unref === 'function') this.stallTimer.unref();
  }

  /**
   * The bridges in use made no progress: move to the fallback ones, once,
   * without restarting Tor - what it has fetched so far is kept. Snowflake
   * stalls where WebRTC is blocked, and nothing about that fixes itself.
   * Returns whether it moved.
   */
  fallBack() {
    if (this.fellBack || !this.fallback) return false;
    const next = this.fallback();
    if (!next || !next.command) return false;
    this.fellBack = next.lines.filter((l) => l.startsWith('Bridge '));
    this.log('tor', `no progress at ${this.status.progress}%; trying the other built-in bridges`);
    this.set({ summary: 'Trying other bridges', warning: null, transport: this.plannedTransport() });
    this.control([next.command]).then(([reply]) => {
      if (!reply.some((l) => l.startsWith('250'))) throw new Error(reply.join(' '));
    }).catch((err) => {
      this.log('tor', `could not switch bridges: ${err.message}`);
    });
    this.armStall();
    return true;
  }

  /* ---------------------------------------------------------------- */
  /* Control port                                                      */
  /* ---------------------------------------------------------------- */

  /**
   * Send commands to the control port and collect the replies.
   *
   * A connection per use rather than one kept open: these are rare - a
   * version check at bootstrap, a new identity on request - and a held
   * connection is one more socket the tripwire has to be told about for the
   * life of the session.
   */
  async control(commands) {
    const cookie = fs.readFileSync(path.join(this.dir, 'control-cookie')).toString('hex');
    let where;
    if (this.attached) {
      where = { path: path.join(this.dir, 'control') };
    } else {
      const port = /PORT=127\.0\.0\.1:(\d+)/.exec(fs.readFileSync(path.join(this.dir, 'control-port'), 'utf8'));
      if (!port) throw new Error('Tor has not written its control port');
      this.controlPort = Number(port[1]);
      where = { port: this.controlPort, host: '127.0.0.1' };
    }

    return new Promise((resolve, reject) => {
      const socket = net.connect(where);
      const replies = [];
      let buffer = '';
      let current = [];
      // Inside a "250+key=" reply's data block, which ends at a lone ".".
      // Its lines are data even when they look like an end line: a
      // circuit-status row for circuit 100-999 reads "123 BUILT ...".
      let inData = false;
      const expected = commands.length + 1;          // AUTHENTICATE first
      const timer = setTimeout(() => { socket.destroy(); reject(new Error('control port timed out')); }, 5000);
      socket.on('error', (err) => { clearTimeout(timer); reject(err); });
      socket.on('data', (chunk) => {
        buffer += chunk.toString();
        let nl;
        while ((nl = buffer.indexOf('\r\n')) !== -1) {
          const line = buffer.slice(0, nl);
          buffer = buffer.slice(nl + 2);
          current.push(line);
          if (inData) { if (line === '.') inData = false; continue; }
          if (/^\d{3}\+/.test(line)) { inData = true; continue; }
          // A reply ends with "<code> " (space); "<code>-" and "<code>+" continue it.
          if (/^\d{3} /.test(line)) {
            replies.push(current);
            current = [];
            if (replies.length === expected) {
              clearTimeout(timer);
              socket.end('QUIT\r\n');
              if (!replies[0][0].startsWith('250')) reject(new Error(`Tor refused authentication: ${replies[0][0]}`));
              else resolve(replies.slice(1));
            }
          }
        }
      });
      socket.write(`AUTHENTICATE ${cookie}\r\n${commands.map((c) => `${c}\r\n`).join('')}`);
    });
  }

  /**
   * Ask the Tor network what it thinks of this Tor.
   *
   * The consensus lists which versions are recommended; `status/version/current`
   * answers "recommended", "obsolete", "new" and so on. An obsolete Tor is the
   * one case the browser cannot fix by itself - the fix is a Debrowser update -
   * so it is surfaced rather than logged.
   */
  async askVersionStatus() {
    try {
      const [reply] = await this.control(['GETINFO status/version/current']);
      const hit = /status\/version\/current=(\S+)/.exec(reply.join('\n'));
      if (hit) this.set({ recommended: hit[1] });
    } catch (err) {
      this.log('tor', `version check failed: ${err.message}`);
    }
  }

  /* ---------------------------------------------------------------- */
  /* Circuits, for the circuit panel                                   */
  /* ---------------------------------------------------------------- */

  /**
   * Which circuits each slot's streams went over, from Tor's STREAM events.
   * The one control connection held open, and only while Tor is ready: no
   * GETINFO says which port a stream came in on, only these events do.
   */
  watchStreams() {
    if (this.watcher || this.stopping) return;
    let cookie;
    try { cookie = fs.readFileSync(path.join(this.dir, 'control-cookie')).toString('hex'); } catch { return; }
    let where;
    if (this.attached) where = { path: path.join(this.dir, 'control') };
    else {
      // Read afresh: a restarted Tor listens on a new port.
      let port = null;
      try { port = /PORT=127\.0\.0\.1:(\d+)/.exec(fs.readFileSync(path.join(this.dir, 'control-port'), 'utf8')); } catch { /* not written yet */ }
      if (!port) return;
      where = { port: Number(port[1]), host: '127.0.0.1' };
    }
    /** slot -> { last, byHost: Map(host -> circuit id), circs: Set } */
    this.streams = this.streams || new Map();
    const socket = net.connect(where);
    this.watcher = socket;
    let buffer = '';
    socket.on('data', (chunk) => {
      buffer += chunk.toString();
      let nl;
      while ((nl = buffer.indexOf('\r\n')) !== -1) {
        this.noteStream(buffer.slice(0, nl));
        buffer = buffer.slice(nl + 2);
      }
    });
    socket.on('error', () => {});
    socket.on('close', () => {
      if (this.watcher !== socket) return;
      this.watcher = null;
      // Tor restarting, or the connection dropped: look again shortly.
      if (!this.stopping) setTimeout(() => { if (this.status.state === 'ready') this.watchStreams(); }, 5000).unref?.();
    });
    socket.write(`AUTHENTICATE ${cookie}\r\nSETEVENTS STREAM\r\n`);
  }

  /** One line from the watcher: "650 STREAM id status circ host:port ... SESSION_GROUP=n". */
  noteStream(line) {
    const m = /^650 STREAM \d+ (SENTCONNECT|SUCCEEDED) (\d+) (\S+?)(?::\d+)? .*\bSESSION_GROUP=(-?\d+)/.exec(line);
    if (!m || m[2] === '0') return;
    const [, , circ, host, group] = m;
    let seen = this.streams.get(Number(group));
    if (!seen) this.streams.set(Number(group), seen = { last: null, byHost: new Map(), circs: new Set() });
    seen.last = circ;
    seen.circs.add(circ);
    seen.byHost.delete(host);
    seen.byHost.set(host, circ);
    if (seen.byHost.size > 64) seen.byHost.delete(seen.byHost.keys().next().value);
  }

  /**
   * The circuit a slot's traffic to `host` last went over, hop by hop:
   * `{ hops: [{ role, ip, country, transport }] }`, or null when this slot
   * has sent nothing yet or that circuit has closed. Countries come from the
   * GeoIP file shipped with Tor, read here; nothing is looked up online.
   */
  async circuitFor(slot, host) {
    const seen = this.streams && this.streams.get(slot);
    if (!seen) return null;
    const [status] = await this.control(['GETINFO circuit-status']);
    const built = new Map();
    for (const row of status) {
      const m = /^(?:250[+-]circuit-status=)?(\d+) BUILT (\S+)/.exec(row);
      if (m) built.set(m[1], m[2]);
    }
    // The circuit the site itself last used, else the slot's latest; one
    // Tor has since closed is no answer.
    const circ = [seen.byHost.get(host), seen.last].find((c) => c && built.has(c));
    if (!circ) return null;
    const names = built.get(circ).split(',');
    const fps = names.map((n) => n.replace(/^\$/, '').split(/[~=]/)[0]);
    const replies = await this.control(fps.map((fp) => `GETINFO ns/id/${fp}`));
    const lines = this.bridgeLines();
    const { country } = require('./geoip');
    const hops = fps.map((fp, i) => {
      const r = (replies[i] || []).map((l) => /^r \S+ \S+ \S+ \S+ \S+ (\d+\.\d+\.\d+\.\d+) /.exec(l)).find(Boolean);
      const transport = i === 0 ? require('./bridges').transportFor(fp, lines) : null;
      // A bridge's address is the user's secret, or a placeholder (snowflake,
      // meek): neither is shown.
      const ip = transport ? null : r ? r[1] : null;
      const role = transport ? 'bridge' : i === 0 ? 'guard' : i === fps.length - 1 ? 'exit' : 'middle';
      return { role, ip, country: ip ? country(ip) : null, transport, fingerprint: fp };
    });
    return { hops };
  }

  /**
   * Close what a slot's streams used before, so the next request on it builds
   * a new circuit rather than reusing a ten-minute-old one that carried
   * another site. Only for a slot no open page holds (circuits.js nextSlot).
   */
  async closeSlot(slot) {
    const seen = this.streams && this.streams.get(slot);
    if (!seen || !seen.circs.size) return;
    this.streams.delete(slot);
    await this.control([...seen.circs].map((c) => `CLOSECIRCUIT ${c}`)).catch(() => {});
  }

  /** New circuits for everything from here on. */
  async newIdentity() {
    const [reply] = await this.control(['SIGNAL NEWNYM']);
    return reply.some((l) => l.startsWith('250'));
  }

  stop() {
    this.stopping = true;
    if (this.watcher) this.watcher.destroy();
    clearTimeout(this.stallTimer);
    if (this.attached) {
      try { process.kill(this.attached.pid); } catch { /* already gone */ }
      return;
    }
    if (this.child) {
      try { this.child.kill(); } catch { /* already gone */ }
    }
  }

  /** The panic key: no goodbye, no state written. */
  kill() {
    this.stopping = true;
    if (this.watcher) this.watcher.destroy();
    clearTimeout(this.stallTimer);
    const pid = this.attached ? this.attached.pid : this.child && this.child.pid;
    if (pid) {
      try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
    }
  }

  /**
   * Stop, and wait until Tor has actually gone - it writes its state on the
   * way out, and that is what gets kept. Resolves at `ms` regardless.
   */
  stopAndWait(ms) {
    const pid = this.attached ? this.attached.pid : this.child && this.child.pid;
    this.stop();
    if (!pid) return Promise.resolve();
    const deadline = Date.now() + ms;
    return new Promise((resolve) => {
      const poll = () => {
        let alive = true;
        try { process.kill(pid, 0); } catch { alive = false; }
        if (!alive || Date.now() > deadline) resolve();
        else setTimeout(poll, 50);
      };
      poll();
    });
  }

  /** Restart from nothing, e.g. after the user asks to try again. */
  restart() {
    if (this.attached) {
      // A Tor outside the namespace cannot be started again from inside it.
      // Taking the network away and giving it back makes it start over.
      this.set({ state: 'bootstrapping', warning: null });
      this.control(['SETCONF DisableNetwork=1', 'SETCONF DisableNetwork=0'])
        .catch((err) => this.set({ state: 'failed', warning: `Could not restart Tor: ${err.message}` }));
      this.armStall();
      return;
    }
    this.stop();
    const again = () => this.start();
    if (this.child) this.child.once('exit', again);
    else again();
  }
}

module.exports = { Tor, bundleDir, baseConfig, launcherTemplate, exe };
