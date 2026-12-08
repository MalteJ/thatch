# ADR 0011: A plugin can bring a perspective of its own

**Status:** Proposed · **Date:** 2026-12-08

Some applications are more than a few custom resources: a person runs
**processes** with them, across several objects. FeOS sets up a
namespace for an agent's sandboxes and runs sandboxes from templates;
Gardener creates and upgrades shoots. For these, a plugin may bring a
**perspective**: a whole view of the cluster in the application's own
terms, beside Thatch's Kubernetes view, with its own sidebar, home page,
pages and **flows**.

A plugin that only adds meaning to kinds (ADR 0008) still does that, and
nothing else changes for it.

## Context

ADR 0008's `perspectives` were one section at the top of the Kubernetes
sidebar. That puts an application's entries among Kubernetes' own: the
person sees pods, ConfigMaps and FeOS's sandboxes in one list, and a
process like "set up a namespace for sandboxes" is four actions on four
pages, which the person must know to run in order.

Lens has extensions with their own pages, Headlamp has plugins with
their own sidebar entries, and the Gardener dashboard is a whole UI for
one application. What a person wants is to switch: "now I look at the
cluster as FeOS", and back.

## Decision

### The switcher

- Top left, where the brand is, the **perspective switcher**: Thatch's
  logo, the current perspective's name and a chevron.
- Its menu offers **Kubernetes** (built in, the default) and every
  perspective of the window's **active** plugins (ADR 0008: granted,
  enabled, its activation groups served), each with its icon, title and
  short description.
- **Ctrl/Cmd-1** is Kubernetes, **Ctrl/Cmd-2…9** the others, in the
  order of the menu (plugins by id, a plugin's perspectives in its
  order). The command palette lists them as "Switch to …".
- The perspective is part of the route (below). Each context remembers
  its last one; opening a context whose remembered perspective's plugin
  is not active there shows Kubernetes.

### A perspective is a whole view

Declared in `contributions.perspectives` (the schema is in
`docs/plugin-manifest.schema.json`, `$defs.perspective`):

- **`id`, `title`, `description`, `icon`.**
- **`namespace`**: how the top bar's namespace picker reads in it:
  - `label`, e.g. "Tenant" or "Project";
  - `from`: queries whose objects' namespaces are the ones offered, e.g.
    the namespaces that hold sandboxes or `sandbox-*` RoleBindings. The
    other namespaces are behind "Show all".
  - `all`: the label of "all namespaces", e.g. "All tenants".

  The picker is the same component and the same choice of namespace as
  in Kubernetes: switching perspective keeps the namespace.
- **`sidebar`**: sections (`title`, `items`) of entries. An entry has an
  `id`, `label`, `icon`, `description`, and is one of:
  - `home: true`: the perspective's home;
  - `kind: { group, kind }`: the kind's list;
  - `list: { group, kind, where }`: a filtered list of a kind;
  - `page: <id>`: one of the perspective's pages;
  - `flow: <id>`: starts one of the plugin's flows.

  A `kind` or `list` entry shows the number of its objects in the
  namespace (`count: false` turns that off).
