#!/usr/bin/env node
'use strict';

/**
 * Build the redirect guard's list of trusted sites (tier 1 in
 * research/redirect-guard/PLAN.md): `node tools/build/build-trusted-sites.js`.
 *
 * Two parts:
 *   - the most-used sites worldwide: Tranco's top million (tranco-list.eu,
 *     free for research and products), less every site that the University of
 *     Toulouse's category lists (UT1, CC BY-SA, used only to filter, not
 *     shipped) put under adult, file-sharing, gambling, ads, redirectors,
 *     shorteners, phishing, malware and the like - many of the busiest sites
 *     are the ones the guard exists for, so popularity alone is not trust;
 *   - by hand, below: banks (Singapore first), cards and payments, card
 *     checks (3-D Secure), sign-in, government, shops and couriers.
 * Government suffixes (.gov, .gov.sg...) are trusted in redirect-guard.js.
 *
 * Kept out as well: StevenBlack's porn and gambling hosts (MIT), names and
 * endings that say adult, piracy, betting or ad tech.
 *
 * Writes src/main/protection/trusted-sites.json, a sorted array of
 * registrable sites. Refresh before each release.
 */

const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { getDomain } = require('tldts-experimental');

const TOP = 3000;
const OUT = path.join(__dirname, '..', '..', 'src', 'main', 'protection', 'trusted-sites.json');
const UT1 = 'https://dsi.ut-capitole.fr/blacklists/download';
const EXCLUDE = ['adult', 'mixed_adult', 'lingerie', 'dating', 'warez', 'filehosting', 'gambling', 'arjel', 'publicite',
  'redirector', 'shortener', 'phishing', 'malware', 'cryptojacking', 'hacking', 'ddos', 'stalkerware', 'agressif',
  'drogue', 'dangerous_material'];

// Category lists miss many: StevenBlack's hosts with porn and gambling (MIT)
// as well, and names and endings that say what a site is.
const HOSTS = 'https://raw.githubusercontent.com/StevenBlack/hosts/master/alternates/gambling-porn/hosts';
const WORDS = /porn|sex|xxx|hentai|nude|nsfw|erotic|milf|escort|camgirl|adult|xnxx|xvideo|xhamster|onlyfans|fap|tube8|redtube|youjizz|brazzers|chaturbate|stripchat|bongacams|jav|torrent|pirate|movierulz|moviez|moviesda|filmyzilla|tamilrockers|yts|1337x|rarbg|nyaa|anime(?!list)|manga|hdmovie|123movie|filmy|lk21|goojara|filmeri|hdhub|lookmovie|movie(?!db)|fmovie|soap2day|putlocker|streameast|crackstream|casino|poker|slot|lottery|^bet|bet[a-z]*\.|betting|sportsbook|1xbet|ads|adserver|adsrv|adnxs|doubleclick|syndication|popads|popcash|propeller|adsterra|exoclick|clickadu|trafficjunky|juicyads|hilltop|tracking|tracker|analytics|pixel|metrics|telemetry/i;
// Endings mirror networks rotate through are left out wholesale: only
// country endings and the long-established ones are trusted.
const KEEP_TLD = /\.([a-z]{2}|com|net|org|edu|gov|mil|int|io|co|ai|app|dev|me|tv|info|biz|google)$/i;
const TLDS = /\.(xxx|sex|porn|adult|bet|casino|poker|tube|cam|webcam|sexy|dating|loan|win|bid|stream|download|click|top|xyz|icu|cfd|sbs|lol|site|online|fun|live|ru\.com|to|cc|ws|su|la|bz|sx|is|ac|vc|ms|nu|tk|ml|ga|cf|gq|pw)$/i;

