# ADR 0001: What we build: a desktop app for any Kubernetes cluster

**Status:** Proposed · **Date:** 2026-12-08 · Amended by ADR 0013

Thatch is a desktop app, for Windows first and Linux and macOS after
(ADR 0009), that shows and
changes what is in Kubernetes clusters. A person adds a kubeconfig,
picks one of its contexts, and Thatch talks to that cluster's API server
with the context's credentials. It shows every kind the server serves,
the custom resources of whatever operators run there as well as the
built-in kinds. For each object it shows a page like feos-admin's
sandbox page: what it is, its conditions, its events as a list and as a
timeline of its life, its children, its YAML. For a pod it adds its
logs, a console in it and its files. It needs nothing in the cluster.

## Context

feos-admin shows one kind well: a sandbox's phase, its conditions, its
events on a timeline of phases, operations and tool calls, a console
and its files. It knows that kind's fields and its events' reasons by
heart.

Most clusters run operators whose custom resources hold the state that
matters: Gardener's shoots, Crossplane's claims, cert-manager's
certificates, Flux's kustomizations, Argo's applications. The tools
people use for them show a custom resource in general terms:

- **Headlamp**, now SIG UI's successor of the archived Kubernetes
  Dashboard, in the cluster or on the desktop, with plugins in React.
- **Lens** and **Freelens**, desktop apps with extensions.
- **k9s**, in the terminal.
- **The OpenShift console and Rancher**, each tied to its own platform.

Each lists a custom resource with its printer columns and shows it as
YAML with its events. None shows an object's history: when it changed
phase, what it did meanwhile, how long that took. For that, people read
`kubectl get events` and work out the order in their heads.

A kind's history is mostly there. Controllers write events when an
object changes, and a status's conditions carry the time of their last
transition. What is missing is a view that lays them out in time, and a
way for a kind to say which of its events are phases and which are
operations.

## Decision

### What it is

- **A desktop app.** It runs on the person's machine, with the person's
  kubeconfig, and talks to the API servers directly (ADR 0002,
  ADR 0003). There is no server of its own, nothing to install in a
  cluster, no account and no telemetry.
- **For every kind.** What a list and a page show comes from the API
  server: discovery, the server's own tables, the schemas of the custom
  resource definitions, and conditions where a status has them
  (ADR 0004). A kind Thatch has never heard of is shown as well as one
  it knows.
- **An object's life on a timeline.** The events of an object, and of
  its children, are laid out on a timeline. A profile of a kind says
  which events are its phases and which are operations; the built-in
  kinds come with one, and a plugin or the kind's definition can bring
  one (ADR 0005).
- **Into a pod.** Logs that follow, a console over exec, and the
  files of a container (ADR 0006).
- **Changes shown first.** An edit is checked with a server-side dry
  run and shown as a diff before it is applied (ADR 0007).
- **Plugins for kinds that need more.** A plugin adds tabs, actions
  and pages for its kinds. The sandboxes of gardener-feos are the first
  one, made from feos-admin's views (ADR 0008).

### What it is not

- **Not a platform.** No users, roles or projects of its own. RBAC
  decides what a person sees and may do, and Thatch hides what it denies.
- **Not monitoring.** It shows what the API server has: objects, events,
  logs while a pod keeps them. Metrics are shown only where the metrics
  API serves them, and there are no dashboards over time or alerts.
- **Not a cluster installer** and not a GitOps tool. It changes objects
  as `kubectl` would, and says so when a GitOps controller owns the
  object and will undo the change (ADR 0007).
- **Not a web app.** One person and their machine. A shared, in-cluster
  UI is feos-admin's or Headlamp's job.

## Consequences

- Thatch works on any conformant cluster the kubeconfig reaches, with
  rights that are the person's own.
- Its value depends on how well kinds are described: printer columns,
  conditions, events. Kinds that write no events have no timeline
  beyond their conditions' last transitions.
- Events are kept for an hour by default (`--event-ttl`). The timeline
  shows what is left of them and says where its knowledge begins.
- feos-admin stays: it is the in-cluster UI for tenants who have no
  kubeconfig of their own. The two share their views through the FeOS
  plugin (ADR 0008).