- **`home`**: the page the perspective opens on, a dashboard: `widgets`
  in a grid of 4 columns, or `view`, a page of the plugin's code.
  `homeAll` is an optional second dashboard for when the namespace
  picker is on all namespaces (a tenant's home and the overview of all).
- **`pages`**: more pages of the same two forms, each with `id`, `title`
  and `description`.

Pages, lists and objects opened from a perspective stay in it: the
sidebar is the perspective's, and an object's page is the same page as
in Kubernetes (its layout, status rules, notices and actions from
ADR 0008).

### Dashboard widgets, the host's

Each widget has a `widget` type, a `title`, an optional `span` (1–4
columns) and a **query**: `{ group, kind, namespace, selector, where }`.
`namespace` is `current` (the picker's, the default; all when it is on
all) or `all`. The host lists (and watches) the objects with the
person's rights and, for a plugin, within its granted permissions. A
query the person may not run shows as such, not as zero.

- **`stat`**: a tile with a number: the objects' count, or `sum` of a
  path; optionally `of` (a second query: "3 of 5"), a `tone`, and a
  `link` (a sidebar entry's id).
- **`distribution`**: the objects by the value of a path (`by`), e.g.
  sandboxes by phase: a bar and a legend, or tiles (`as: tiles`), with
  `order` and `tones` per value.
- **`breakdown`**: the objects counted by a path (e.g. per namespace),
  one row each with a bar, optionally with `keys` (a query and path
  whose values are listed even at zero).
- **`list`**: rows of the objects, with `columns` (JSONPath), a
  `filter`, `sort` and `limit`; a row opens the object.
- **`meter`**: one bar per object, `value` of `max` (paths), e.g. a
  node's sandboxes of its capacity.
- **`attention`**: the objects that match one of its `rules` (a
  predicate, a `title` and a `tone`), most severe first: "needs
  attention".
- **`activity`**: the recent events of the query's kinds (involved
  objects), newest first.
- **`text`**: a few lines in the plugin's words.
- **`view`**: a widget of the plugin's code, in its frame.

### Flows

An **action** (ADR 0008) is one change on one object or a few,
explained, asked, checked, dry-run, shown as a diff and applied, then
followed. It runs in a dialog and is gone when it is closed.

A **flow** is a **process across several objects**: a stepper whose
steps are actions, forms and sub-flows, in order, with data passed from
one step to the next, and an **end** that shows the result. It differs
from an action in that:

- it is a **page** (`#/p/<perspective>/flow/<flow>/<run>`), with its
  steps and progress on the left;
- it is **kept** per context in the window's storage: a reload, a crash
  or closing Thatch does not lose it. A run keeps its answers and, of
  each step, the objects it made (their kind, namespace, name, uid),
  never a Secret's value or a token;
- it can be **resumed**: a step that was done stays done; the step that
  was running starts again with its check, so that what changed in the
  meantime is seen;
- it **ends** with a result: what was made, links to it, and things to
  take away (a kubeconfig, a command).

Every change in a flow is an action's change step: a dry run, a diff,
the person's Apply (ADR 0007).

Declared in `contributions.flows`: `id`, `title`, `description`,
`icon`, `perspective` (where it shows; its steps run in any), `steps`
and `end`. A step has an `id`, a `title`, an optional `if` (a template;
the step is skipped when it renders empty or "false"), and is one of:

- **`ask`**: a form (a JSON schema, like an action's ask);
- **`explain`**: a text;
- **`action`**: one of the plugin's actions, with `target` (the object
  it acts on: group, kind, namespace and name, as templates) and
  `answers` (templates that fill its form; the person still sees it);
- **`choose`**: pick an existing object of a query, or "a new one"
  (e.g. an existing namespace or a new one); the choice is the step's
  `object`, for a new one `{ metadata: { name } }` with the name typed,
  and `steps.<id>.new` is true, so that a later step's `if` can skip
  creating what exists;
- **`flow`**: another of the plugin's flows, with `answers`.

Templates in a flow see `flow.answers` (all answers so far, merged),
`steps.<id>.answers`, `steps.<id>.object` (the object the step made,
chose or acted on, as the server returned it) and `steps.<id>.objects`,
and `ns`. A step whose `if` is false is skipped, e.g. "the namespace
exists already".

**The end** (`end`) has a `title` and `text` (templates), `links` (to
objects: `{ label, group, kind, namespace, name }`) and `results`:

- `{ type: "text", label, value }`: a value to copy, e.g. a command;
- `{ type: "kubeconfig", label, serviceAccount: { namespace, name },
  audiences, expirationSeconds }`: a kubeconfig for a service account,
  made by Thatch: a token from the TokenRequest API (which the plugin's
  `permissions.serviceAccountTokens` must allow, and the person's RBAC
  too), the window's cluster's server and CA. It is shown once and
  saved to a file only when the person asks; it is not kept with the
  run.

### Sections in the Kubernetes perspective

ADR 0008's sidebar section is now `contributions.sidebarSections`: a
section at the top of the Kubernetes perspective's sidebar, with
entries `kind`, `list` or `view`. A plugin without a perspective
changes only the Kubernetes perspective, as before.

A manifest written for Thatch 0.2 has that section as
`contributions.perspectives` with `entries`; Thatch 0.3 reads such an
item as a `sidebarSections` item, so that installed plugins keep
working.

A plugin's kinds stay visible in the Kubernetes perspective, with their
pages, status rules, notices and actions, whether or not it has a
perspective.

### Routes

```
#/p/<plugin>.<perspective>                        its home
#/p/<plugin>.<perspective>/page/<page>            a page
#/p/<plugin>.<perspective>/list/<entry>           a list entry
#/p/<plugin>.<perspective>/flow/<flow>/<run>      a flow's run
#/p/<plugin>.<perspective>/kinds/…                any route of the Kubernetes
                                                  view, inside the perspective
#/p/<plugin>/<entry>                              a sidebarSections entry
```

A plugin's id has one dot (`publisher.name`), so a perspective's key
`maltej.feos.feos` and a section's plugin `maltej.feos` are told apart.

### Versions

The fields of this ADR need **Thatch 0.3.0**: a manifest with
`perspectives` in the new form, `flows` or `sidebarSections` must say
so in `engines.thatch` (a range that takes no version before 0.3.0),
or it is refused. Thatch 0.2 refuses such a manifest anyway; the range
makes it say why.

### Contract changes 0.4

What a plugin may rely on with `engines.thatch` from **0.4.0**. A
manifest that asks for `kubeconfigs` or `contexts` permissions must not
take a Thatch before 0.4.0 (as for 0.3.0 above); the rest is read by
0.3 as before, or refused with a problem that says which field.

- **Discovery reads every version of a group.** A kind is found in the
  preferred version when it serves it, else in the newest by
  Kubernetes's order (v1 > v1beta2 > v1beta1 > v1alpha1). A `kinds[]`
  entry, a query or a widget may name a `version`; the kind is used in
  it when the cluster serves it there.
- **Contexts from a plugin** (ADR 0008, `docs/bridge.md`):
  `addKubeconfig(text, { name, ttl })` and
  `addLinkedContext({ name, badge, request, kubeconfigPath, expiresPath })`,
  each confirmed by the person. Linked contexts show under their source
  on the start page and in the cluster menu, with their role.
- **`clipboard.writeText(text)`** for a frame, on a click in it.
- **Actions** have `primary` and `order`. The page header shows up to
  three as buttons (primary ones first, then by order); the rest go in
  a ⋯ menu, destructive ones last, apart and red.
- **A `view` widget without a `query`** renders its view.
- **Forms:** `enumLabels` (a list beside `enum`, or an object by value)
  and `oneOf` of `{ const, title }` give a select its words. An ask
  step's `schemaFrom` may be a source: `get` (one object) or `query` (a
  list, with `where`), its `fields`' choices read by JSONPath (`enum`,
  or `items` with `value`, `label`, `where`, `default`), and then a
  `function` of the plugin's code that gets `ctx.source` and
  `ctx.schema`. A flow step may have `schemaFrom` without `ask`. Hidden
  fields (`x-hidden`) take their default each time the form is made,
  and `x-derive` fields are worked out anew whenever the form changes,
  also after Back.