const HAND = `
dbs.com.sg dbs.com posb.com.sg ocbc.com uob.com.sg uobgroup.com sc.com citibank.com.sg hsbc.com.sg maybank2u.com.sg
maybank.com.sg trustbank.sg gxs.com.sg maribank.sg icbc.com.sg bankofchina.com rhbgroup.com cimb.com.sg
nets.com.sg grab.com shopee.sg lazada.sg singpost.com ninjavan.co jtexpress.sg carousell.sg qoo10.sg singtel.com
starhub.com m1.com.sg healthhub.sg changiairport.com singaporeair.com sgx.com transitlink.com.sg atome.sg
chase.com bankofamerica.com wellsfargo.com citi.com citibank.com usbank.com capitalone.com pnc.com schwab.com
fidelity.com vanguard.com americanexpress.com discover.com hsbc.com hsbc.co.uk barclays.co.uk lloydsbank.com
natwest.com santander.co.uk santander.com bnpparibas societegenerale.fr credit-agricole.fr deutsche-bank.de
commerzbank.de ing.com ing.nl ing.de rabobank.nl abnamro.nl ubs.com unicredit.it intesasanpaolo.com bbva.es
caixabank.es mufg.jp smbc.co.jp mizuhobank.co.jp icbc.com.cn ccb.com abchina.com boc.cn hdfcbank.com
icicibank.com onlinesbi.sbi sbi.co.in axisbank.com commbank.com.au westpac.com.au anz.com anz.com.au nab.com.au
maybank2u.com.my cimbclicks.com.my cimb.com publicbank.com.my bca.co.id klikbca.com bankmandiri.co.id bri.co.id
bdo.com.ph bpi.com.ph kasikornbank.com scb.co.th bangkokbank.com vietcombank.com.vn kbstar.com shinhan.com
hangseng.com bochk.com rbc.com rbcroyalbank.com td.com scotiabank.com bmo.com cibc.com itau.com.br
bradesco.com.br nubank.com.br revolut.com wise.com monzo.com n26.com
visa.com mastercard.com paypal.com stripe.com stripe.network adyen.com checkout.com braintreegateway.com
klarna.com afterpay.com alipay.com cardinalcommerce.com arcot.com gpayments.com modirum.com 3dsecure.io
wlp-acs.com
google.com microsoft.com microsoftonline.com live.com apple.com icloud.com okta.com auth0.com onelogin.com
duosecurity.com facebook.com github.com x.com amazon.com
ebay.com aliexpress.com taobao.com dhl.com fedex.com ups.com
`.split(/\s+/).filter(Boolean);

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'trusted-sites-'));
const fetch = (url, file) => execFileSync('curl', ['-sSfL', '--max-time', '300', '-o', path.join(tmp, file), url]);
try {
  fetch('https://tranco-list.eu/top-1m.csv.zip', 'tranco.zip');
  execFileSync('unzip', ['-oq', path.join(tmp, 'tranco.zip'), '-d', tmp]);
  const bad = new Set();
  for (const c of EXCLUDE) {
    fetch(`${UT1}/${c}.tar.gz`, `${c}.tar.gz`);
    execFileSync('tar', ['xzf', path.join(tmp, `${c}.tar.gz`), '-C', tmp]);
    const file = path.join(tmp, c, 'domains');
    if (!fs.existsSync(file)) continue;
    for (const d of fs.readFileSync(file, 'utf8').split('\n')) if (d) bad.add(getDomain(d.trim()) || d.trim());
  }
  fetch(HOSTS, 'hosts');
  for (const line of fs.readFileSync(path.join(tmp, 'hosts'), 'utf8').split('\n')) {
    const m = /^0\.0\.0\.0\s+(\S+)/.exec(line);
    if (m && m[1] !== '0.0.0.0') bad.add(getDomain(m[1]) || m[1]);
  }
  const top = [];
  for (const line of fs.readFileSync(path.join(tmp, 'top-1m.csv'), 'utf8').split('\n')) {
    const site = getDomain((line.split(',')[1] || '').trim());
    if (site && !bad.has(site) && !WORDS.test(site) && !TLDS.test(site) && KEEP_TLD.test(site) && !site.startsWith('xn--') && !top.includes(site)) top.push(site);
    if (top.length >= TOP) break;
  }
  const sites = [...new Set([...top, ...HAND.map((d) => getDomain(d) || d)])].sort();
  fs.writeFileSync(OUT, `${JSON.stringify(sites, null, 0).replace(/","/g, '",\n"')}\n`);
  console.log(`build-trusted-sites: ${sites.length} sites (${top.length} most-used, ${HAND.length} by hand, ${bad.size} excluded by category)`);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
