// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

// A plugin's code for the RPC tests (src/plugin-host/rpc.test.js).

export const values = {
  upper: (o) => o.metadata.name.toUpperCase(),
  late: (o) => ({ text: 'stops {at}', at: o.at, late: 'stopping…' }),
  broken: () => { throw new Error('no'); },
};

export const steps = {
  // form asks the cluster for something through the API it is given.
  form: async (ctx, api) => {
    const ns = await api.json(`/api/v1/namespaces/${ctx.ns}`);
    return { type: 'object', properties: { name: { type: 'string', default: ns.metadata.name } } };
  },
  forbidden: async (ctx, api) => api.json('/api/v1/namespaces/x/secrets'),
  write: async (ctx, api) => api.json('/api/v1/namespaces', { method: 'POST', body: { metadata: { name: 'x' } } }),
};

export const views = {
  hello(root, props) {
    root.textContent = `hello ${props.who}`;
    return { update(p) { root.textContent = `hello again ${p.who}`; } };
  },
};
