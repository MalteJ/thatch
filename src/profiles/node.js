// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

// A node's life as its kubelet and the node controller tell it: NodeReady
// and NodeNotReady are its phases; the kubelet's Starting (and a reboot)
// is an operation that ends when the node is Ready again. Cordons
// (NodeSchedulable, NodeNotSchedulable), registration and pressure are
// marks; its conditions are lanes.
export const NODE = {
  group: '',
  kind: 'Node',
  phases: { NodeReady: 'Ready', NodeNotReady: 'NotReady' },
  quiet: [],
  operations: { Starting: 'Ready', Rebooted: 'Ready' },
  tones: { Ready: 'good', NotReady: 'bad', Starting: 'wait', Rebooted: 'warn', SchedulingDisabled: 'warn' },
  icons: {
    NodeReady: 'check', NodeNotReady: 'alert', Starting: 'play', Rebooted: 'refresh', RegisteredNode: 'server',
    NodeSchedulable: 'play', NodeNotSchedulable: 'pause',
  },
  children: [],
};
