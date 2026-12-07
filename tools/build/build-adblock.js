#!/usr/bin/env node
'use strict';

/**
 * Build the Rust ad-blocking module (native/adblock, Brave's adblock-rust)
 * for this platform: `node tools/build/build-adblock.js`. Needs cargo (rustup).
 * `--arch=x64|arm64` builds for the other architecture of this system (the
 * macOS release builds both from one runner); rustup adds the target.
 *
 * Output: vendor/adblock/<platform>-<arch>/adblock.node, which electron-builder
 * ships as `resources/adblock` and src/main/protection/rust-engine.js loads.
 * N-API is ABI-stable, so one build serves every Electron version.
 */

const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..');
const CRATE = path.join(ROOT, 'native', 'adblock');
const arch = (process.argv.find((a) => a.startsWith('--arch=')) || `--arch=${process.arch}`).slice(7);
const run = (cmd, args) => spawnSync(cmd, args, { stdio: 'inherit', shell: process.platform === 'win32' }).status === 0;

// Rust's name for the target, when it is not this machine's own.
const TRIPLES = {
  darwin: { x64: 'x86_64-apple-darwin', arm64: 'aarch64-apple-darwin' },
  win32: { x64: 'x86_64-pc-windows-msvc', arm64: 'aarch64-pc-windows-msvc' },
  linux: { x64: 'x86_64-unknown-linux-gnu', arm64: 'aarch64-unknown-linux-gnu' }
};
const triple = arch === process.arch ? null : TRIPLES[process.platform]?.[arch];
if (arch !== process.arch && !triple) { console.error(`build-adblock: cannot build ${process.platform}-${arch} here`); process.exit(1); }
if (triple && !run('rustup', ['target', 'add', triple])) { console.error(`build-adblock: rustup could not add ${triple}`); process.exit(1); }

const args = ['build', '--release', '--locked', '--manifest-path', path.join(CRATE, 'Cargo.toml'), ...(triple ? ['--target', triple] : [])];
if (!run('cargo', args)) { console.error('build-adblock: cargo failed'); process.exit(1); }

const lib = { win32: 'debrowser_adblock.dll', darwin: 'libdebrowser_adblock.dylib' }[process.platform] ||
  'libdebrowser_adblock.so';
const built = path.join(CRATE, 'target', ...(triple ? [triple] : []), 'release', lib);
const out = path.join(ROOT, 'vendor', 'adblock', `${process.platform}-${arch}`);
fs.mkdirSync(out, { recursive: true });
fs.copyFileSync(built, path.join(out, 'adblock.node'));
console.log(`built ${path.join(out, 'adblock.node')}`);
