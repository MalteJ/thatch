# ADR 0007: A change is shown before it is made

**Status:** Proposed · **Date:** 2026-12-08

Every change Thatch makes goes the same way:

1. Thatch prepares it.
2. The server checks it with a dry run (`dryRun=All`).
3. Thatch shows the person what would change, as a diff of the object
   before and after, `managedFields` left out.
4. The person applies it.

An edit of YAML is applied with the `resourceVersion` it was read at,
so that a change made meanwhile is a conflict and not lost. Deleting
asks once more, with an armed button as in feos-admin, and names what
goes with the object: its children by owner reference and its
finalizers. When an object is managed by a GitOps controller or an
operator, Thatch says so before the change.

## Context

A desktop app with a person's rights can change anything those rights
allow, often in production. `kubectl edit` shows nothing before it
applies, and `kubectl diff` is a separate step. The API server can do a
dry run of any write: it runs admission, defaulting and validation and
returns the result without storing it.

Objects that a controller owns are changed back by it. That is the
case for a pod of a ReplicaSet, a resource that Flux or Argo CD
applies, or a field that a server-side apply manager owns. Their
`managedFields` and their labels and annotations say who that is:

- `kustomize.toolkit.fluxcd.io/*`
- `argocd.argoproj.io/*`
- `app.kubernetes.io/managed-by`

## Decision

- **Edit.**
  - The YAML editor is CodeMirror 6, with the kind's OpenAPI v3 schema
    for completion and validation (ADR 0004).
  - Saving runs a dry run update, then shows the diff of the stored
    object and the result, then the real update with the same
    `resourceVersion`.
  - A conflict shows the new version beside the person's edit.
- **Actions** (scale, restart, cordon, drain, suspend and resume of a
  CronJob or a Flux object) are patches. Each shows its patch and the
  dry run's diff, in one dialog, before it is applied.
- **Create.**
  - A YAML document or several, pasted or opened from a file.
  - Applied with server-side apply as the field manager `thatch`,
    after a dry run with a diff for each object.
- **Delete.**
  - Asks with an armed button.
  - Lists the children that go with the object by owner reference,
    and the finalizers that will hold it.
  - Removing finalizers is a separate action of its own, never part of
    a delete.
- **Who else manages it.** Before an edit, Thatch reads the object's
  managers and its GitOps labels. It shows "Flux applies this object
  from `<source>`; your change will be undone at its next
  reconciliation" and offers to suspend the reconciliation where the
  person may.
- **Read-only contexts** (ADR 0003) offer none of this.

## Consequences

- Each change costs a request more and a click more. For a cluster
  people run production in, that is the point.
- A change refused by admission is refused at the dry run, with the
  webhook's message, before anything is changed.
