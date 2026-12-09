// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

// The download buttons: they point at the latest release's installers,
// which GitHub's API names. tauri-action names them after the bundles:
// - Windows: Thatch_<version>_x64-setup.exe (NSIS);
// - macOS: Thatch_<version>_universal.dmg, for Apple silicon and Intel.
// Without the API (no release yet, offline, rate limited) they keep their
// link to the releases page.

const REPO = 'thatch2000/thatch';
const API = `https://api.github.com/repos/${REPO}/releases/latest`;
const RELEASES = `https://github.com/${REPO}/releases`;

const $ = (id) => document.getElementById(id);

function el(tag, attrs, ...children) {
  const e = document.createElement(tag);
  Object.assign(e, attrs);
  e.append(...children);
  return e;
}

function mb(bytes) {
  return `${Math.round(bytes / 1e6)} MB`;
}

// The person's system, for which button comes first.
function platform() {
  const p = (navigator.userAgentData?.platform || navigator.platform || navigator.userAgent || '').toLowerCase();
  if (p.includes('mac')) return 'mac';
  if (p.includes('win')) return 'windows';
  return null;
}

function emphasise(os) {
  if (!os) return;
  const box = $('downloads');
  for (const dl of box.querySelectorAll('.dl')) {
    const own = dl.dataset.os === os;
    dl.querySelector('.button').classList.toggle('primary', own);
    if (own) box.prepend(dl);
  }
}

function showScreenshot() {
  const img = $('shot-img');
  img.addEventListener('load', () => $('shot').classList.add('real'), { once: true });
  img.src = 'screenshot.png';
}

// GitHub answers 404 until the first release is published (drafts and
// pre-releases are not "latest"). The buttons then lead to the releases
// page, and say there is nothing to download yet.
function noRelease(status) {
  status.replaceChildren('No release yet. ', el('a', { href: `https://github.com/${REPO}` }, 'Watch the repository'),
    ' to hear of the first.');
  for (const os of ['windows', 'mac']) {
    $(`dl-${os}`).href = RELEASES;
    $(`dl-${os}`).classList.add('pending');
    $(`dl-${os}-sub`).textContent = 'no release yet';
  }
}

async function release() {
  const status = $('release');
  let r;
  try {
    r = await fetch(API, { headers: { Accept: 'application/vnd.github+json' } });
  } catch {
    status.replaceChildren('See ', el('a', { href: `${RELEASES}/latest` }, 'the latest release on GitHub'), '.');
    return;
  }
  if (r.status === 404) {
    noRelease(status);
    return;
  }
  if (!r.ok) {
    status.replaceChildren('See ', el('a', { href: `${RELEASES}/latest` }, 'the latest release on GitHub'), '.');
    return;
  }

  const rel = await r.json();
  const assets = rel.assets || [];
  const version = (rel.tag_name || '').replace(/^v/, '');
  const date = rel.published_at
    ? new Date(rel.published_at).toLocaleDateString(undefined, { year: 'numeric', month: 'long', day: 'numeric' })
    : null;

  const exe = assets.find((a) => /-setup\.exe$/i.test(a.name)) || assets.find((a) => /\.exe$/i.test(a.name));
  if (exe) {
    $('dl-windows').href = exe.browser_download_url;
    $('dl-windows-sub').textContent = `x64 · ${mb(exe.size)} · no administrator needed`;
  }

  const dmgs = assets.filter((a) => /\.dmg$/i.test(a.name));
  const dmg = dmgs.find((a) => /universal/i.test(a.name)) || dmgs[0];
  if (dmg) {
    const arch = /universal/i.test(dmg.name) ? 'Apple silicon and Intel'
      : /aarch64|arm64/i.test(dmg.name) ? 'Apple silicon' : 'Intel';
    $('dl-mac').href = dmg.browser_download_url;
    $('dl-mac-sub').textContent = `${arch} · ${mb(dmg.size)}`;
  }

  status.replaceChildren(
    el('strong', {}, `Thatch ${version}`),
    date ? `, released ${date} · ` : ' · ',
    el('a', { href: rel.html_url || `${RELEASES}/latest` }, 'release notes'),
    ' · ',
    el('a', { href: RELEASES }, 'all releases'),
  );
}

emphasise(platform());
showScreenshot();
release();

// ↑ ↑ ↓ ↓ ← → ← → B A: the poster (site.css) at full power, and back.
const KONAMI = ['ArrowUp', 'ArrowUp', 'ArrowDown', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'ArrowLeft', 'ArrowRight', 'b', 'a'];

function turbo() {
  let keys = [];
  addEventListener('keydown', (e) => {
    keys = [...keys, e.key.length === 1 ? e.key.toLowerCase() : e.key].slice(-KONAMI.length);
    if (keys.join() !== KONAMI.join()) return;
    keys = [];
    document.documentElement.classList.toggle('turbo');
  });
}

turbo();

// The plugins: the marketplace's index (ADR 0010), which the catalogue's
// CI builds and Pages serves to any origin. Each plugin is a card; the
// search filters by name, id, description and activation group.

const INDEX = 'https://thatch2000.github.io/thatch-plugins/index.json';

function pluginCard(p) {
  const latest = (p.versions || []).at(-1);
  const groups = (p.activation && p.activation.apiGroups) || [];
  const by = (p.publisher && p.publisher.name) || p.publisher || '';
  return el('article', { className: 'plugin-card' },
    el('div', { className: 'head' },
      el('h3', {}, p.name),
      el('span', { className: 'by' }, by ? `by ${by}` : ''),
      el('span', { className: 'ver' }, latest ? `v${latest.version}` : 'not released yet')),
    el('p', {}, p.description || ''),
    el('div', { className: 'groups', title: 'Active where a cluster serves these API groups' },
      ...groups.map((g) => el('span', { className: 'chip' }, g))),
    el('div', { className: 'foot' },
      el('a', { href: p.repository }, 'Repository'),
      el('span', { className: 'muted' }, p.license || '')));
}

function matches(p, q) {
  if (!q) return true;
  const hay = [p.name, p.id, p.description, ...((p.activation && p.activation.apiGroups) || [])].join(' ').toLowerCase();
  return q.toLowerCase().split(/\s+/).every((w) => hay.includes(w));
}

async function plugins() {
  const list = $('plugin-list');
  const state = $('plugin-state');
  let index;
  try {
    const r = await fetch(INDEX, { cache: 'no-cache' });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    index = await r.json();
  } catch {
    state.textContent = 'The catalogue cannot be read just now. ';
    state.append(el('a', { href: 'https://github.com/thatch2000/thatch-plugins' }, 'See it on GitHub.'));
    return;
  }
  const all = (index.plugins || []).slice().sort((a, b) => a.name.localeCompare(b.name));
  const render = (q) => {
    const shown = all.filter((p) => matches(p, q));
    list.replaceChildren(...(shown.length ? shown.map(pluginCard)
      : [el('p', { className: 'muted' }, all.length ? 'No plugin matches.' : 'No plugins yet.')]));
  };
  render('');
  if (all.length > 3) {
    $('plugin-search').hidden = false;
    $('plugin-filter').addEventListener('input', (e) => render(e.target.value.trim()));
  }
}

plugins();
