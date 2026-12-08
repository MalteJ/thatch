// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

// A pod's life as the scheduler and the kubelet tell it:
//
//   phases  FailedScheduling (Unschedulable) until Scheduled; Started
//           (Running); BackOff (a container that keeps failing, or an
//           image that cannot be pulled).
//   ops     Pulling, until its container's Pulled (or Failed, BackOff);
//           Killing, which leaves Running, until the container comes
//           back (Pulled, Created, Started) or the pod is gone.
//   marks   Created, Pulled with the image already there, Unhealthy
//           (probes), and whatever else.
export const POD = {
  group: '',
  kind: 'Pod',
  phases: { FailedScheduling: 'Unschedulable', Scheduled: 'Scheduled', Started: 'Running', BackOff: 'BackOff' },
  quiet: [],
  operations: {
    Pulling: { ends: ['Pulled'], fails: ['Failed', 'BackOff', 'ErrImageNeverPull', 'InspectFailed'] },
    Killing: { ends: ['Pulled', 'Created', 'Started'], leaves: true },
  },
  phaseField: 'status.phase',
  tones: {
    Unschedulable: 'bad', Scheduled: 'wait', Running: 'good', BackOff: 'bad',
    Pulling: 'wait', Killing: 'warn',
    // status.phase and the Status column
    Pending: 'wait', Succeeded: 'off', Failed: 'bad', Unknown: 'warn', Completed: 'off',
    ContainerCreating: 'wait', PodInitializing: 'wait', Terminating: 'warn',
    CrashLoopBackOff: 'bad', ImagePullBackOff: 'bad', ErrImagePull: 'bad', Error: 'bad', OOMKilled: 'bad',
  },
  icons: {
    Scheduled: 'server', FailedScheduling: 'alert', Pulling: 'chevronDown', Pulled: 'check', Created: 'plus',
    Started: 'play', Killing: 'x', BackOff: 'refresh', Unhealthy: 'alert',
  },
  children: [],
};
