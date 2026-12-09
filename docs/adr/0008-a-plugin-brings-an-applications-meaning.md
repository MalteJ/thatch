# ADR 0008: A plugin brings an application's meaning, not only its kinds

**Status:** Proposed · **Date:** 2026-12-08

Thatch alone shows every kind as its definition describes it (ADR 0004,
ADR 0005). A plugin knows an application: what its kinds mean, how they
belong together, which steps make up its processes, and what a person
should be told before taking one. A plugin can add:

- **a perspective**: the application's own section in the sidebar, in
  its own words and order;
- **pages for its kinds**, with their tabs and overview arranged for
  that kind;
- **guided actions**: steps that explain, ask, show the change and
  follow its effect;
- **timeline profiles, status rules and relations** between kinds,
  and words for its terms.

A plugin is mostly declared, in its manifest, and the host draws what
it declares in Thatch's look. Where it needs views or logic of its own,
its code runs isolated, in a frame of its own, and reaches the cluster
only through the host and only with the permissions the person granted
it. Plugins come from the marketplace (ADR 0010) or from a file.

FeOS is the first plugin. With it enabled, a person works with
sandboxes, templates and tenants as FeOS means them, rather than with
custom resources that happen to be there.

## Context

A custom resource's definition says what its fields are, not what they
are for. A sandbox's page in plain Thatch is correct and says little:

- that `spec.idle.pauseAfter` is why it paused;
- that the next tool call brings it back;
- that its console goes through a door and not through exec;
- that a template is filled in through a form of its parameters;
- that a tenant is a namespace with RoleBindings of the `sandbox-*`
  roles and service accounts for its agents.

feos-admin knows all this, in hand-written views. Other applications
are the same: a Gardener shoot, a Crossplane claim and its composite, a
Flux kustomization and its source, an Argo CD application. Each has
processes that a person follows in steps (create, promote, roll back,
hibernate, rotate), and each step has a precondition, an effect, and
something to watch until it is done.

VS Code shows what this can become: the editor knows files, and
extensions bring languages. Extensions declare most of what they add in
their manifest (commands, views, settings, menus, activation events),
and run code in an extension host apart from the editor's window.
VS Code suggests an extension when a workspace needs one.

A plugin in Thatch acts in clusters with the person's rights. Plugins
from a marketplace are written by people the person does not know.

## Decision

### What a plugin is

A **repository of its own**, which releases it as a **package**
(`.thatch`, a zip). Thatch's repository holds no plugin. The package
holds:

- **`thatch-plugin.json`, its manifest:**
  - id (`publisher.name`), name, version and publisher;
  - the Thatch versions it works with (`engines.thatch`);
  - its **activation**: the API groups whose presence in a cluster
    makes it useful, e.g. `sandbox.gardener.cloud`;
  - its **permissions** (below);
  - its **contributions** (below).
- **Optionally, its code**: an ES module bundle with its views and its
  steps' logic, and its assets.

### What it contributes, declared

- **`perspectives`**: a section of the sidebar with entries that are
  kinds, filtered lists, or pages of the plugin.
  - FeOS: *Tenants, Sandboxes, Templates, Credentials, Nodes*.
- **`kinds`**: for each of its kinds:
  - the display name and words, e.g. "sandbox" rather than "Sandbox
    (sandbox.gardener.cloud/v1alpha1)";
  - the columns of its list, as JSONPath or as values of the plugin's
    code;
  - **status rules**: which field or condition says it is good,
    waiting, asleep or bad, and what to say about it, e.g. "Paused:
    idle; the next call resumes it";
  - **relations**: the sandbox's pod, its node, its template, the
    tenant it belongs to, beyond owner references;
  - **the page's layout**: which tabs, in which order, which one first,
    and the overview as a grid of widgets. Widgets are the host's
    (conditions, timeline, key–values, events, YAML, logs, children) or
    the plugin's;
  - its **timeline profile** (ADR 0005).
- **`actions`**, each one a guided flow of steps:
  - **explain**: what will happen, in the plugin's words, e.g. "The
    sandbox is suspended on its node and gives its memory back; its
    processes resume on the next call";
  - **ask**: a form, from a JSON schema or from the parameters of a
    template;
  - **check** a precondition, e.g. "the node has room", "the person may
    create RoleBindings here";
  - **change**: objects to create, patch or delete, made from the
    answers. The change goes through ADR 0007: a dry run, a diff, the
    person's confirmation;
  - **follow** the object until a condition or phase is reached, on
    its timeline: "Pausing … Paused in 5.2 s".

  Actions appear where they apply: on a kind's page, in its list, in a
  perspective. They are hidden when an access review says the person
  may not do them.
- **`glossary`**: short definitions of the application's terms,
  shown on hover wherever the term appears.

Most plugins need nothing else. A plugin with only a manifest has no
code that runs.

### Skills for Claude (0.4)

- A plugin may bring **skills for Claude** (ADR 0012), optional:
  `contributions.skills: [{ id, path }]`, each a folder
  `skills/<name>` of its package with a `SKILL.md` in Claude Code's
  skill format (frontmatter `name`, `description`) and reference files.
- **The rule of thumb:** a plugin brings a skill when its objects are
  not general knowledge (FeOS, IronCore), not for Istio or Gardener,
  which a language model knows. Its actions and flows reach Claude as
  tools anyway, with their descriptions; a skill says what they mean
  and when to use which.
