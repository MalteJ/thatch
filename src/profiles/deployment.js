// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

// A Deployment tells its life in ScalingReplicaSet events, one for each
// step of a rollout: marks, with its conditions (Available, Progressing)
// as lanes. Its children are its ReplicaSets.
export const DEPLOYMENT = {
  group: 'apps',
  kind: 'Deployment',
  phases: {},
  quiet: [],
  operations: {},
  tones: {},
  icons: { ScalingReplicaSet: 'layers' },
  children: [{ group: 'apps', kind: 'ReplicaSet' }],
};

// A ReplicaSet makes and deletes its pods: SuccessfulCreate,
// SuccessfulDelete, FailedCreate. Its children are its pods.
export const REPLICASET = {
  group: 'apps',
  kind: 'ReplicaSet',
  phases: {},
  quiet: [],
  operations: {},
  tones: {},
  icons: { SuccessfulCreate: 'plus', SuccessfulDelete: 'trash', FailedCreate: 'alert' },
  children: [{ group: '', kind: 'Pod' }],
};