- **Templates:** the filters `eq:x`, `ne:x`, `not` and `omitIf:x`
  (`{{ answers.confine | bool | omitIf:false }}` leaves a field out of
  a patch, and so out of its diff, when it is not set).
- **Predicates:** `notEquals`, `atLeast`, `atMost`, `after`, `before`
  (values may be templates), `within` (a time before now and a
  duration), and `conditions`, the list a `condition` is looked for in
  (`.status.constraints`; `.status.conditions` by default).
- **Follow after this change:** a follow step's `afterChange` is
  `generation` (`.status.observedGeneration` ≥ the generation the change
  made) or a time's path (later than the change, by the server's
  clock: Thatch's `managedFields` entry). Its `until` holds only then;
  its templates read `change.generation` and `change.at`. A kind without
  `metadata.generation` (IronCore's Machines) has no observedGeneration:
  there `generation` holds once the object has another `resourceVersion`
  than the change gave it and a condition's `lastTransitionTime` is at
  the change or later.
- **Attention rows** of a rule with its own `query` link to that kind;
  a rule's `pill` is a path whose value its pill shows (`.status.state`).
- **Stat** `unit` (with `sum`): GiB, MiB, TiB, GB, … the sum of
  quantities (`32Gi`) is shown in; another word is only shown after it.
  **List** columns may be a value of the plugin's code (`value`), as a
  kind's.
- **Tabs:** `timeline` and `events` in a layout are tabs of their own:
  the timeline, and the list of events.
- **The namespace picker:** `namespace.from` may be one query, and a
  query's `path` reads the namespace in each object (a Project's
  `.spec.namespace`).
