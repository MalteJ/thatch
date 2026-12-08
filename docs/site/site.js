// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

// The download buttons: they point at the latest release's installers,
// which GitHub's API names. tauri-action names them after the bundles:
// - Windows: Thatch_<version>_x64-setup.exe (NSIS);
// - macOS: Thatch_<version>_universal.dmg, for Apple silicon and Intel.
// Without the API (no release yet, offline, rate limited) they keep their
// link to the releases page.

const REPO = 'MalteJ/thatch';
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
  img.addEventListener('load', () => { $('shot').hidden = false; }, { once: true });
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