- A skill is text: `.md`, `.json`, `.yaml`, UTF-8, nothing executable,
  at most 256 KB a skill and 1 MB a plugin. A package that breaks this
  is refused at install, by the backend and alike in the window's dev
  checks (`skills.rs`, `skills.js`, `testdata/skills.json`). It is
  installed with the package, in `plugins/<id>/skills/…`.
- It is not a permission: it reads and changes nothing. The grant
  dialog and the catalogue note it ("brings a skill for Claude").
- The backend gives the skills of the plugins that run in a window's
  context (turned on, valid, granted, activated by the cluster's API
  groups) as folders to read and as their texts
  (`skills_of_window`, `plugin_skills`).

### Its code, isolated

- **A frame of its own.** A plugin's views and its steps' logic run in
  a sandboxed iframe (`sandbox="allow-scripts"`, an opaque origin),
  served from the plugin's package. One frame per plugin and window.
- **The frame has no Tauri IPC and no network.** Its content security
  policy allows only its own files. It talks to the host with
  `postMessage`, through `@thatch/plugin-api`: requests and streams
  against the cluster, the person's answers, navigation, and Thatch's
  components and theme, which it renders itself with its own copy of
  React and `@thatch/ui`.
- **The host enforces its permissions.** The window passes a plugin's
  requests to the backend with the plugin's id. The backend (ADR 0002)
  checks them against what the person granted, then the API server
  checks them against the person's RBAC. A plugin can do no more than
  both allow.

### Permissions, granted by the person

- A manifest declares what the plugin needs:
  - `kube`: API groups and resources, with verbs, e.g.
    `sandbox.gardener.cloud/*: get, list, watch, create, patch, delete`;
    `core/secrets: list` (no values);
  - `portForward` and `exec`, with the pods' selector they are for;
  - `serviceAccountTokens`, to get a token through TokenRequest, as
    FeOS's door needs;
  - since 0.4, `kubeconfigs: { add: true }`, to hand the window a
    kubeconfig it made ("add kubeconfigs as contexts, each one after you
    confirm it"), which may not run a program or read a file;
  - since 0.4, `contexts: { link: [path patterns] }`, to make linked
    contexts: a context whose credentials Thatch gets, when it needs
    them, with a POST to an object's subresource through the window's
    context, such as
    `/apis/core.gardener.cloud/v1beta1/namespaces/*/shoots/*/viewerkubeconfig`
    ("add contexts that get their credentials through this window's
    context, each one after you confirm it, with" the path). Thatch keeps only that request,
    never the credentials it answers, which stay in memory. The backend
    checks each path against the patterns again; nothing else of the
    request comes from the plugin.
  - Either is confirmed again by the person, each time a kubeconfig is
    added, and once for each linked context, in a dialog that names the
    plugin, the cluster or the source and target, the user or role, and
    when it ends.
- **The person sees them before the install**, in words ("read and
  change sandboxes; forward a port to the leader of the FeOS control
  plane"), and grants them or does not.
- **An update that needs more asks again.** Until the person agrees,
  the plugin stays at its last version.
- A plugin with only declarations still declares what its actions
  change, and is held to it.

### Enabled where it applies

- An installed plugin is active in a context's window when the cluster
  serves one of its activation groups, and the person has not turned it
  off for that context.
- Discovery finds the groups (ADR 0004). When a cluster serves a group
  that a plugin in the marketplace activates on, Thatch suggests it
  once: "This cluster runs FeOS sandboxes. The FeOS plugin knows them
  — install it?"

### The FeOS plugin

The first one, in its own repository,
[github.com/thatch2000/thatch-plugin-feos](https://github.com/thatch2000/thatch-plugin-feos),
published to the marketplace like any other. Its first version declares
only the sandbox's timeline profile, which until then was written into
the window's code; the rest follows. It brings:

- **The perspective** *Tenants · Sandboxes · Templates · Credentials ·
  Nodes*.
- **Sandboxes.**
  - The page: the phase with what it means and when the sandbox will
    pause and hibernate, the timeline with the FeOS profile, then a
    console and files through the door (port forward and a token of a
    service account), its calls, and its object.
  - **Actions:**
    - **create from a template**, with the template's parameters as a
      form;
    - **pause now** and **hibernate now**;
    - **wake**;
    - **delete**.
    Each says what will happen, and follows the sandbox's phase until
    it is there.
- **Templates**: their parameters, the sandboxes made from them, and
  *create a sandbox* as the first action.
- **Tenants**: a namespace, its agents (service accounts) and their
  roles. **Actions:**
  - **create a tenant**;
  - **give an agent access**;
  - **issue a kubeconfig for an agent**, with its lifetime.
  Each step says which RoleBindings and tokens it makes.
- **Credentials**: the namespace's Secrets that sandboxes reach their
  APIs with, values shown only when asked.

Its views come from feos-admin's. feos-admin can later take them back
from the plugin.

## Consequences

- A plugin that only declares can be written by anybody who knows the
  application, in JSON, and cannot do harm beyond what it declares and
  the person grants.
- A plugin with code is held to the same permissions, but its frame
  costs some memory, and its views look like Thatch only as far as they
  use `@thatch/ui`.
- The host's API, its widgets and the manifest's schema become a
  contract that plugins rely on. They are versioned
  (`engines.thatch`), and changed with care after 1.0.
- Without a plugin, Thatch stays as useful as ADR 0004 and ADR 0005
  make it. Plugins add meaning; they are never needed to see a cluster.
