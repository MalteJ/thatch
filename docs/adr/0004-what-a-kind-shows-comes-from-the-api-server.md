# ADR 0004: What a kind shows comes from the API server

**Status:** Proposed · **Date:** 2026-12-08

Thatch knows no kind by heart. It learns the kinds from the server's
discovery and lists them in the sidebar by group. It shows a list of
objects as the server's own table, with the columns the server prints
for that kind. For a custom resource, those are the printer columns of
its definition. An object's page is built from what every object has
and what most statuses have:

- its metadata;
- its conditions;
- its events and timeline;
- its owner and its children;
- its YAML, with the schema's descriptions on hover.

Plugins and profiles add to this (ADR 0005, ADR 0008), but it never
depends on them.

## Context

A cluster serves the built-in kinds and whatever its custom resource
definitions add. The server describes all of them in the same terms:

- **Aggregated discovery** (`/api`, `/apis` with
  `application/json;g=apidiscovery.k8s.io;v=v2;as=APIGroupDiscoveryList`,
  GA since 1.30). In one request it gives every group, version and
  resource, with its kind, its verbs, its scope, its short names and
  its subresources.
- **Server-side tables** (`Accept: application/json;as=Table;g=meta.k8s.io;v=v1`).
  Any list comes back as columns and rows, as `kubectl get` prints it:
  the built-in printers for the built-in kinds, a definition's
  `additionalPrinterColumns` for a custom resource. With
  `includeObject=Metadata`, each row carries the object's metadata as
  well.
- **OpenAPI v3** (`/openapi/v3/apis/<group>/<version>`): the schema of
  each kind, with its fields' descriptions, for built-in kinds and
  structural custom resources alike.
- **Conditions.** Most statuses have `status.conditions` in the shape of
  `metav1.Condition`: type, status, reason, message and
  `lastTransitionTime`. Many have `status.observedGeneration` or a
  `status.phase`.
- **Owner references.** They link a child to its owner, such as a pod to
  its ReplicaSet to its Deployment, or a sandbox's pod to its sandbox.

feos-admin hand-writes its lists and pages for one kind. Doing that for
every kind is what makes the other tools thin on custom resources.

## Decision

- **The sidebar is discovery.**
  - The groups and their kinds are shown, the common ones first:
    workloads, network, storage, configuration, access, cluster.
  - Custom resources come by group, with the group's name, and are
    folded when there are many.
  - Kinds the person may not list are hidden; a rules review says which.
  - Search finds a kind by name, short name or group, like
    `kubectl get` does.
- **A list is the server's table.**
  - Thatch asks for the table, `includeObject=Metadata`, and shows the
    server's columns. A column of the `date` type is shown as an age,
    and the namespace column only when it lists all namespaces.
  - A watch keeps the list current. Its events update rows by UID, and
    it resumes from its last resource version when it breaks.
  - Lists are paged with `limit` and `continue`, and filtered with
    label and field selectors and a text filter.
  - A status column has a dot. Its tone comes from the column's
    meaning when the kind has a profile, and otherwise from words:
    Ready/True/Running/Succeeded are good, Pending/Unknown are waiting,
    Failed/False/Error are bad.
- **An object's page**, with tabs as in feos-admin:
  - **Overview.**
    - Its name, namespace, age, labels and annotations, and owners as
      links.
    - Its conditions, with their reason, message and transition time.
    - `generation` against `observedGeneration`, shown as "the
      controller has not seen the latest change" when they differ.
    - The printer columns' values.
    - The last few events.
  - **Events.** The timeline above the list, as in feos-admin's Events
    tab (ADR 0005).
  - **Children.** Objects whose owner reference names it, found in the
    kinds the person may list in its namespace. Each comes with its
    status and its events on the timeline as a lane.
  - **YAML.** feos-admin's `YamlView`, with `managedFields` folded.
    Hovering a field shows its description from OpenAPI v3.
  - **Pods**, for an object that has a selector or owns pods: its pods,
    with their logs, console and files (ADR 0006).
- **Kinds with known ways.**
  - Built-in kinds get small additions: a Deployment's scale and
    restart, a node's cordon and drain, a Secret's values shown only
    when asked, a Service's endpoints.
  - Additions for other kinds, and the meaning of whole applications, come from plugins (ADR 0008).

## Consequences

- A cluster's custom resources are shown on the day their operator is
  installed, as well as their definitions describe them. A definition
  without printer columns gets Name and Age.
- Discovery and OpenAPI are read once per context and kept for the
  session, and read again when a definition changes. A watch on
  `CustomResourceDefinitions`, where the person may read them, tells
  when.
- Listing children means one list per kind in a namespace. Thatch asks
  only the kinds the person may list, in parallel, with
  `includeObject=Metadata` tables. Where a kind's profile names its
  children's kinds, it asks only those.
