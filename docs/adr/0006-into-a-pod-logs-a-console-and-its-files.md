# ADR 0006: Into a pod: its logs, a console and its files

**Status:** Proposed · **Date:** 2026-12-08

A pod's page, and the Pods tab of an object that owns pods, has:

- **Logs**: a container's log, followed while it lasts, from all of a
  workload's pods at once if asked.
- **Console**: a terminal, xterm.js, with a shell in a container over
  exec, or attached to it. Where the container has no shell, an
  ephemeral debug container with one.
- **Files**: a container's files, browsed, read, downloaded and
  uploaded, through exec with `tar`, `ls` and `cat` as `kubectl cp`
  does it. The console and the files take the full height of the
  window, as in feos-admin.
- **Port forward**: a container's port on a local port, kept while the
  window is open and listed in the status bar.

## Context

`pods/log`, `pods/exec`, `pods/attach`, `pods/portforward` and
`pods/ephemeralcontainers` are the API server's ways into a pod. Exec,
attach and port forward speak WebSockets: the `v5.channel.k8s.io`
protocol for exec and attach, and port forward over WebSockets since
1.31, with SPDY before it. `@kubernetes/client-node` does exec, attach,
logs and port forward.

feos-admin's console and files go through gardener-feos's door, a
service of its own that sandboxes are reached by, not through exec. In
Thatch that is the FeOS plugin's business (ADR 0008).

A container made from a distroless image has no shell, no `tar` and no
`ls`. `kubectl debug` adds an ephemeral container to such a pod, which
shares its process namespace when asked to, and sees the other
container's files under `/proc/<pid>/root`.

## Decision

- **Logs** stream with `follow=true`, `timestamps=true` and `tailLines`
  to start.
  - They are shown in a virtual list, coloured where they carry ANSI
    colours, with a filter, a jump to now, and wrap on or off.
  - Logs of several pods are merged by their timestamps, each line
    marked with its pod.
  - `previous=true` shows the container's last run when it restarted.
- **The console** is xterm.js.
  - Its bytes go over a `MessagePort` to the main process, which holds
    the exec's WebSocket (ADR 0002). A resize is sent on the resize
    channel.
  - The shell is the first of `bash`, `sh` and `ash` found in the
    container (`/bin/sh -c 'command -v bash || …'`).
  - When the container has none, Thatch offers a debug container: an
    image the person chooses (`busybox` by default), targeting the
    container, with a shell. The person is told that the pod's spec
    changes and that the debug container stays until the pod goes.
  - A console can also be a window of its own. It closes when its
    WebSocket closes.
- **Files** use exec, as `kubectl cp` does:
  - `ls -la --time-style=full-iso` (or busybox's `ls -la`) to list,
    parsed as feos-admin's `parseLs` parses it, with symlinks shown;
  - `cat` to read;
  - `tar cf -` to download;
  - `tar xf -` to upload.
  The files of a container without these tools are read from a debug
  container, under `/proc/1/root`, when the person agrees to add one.
- **Port forwards** are kept by the main process. The local port
  listens on `127.0.0.1` only. A forward is listed with its pod and
  port, and stopped with the window or by the person.

## Consequences

- Exec, a debug container and port forward need their own rights
  (`pods/exec`, `pods/ephemeralcontainers`, `pods/portforward`). Thatch
  asks first and offers only what is allowed.
- The files view depends on tools in the container. It says so when
  they are missing, and does not guess.
- A debug container cannot be removed from a pod. Thatch asks before
  adding one, every time.
