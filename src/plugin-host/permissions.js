// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

// A plugin's permissions (ADR 0008): what its manifest declares, what the
// person granted, and whether a request it makes is within both. The
// window checks every request a plugin's frame or declared action makes;
// the backend checks it again (crates/thatch-plugins, permits.rs) on the
// same cases (crates/thatch-plugins/testdata/permissions.json). The API
// server's RBAC then holds the person's own rights.

const isObj = (v) => v != null && typeof v === 'object' && !Array.isArray(v);

const NS_SUBRESOURCES = new Set(['status', 'finalize']);
const REVIEWS = new Set([
  'authorization.k8s.io/selfsubjectaccessreviews',
  'authorization.k8s.io/selfsubjectrulesreviews',
  'authentication.k8s.io/selfsubjectreviews',
]);
const VERBS = { POST: 'create', PUT: 'update', PATCH: 'patch' };

// pathProblem says why a path is refused, or ''; as the backend's
// check_path does.
export function pathProblem(path) {
  if (typeof path !== 'string') return 'it is not a path';
  const p = path.split('?')[0];
  if (!['/api', '/apis', '/openapi', '/version'].some((a) => p === a || p.startsWith(a + '/'))) return 'it must start with /api, /apis, /openapi or /version';
  if ([...path].some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127 || c === ' ' || c === '\\' || c === '#')) return 'it holds a character that is not allowed';
  if (p.includes('//') || p.split('/').some((s) => s === '.' || s === '..')) return 'it holds an empty, . or .. segment';
  if (/%2e|%2f|%5c/i.test(p)) return 'it holds an encoded dot or slash';
  return '';
}

// requestInfo reads a request as the API server does: a resource request
// { resource: true, verb, group, version, namespace, resource, name,
// subresource }, or a discovery request { resource: false }.
export function requestInfo(method, path, query = {}) {
  const [p, inPath = ''] = path.split('?');
  const q = new URLSearchParams(inPath);
  for (const [k, v] of Object.entries(query || {})) if (v !== undefined && v !== null && v !== false && v !== '') q.set(k, String(v));
  const parts = p.split('/').filter(Boolean);
  const m = (method || 'GET').toUpperCase();
  if (parts[0] === 'version' || parts[0] === 'openapi') return { resource: false, method: m, query: q };
  let group = '';
  let rest;
  if (parts[0] === 'api') {
    if (parts.length <= 2) return { resource: false, method: m, query: q };
    rest = parts.slice(2);
  } else if (parts[0] === 'apis') {
    if (parts.length <= 3) return { resource: false, method: m, query: q };
    group = parts[1];
    rest = parts.slice(3);
  } else {
    return null;
  }
  const version = parts[0] === 'api' ? parts[1] : parts[2];
  if (rest[0] === 'watch' || rest[0] === 'proxy') return { resource: true, legacy: true, method: m, query: q };
  let namespace = '';
  if (rest[0] === 'namespaces' && rest.length > 1) {
    namespace = rest[1];
    if (rest.length > 2 && !NS_SUBRESOURCES.has(rest[2])) rest = rest.slice(2);
  }
  const resource = rest[0] || '';
  const name = rest.length > 1 ? rest[1] : '';
  const subresource = rest.length > 2 ? rest[2] : '';
  // a proxy (pods/x/proxy/…, services/x:port/proxy/…) goes on to the
  // path it asks the pod for; no other subresource has more segments
  const proxy = subresource === 'proxy';
  const extra = rest.length > 3 && !proxy;
  const watch = ['1', 'true'].includes(q.get('watch') || '');
  let verb;
  if (m === 'GET') verb = name ? (watch ? 'watch' : 'get') : (watch ? 'watch' : 'list');
  else if (m === 'DELETE') verb = name ? 'delete' : 'deletecollection';
  else verb = VERBS[m] || '';
  return { resource: true, method: m, verb, group, version, namespace: rest[0] === 'namespaces' && namespace === rest[1] ? namespace : namespace,
    resourceName: resource, name, subresource, extra, proxy, query: q };
}

