# ADR 0005: An object's life on a timeline, from its events and a profile of its kind

**Status:** Proposed · **Date:** 2026-12-08

Every object's Events tab has a timeline above its list of events, made
from feos-admin's. Time runs left to right, from the object's first
known moment to now, with zoom and pan. The lanes are:

- **phases**: spans from one phase change to the next;
- **operations**: spans from when one began to the phase it ended in;
- **calls**: spans that end at their event and last as long as its
  message says;
- **conditions**: one lane each, true, false or unknown, as far back as
  their events and last transitions tell;
- **events**: every other event, as a point;
- **children**: a lane each for the children's phases and warnings.

A profile of the kind says which of its events' reasons are phases,
operations and calls, and which phases are quiet (not drawn). The
built-in kinds come with profiles. A kind without one still gets its
conditions and its events as points.

## Context

feos-admin's timeline (`timeline.js`, `Timeline.jsx`) derives a
sandbox's life from its events alone:

- the reasons that are phases (Pending, Running, Paused, …);
- the operations and their target phases
  (`OPS = {Starting: 'Running', Pausing: 'Paused', …}`);
- ToolCall events, whose message says how long a call took.

A phase ends where an operation that leaves it begins. Folded events,
those with a count, stand for their first and last time. Quiet phases
(Hibernated, Expired) are not drawn. This knowledge is one kind's, and
it is written in code.

Other kinds tell their lives in events too, each in its own words:

- **Pods**: Scheduled, Pulling, Pulled, Created, Started, Killing,
  BackOff, Unhealthy.
- **Nodes**: NodeReady, NodeNotReady, NodeSchedulable, Rebooted.
- **Deployments**: ScalingReplicaSet.
- **Custom resources**: whatever their controllers write, if anything.

Conditions give each type's current status and the time it last
changed. Without events, what came before is not known.

The API server keeps events for an hour by default.

## Decision

- **A profile is data.** It is a JSON object for a group and kind:

  ```json
  {
    "group": "sandbox.gardener.cloud", "kind": "Sandbox",
    "phases": ["Pending", "Running", "Paused", "Hibernated", "Failed", "Expired"],
    "quiet": ["Hibernated", "Expired"],
    "operations": { "Starting": "Running", "Restoring": "Running", "Resuming": "Running",
                    "Pausing": "Paused", "Hibernating": "Hibernated" },
    "calls": { "reason": "ToolCall", "took": "(?:exit -?\\d+|failed) in (\\S+?)(?:[:,]\\s|$)" },
    "phaseField": "status.phase",
    "tones": { "Running": "good", "Paused": "warn", "Hibernated": "sleep", "Failed": "bad" }
  }
  ```

  `lifeOf(events, profile)` is feos-admin's `lifeOf`, with its
  constants read from the profile.
- **Where profiles come from**, the first that has one:
  1. a plugin (ADR 0008);
  2. the kind's definition, in the annotation
     `thatch.dev/timeline` on its CustomResourceDefinition. Only data,
     and checked against the profile's schema. An operator can bring
     its timeline without any code running in the app;
  3. the profiles built into Thatch, for Pod, Node, Deployment,
     ReplicaSet, StatefulSet, DaemonSet, Job and PersistentVolumeClaim.
- **Conditions are lanes of their own.**
  - Each condition type's status is drawn from its `lastTransitionTime`
    to now.
  - Before that time, the lane is drawn from events whose reason is
    the condition's reason; where it is not known, it is left
    hatched.
  - For Ready, a profile may say it is the phase lane, so that kinds
    without phases still have one.
- **Children are lanes.**
  - The Events tab of an object with children shows a lane per child:
    a Deployment's ReplicaSets, a ReplicaSet's pods, a sandbox's pod.
  - A child's lane is its phases in a thin bar with its warnings as
    points. Clicking a lane opens the child.
  - Children whose time does not overlap the window are folded into
    one lane, "and 12 more".
- **What the timeline does not know, it says.**
  - The time of the oldest event is marked: "events before 14:02 are
    gone (the server keeps them for an hour)".
  - Spans that reach back past it are drawn faded.
- **feos-admin's behaviour stays**: zoom with the wheel, pan by
  dragging, presets (5 min, 15 min, 1 h, all), tooltips, picking an
  event scrolls it into view in the list, UTC times on the axis. The
  code moves to Thatch, and feos-admin takes it back from there, or
  keeps its own copy (ADR 0008).

## Consequences

- A custom resource's operator can make its timeline good with an
  annotation and by writing events at the start of each operation, as
  gardener-feos's controller now does.
- Profiles are data, so a cluster cannot make the app run code by
  publishing one. A profile that does not match its schema is ignored
  and named in the kind's page.
- An hour of events is often less than an object's life. A longer view
  needs events kept elsewhere (an event exporter, the cluster's logs),
  which Thatch does not read for now.