- **Skills for Claude** (ADR 0008, ADR 0012), optional:
  `contributions.skills: [{ id, path: "skills/<name>" }]`, a folder with
  a `SKILL.md` (frontmatter `name`, `description`) and reference files,
  text only, at most 256 KB a skill and 1 MB a plugin, checked at
  install. A plugin brings a skill when its objects are not general
  knowledge; its actions and flows reach Claude as tools anyway, with
  their descriptions.
- **Diffs** (actions, flows, Claude's proposals) leave out what the
  server sets (`generation`, `resourceVersion`, `uid`,
  `creationTimestamp`, `managedFields`, `selfLink`, and `status` unless
  the change sets it), and never show a Secret's values: each is
  `••• (N bytes)`, one that changed `••• (M bytes, changed)`.
- **Secret answers** are not kept with a flow's run in the window's
  storage: a field with `secret: true` (or `format: password`,
  `writeOnly`), or an answer that an action puts into a Secret's `data`
  or `stringData`. It is typed hidden; after a reload the flow goes back
  to the step that asked for it.
- **Attention rules** may have a `lookup` (one or a list): the object
  of a kind whose name is at a path of this one, and a value in it at a
  JSONPath template, read by `when` and `title` as `lookup.<as>` (a
  Shoot's Kubernetes version's `expirationDate` in its CloudProfile).

### Contract changes 0.4.2

- **A kind's list columns are added** to the server's (its Table's), after
  the name, instead of taking their place. A column takes the place of a
  server column on purpose with `replaces` (its name, or a list; `status`
  is the server's status column, whatever it is called), and
  `hideColumns` on the kind leaves server columns out. A plugin that
  wants its own columns only, as before, hides the others.
- **Proxy paths:** `pods/proxy` and `services/proxy` (`…/pods/<name>[:port]
  /proxy/<path>`) are allowed with a grant of that subresource, and only
  with GET; another subresource has no path after it, and the old
  `/api/v1/proxy/…` paths are refused. The window and the backend agree
  (testdata/permissions.json).
- **A layout's tabs** each appear once; a tab listed twice is a problem.
  `timeline` and `events` are two tabs (0.4.0).
- **A follow step's `timeout`** may be a template that gives a duration
  (`{{ answers.wait }}`); one that gives none is the default, 2m.

## Consequences

- Thatch's top left is a switcher; the brand moves into it.
- The host grows a dashboard of widgets and a flow runner; both are
  data, read from the manifest, and hold no application's words.
- Plugins of an application with processes (FeOS, Gardener) are
  rebuilt around a perspective; others are untouched.
- A flow's run lives in the window's storage, per context. It holds
  names, never secrets; a token is made at the end and shown once.

## Alternatives

- **Pages of a plugin inside the Kubernetes view.** That is what 0.2
  had; it does not let a person look at the cluster as the application.
- **A flow as a long action.** An action's dialog is gone when it is
  closed, and one target object does not fit a process over several.
- **Flows in the plugin's code only.** Possible with `view` pages, but
  then every plugin builds its own stepper, persistence and diff, and
  the person cannot rely on every change being shown first.