const has = (list, v) => Array.isArray(list) && (list.includes('*') || list.includes(v));

function resourceMatches(resources, r, sub) {
  if (!Array.isArray(resources)) return false;
  return resources.some((x) => x === '*' || (sub ? x === `${r}/${sub}` || x === `${r}/*` || x === `*/${sub}` : x === r));
}

// metadataOnly says whether a read asks for metadata only: each media type
// a Table or PartialObjectMetadata, and a Table without its objects.
export function metadataOnly(accept, query) {
  if (!accept) return false;
  const types = accept.split(',').map((t) => t.trim()).filter(Boolean);
  if (!types.length) return false;
  const ok = types.every((t) => /;\s*as=(Table|PartialObjectMetadata|PartialObjectMetadataList)\s*(;|$)/.test(t));
  return ok && (query.get('includeObject') || '') !== 'Object';
}

const describe = (info) => `${info.verb || info.method} ${info.subresource ? `${info.resourceName}/${info.subresource}` : info.resourceName}`
  + `${info.group ? ` of ${info.group}` : ''}${info.namespace ? ` in ${info.namespace}` : ''}`;

// check says why permissions refuse a request, or '' when they allow it.
// req: { method, path, query, accept }.
export function check(perms, { method = 'GET', path, query, accept } = {}) {
  const why = pathProblem(path);
  if (why) return `the path ${path} is not allowed: ${why}`;
  const info = requestInfo(method, path, query);
  if (!info) return `the path ${path} is not allowed`;
  if (!info.resource) return info.method === 'GET' ? '' : `${info.method} ${path} is not allowed`;
  if (info.legacy) return `${path}: watch and proxy paths are not allowed; ask with watch=1`;
  if (info.extra) return `${path} is not a resource's path`;
  if (info.proxy && info.method !== 'GET') return `${path}: a proxy is only read (GET)`;
  if (!info.verb) return `the method ${info.method} is not allowed`;
  if (info.verb === 'create' && !info.name && REVIEWS.has(`${info.group}/${info.resourceName}`)) return '';
  const rules = (isObj(perms) && Array.isArray(perms.kube) ? perms.kube : []).filter((r) => isObj(r)
    && (r.group === '*' || r.group === info.group) && has(r.verbs, info.verb) && resourceMatches(r.resources, info.resourceName, info.subresource));
  if (!rules.length) return `it may not ${describe(info)}`;
  const read = ['get', 'list', 'watch'].includes(info.verb);
  if (read && rules.every((r) => r.metadataOnly) && !metadataOnly(accept, info.query)) {
    return `it may read only the metadata of ${info.resourceName}: ask for a Table or PartialObjectMetadata`;
  }
  return '';
}

export const permits = (perms, req) => !check(perms, req);

// ------------------------------------------------------------- grants --

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const omitWhy = (o) => { const c = { ...o }; delete c.why; return c; };
const coveredRule = (g, d) => isObj(g) && isObj(d) && g.group === d.group
  && (d.resources || []).every((r) => has(g.resources, r))
  && (d.verbs || []).every((v) => has(g.verbs, v))
  && (!g.metadataOnly || !!d.metadataOnly);

// missing are the declared permissions that a grant does not cover, in
// words; none when it covers them all.
export function missing(granted, declared) {
  const g = isObj(granted) ? granted : {};
  const d = isObj(declared) ? declared : {};
  const out = [];
  for (const r of Array.isArray(d.kube) ? d.kube : []) {
    if (!(Array.isArray(g.kube) ? g.kube : []).some((x) => coveredRule(x, r))) out.push(kubeWords(r));
  }
  for (const k of ['portForward', 'exec', 'serviceAccountTokens']) {
    for (const e of Array.isArray(d[k]) ? d[k] : []) {
      if (!(Array.isArray(g[k]) ? g[k] : []).some((x) => same(omitWhy(x), omitWhy(e)))) out.push(WORDS[k](e));
    }
  }
  if (addsKubeconfigs(d) && !addsKubeconfigs(g)) out.push(WORDS.kubeconfigs(d.kubeconfigs));
  const have = linkPatterns(g);
  for (const p of linkPatterns(d)) if (!have.includes(p)) out.push(WORDS.link(p, d.contexts.why));
  return out;
}

// linkPatterns are the paths a plugin may make a linked context's recipe
// of (contexts: { link: [...] }, ADR 0011); * stands for one segment.
export const linkPatterns = (perms) => (isObj(perms) && isObj(perms.contexts) && Array.isArray(perms.contexts.link)
  ? perms.contexts.link.filter((x) => typeof x === 'string') : []);

// mayLink says whether permissions let a plugin make a linked context of
// a POST to this path; as the backend's may_link.
export function mayLink(perms, path) {
  const s = String(path).split('/');
  return linkPatterns(perms).some((p) => {
    const ps = p.split('/');
    return ps.length === s.length && ps.every((x, i) => (x === '*' && s[i] !== '') || x === s[i]);
  });
}

// addsKubeconfigs says whether permissions let a plugin hand the window a
// kubeconfig to add (addKubeconfig, ADR 0011): kubeconfigs: { add: true }.
export const addsKubeconfigs = (perms) => isObj(perms) && isObj(perms.kubeconfigs) && perms.kubeconfigs.add === true;

// ------------------------------------------------------------- words --

const READ = ['get', 'list', 'watch'];
const CHANGE = { create: 'create', update: 'replace', patch: 'change', delete: 'delete', deletecollection: 'delete all' };

function resWords(r) {
  const names = (r.resources || []).map((x) => (x === '*' ? 'everything' : x.replace('/', '’s ')));
  const g = r.group === '' ? '' : r.group === '*' ? ' of any group' : ` of ${r.group}`;
  return `${names.join(', ')}${g}`;
}

// kubeWords says a kube rule in words: "read and change sandboxes of …".
export function kubeWords(r) {
  const verbs = r.verbs || [];
  const all = verbs.includes('*');
  const reads = all ? READ : READ.filter((v) => verbs.includes(v));
  const changes = all ? Object.keys(CHANGE) : Object.keys(CHANGE).filter((v) => verbs.includes(v));
  const parts = [];
  if (reads.length) parts.push(reads.length === 3 ? 'read' : reads.join(', '));
  if (changes.length) parts.push(changes.map((v) => CHANGE[v]).join(', '));
  return `${parts.join(' and ')} ${resWords(r)}${r.metadataOnly ? ', without their values' : ''}`;
}

const WORDS = {
  portForward: (e) => `forward a port (${(e.ports || []).join(', ')}) to the pods ${e.selector} in ${e.namespace}${e.why ? `: ${e.why}` : ''}`,
  exec: (e) => `run commands in the pods ${e.selector} in ${e.namespace}${e.why ? `: ${e.why}` : ''}`,
  serviceAccountTokens: (e) => `get tokens of service accounts for ${(e.audiences || []).length ? e.audiences.join(', ') : 'the API server (a kubeconfig)'}${e.why ? `: ${e.why}` : ''}`,
  kubeconfigs: (e) => `add kubeconfigs as contexts, each one after you confirm it${e && e.why ? `: ${e.why}` : ''}`,
  link: (p, why) => `add contexts that get their credentials through this window's context, each one after you confirm it, with ${p}${why ? `: ${why}` : ''}`,
};

// words are a plugin's permissions in words, one line each.
export function words(perms) {
  if (!isObj(perms)) return [];
  const out = (Array.isArray(perms.kube) ? perms.kube : []).map(kubeWords);
  for (const k of ['portForward', 'exec', 'serviceAccountTokens']) for (const e of Array.isArray(perms[k]) ? perms[k] : []) out.push(WORDS[k](e));
  if (addsKubeconfigs(perms)) out.push(WORDS.kubeconfigs(perms.kubeconfigs));
  for (const p of linkPatterns(perms)) out.push(WORDS.link(p, perms.contexts.why));
  return out;
}
