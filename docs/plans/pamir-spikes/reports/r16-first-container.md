Spike results for request 16: what a pod's first container should be

Short answer: **A as asked does not hold.** runsc refuses to start any container in a sandbox whose first container has been created but not started. Two things do work, each 100 of 100 for a workload that dials out in its first instruction (gVisor 20261116.0, `grouping = true`):

- **A′, a gate:** the caller's first container starts first, but its program is held by a 34 KB static Pamir binary (bind-mounted read-only) until netshim writes a ready file into `/run/pod`, and then the gate execs the caller's program in its place. It costs nothing measurable, but the pod still lives exactly as long as its first container.
- **B, a pause container:** a pod gets one more container as its sandbox root. That buys netshim-first ordering, a restart of any container alone, the caller's first included, and a pod that ends only when Pamir ends it. Per pod it costs +2 host processes, +10 threads, +2.4 MB host memory and +2.5 MB in the pod's own cgroup.

Under runc neither question arises. Scripts: /home/ben/pamir-spikes/r16/ (a.sh, b.sh, cost.sh, runc.sh, gate.c, pause.c); numbers in cost.txt.

## A. Start netshim before the first container's program

Through containerd's task API: `Create` on the caller's first container (so the sandbox exists, in state created), then `Create` and `Start` on netshim. **netshim's `Start` is refused:**

```
OCI runtime start failed: starting container: starting sub-container [pamir-shim …]:
sandbox is not in started state, cannot start subcontainer: state=created
```

That is runsc's own check: a sub-container may start only once the sandbox's root container has started. `Create` on netshim is accepted; `Start` is not. (Spike node program switch: `DEFER_FIRST=<container>`.)

What it means for the workload today. I started the caller's first container, then netshim at once (the plain order the rule implies): the first dial **failed 20 of 20** (`nc` to 192.0.2.1:9000 at once, "network unreachable", because netshim's route and redirect were not in place yet). netshim came up about 100 ms after the workload started.

**Short of a pause container, a gate works.** The caller's first container runs `/.pamir/gate /run/pod/.netshim-ready 5000 <the caller's program and args>`. The gate is a 34 KB static binary (musl), bind-mounted read-only at `/.pamir` from Pamir's own files. It polls for the file every millisecond, then `execvp`s the caller's program, which becomes PID 1 of that container with its own argv. netshim writes `/run/pod/.netshim-ready` (the pod's sentry tmpfs) right after its rules are set and its listener is bound. Result: **the first dial got through 100 of 100** (`broker: pod=<id> dst=192.0.2.1:9000` in every workload's log). In a single sample, the pod was up in about 0.65 s, and the workload held about 0.1 s longer than it would otherwise run.
- Costs: no extra container, process, thread or memory. Pamir has to rewrite the first container's process args (it already resolves them from the image config), and it adds one read-only mount to a caller's container.
- Limits: the pod still lives exactly as long as its first container. That container can't be restarted alone (killing the sandbox root under gVisor stops every container in it, spike 14). If netshim never becomes ready, the gate gives up after its timeout, the first container exits, and with it the pod. Only the start is gated: a netshim restarted later finds the redirect still in the sandbox's network stack and its ready file still there, so nothing waits again, and nothing needs to.

## B. A pause container, as Kubernetes has

The pause program: `for (;;) pause();` with SIGTERM/SIGINT exiting, static with musl, 13 KB, the only file in a `FROM scratch` image (`localhost/pamir-pause:16`). It runs as the sandbox's root container with a read-only root (`root.readonly`). netshim and the caller's containers join it.

**Cost per pod** (request 14's method: 10 idle pods per row, 20 s, gVisor 20261116.0, grouping on, netshim as a real pod runs it):

| | processes | host threads (shim) | host PSS (shim) | pod cgroup memory.current |
|---|---|---|---|---|
| workspace + tree + netshim | 10 (sentry 1, stubs 5, gofers 3, shim 1) | 56.2 (11.5) | 23.2 MB (5.9) | 19.8 MB |
| pause + workspace + tree + netshim | 12 (sentry 1, stubs 6, gofers 4, shim 1) | 66.0 (12.3) | 25.6 MB (6.0) | 22.3 MB |
| the same, pause with a writable layer | 12 | 66.6 | 25.7 MB | 22.6 MB |
| **pause adds** | **+2** (1 sentry stub, 1 gofer) | **+9.8** | **+2.4 MB** | **+2.5 MB** |

- **No writable layer: yes**, it runs fine with a read-only root, but that saves nothing measurable: an idle container's writable layer costs about nothing.
- **No gofer of its own: no.** runsc starts a gofer for every container's root, the pause container's included (gofers went from 3 to 4). The one item that could avoid it is gVisor's EROFS root (an image file the sentry mounts itself), which I did not try.
- In request 14's terms, a pause container costs about what a third caller container does (the 2→3 container step was +2 processes, +11 threads, +2.7 MB).
- The pod's cgroup K=3 baseline here (19.8 MB) is higher than request 14's (16.6 MB). This run used the netshim image rebuilt for spike 16 with the same base. Compare rows within this table.

**With it** (b.sh; pause, netshim, workspace, tree):
- **netshim before the workload:** the node program starts pause, then netshim, waits for netshim's `shim: up` (`WAIT_READY=net`), then starts the caller's containers. **The first dial got through 100 of 100.** Single sample: netshim ready about 85 ms after its start, the pod up in about 0.8 s, about 140 ms more than without a pause container.
- **Any container stopped and started again alone,** the caller's first included: the workspace (first caller container), then netshim, then tree, each killed, deleted and started on a fresh layer in the same sandbox. Each time the others kept running and their PID 1 start times were unchanged. The new workspace saw what the old one left in `/run/pod`, and its first dial got through again. One shim and one sentry throughout.
- **The pod ending only when Pamir stops it:** I killed both caller containers. pause and netshim kept running, the sandbox stayed (exec into netshim worked), and a workspace was started into it again. The pause container's exit appeared in the event stream only when Pamir removed the pod.

**How the pod's end is seen** (my assumption, stated): with pause as the root, no caller container's exit ends the sandbox, so the node program decides when the pod is over. I assumed Kubernetes' rule:
- **The pod is over when every caller container has exited and none is to be started again under the pod's restart policy.** The node program watches the caller containers' `/tasks/exit` events, which arrive per container (spike 14), and then stops netshim and pause itself.
- **pause's own exit means the sandbox died** (an OOM kill or a sentry crash, which take every container at once and report `/tasks/oom` for each, spike 14). That is "the pod died", whatever the restart policy says.
- netshim's exit is never the pod's end: it is restarted as now.
- An alternative: a pod names the containers whose exit ends it. That is simple, but every caller would have to say.

## Under runc

Neither question arises. A runc pod has no sandbox root: each container is its own process tree in the network namespace Pamir pinned before any container started. Checked (runc.sh): netshim created first, the node program waited for it (ready 0.47 s), then the caller's containers started. Killing the pod's first container (netshim in that run) left the others running. It was started again alone, and one grouped shim served throughout. So under runc Pamir can order, wait and restart freely, with no gate and no pause container.

I could not show the first dial getting through under runc, because of how the spike runs netshim there, not the ordering:
- as root, netshim lacks `CAP_DAC_OVERRIDE` and can't reach `egress.sock` in the pod's 0770 directory;
- as the pod's uid it gets no ambient capabilities, so its `ip route` setup fails.

The plan's runc netshim needs `NET_ADMIN` as the pod's user, through ambient capabilities, which the spike node program doesn't set. The redirect's timing doesn't depend on any of this, since nothing of the caller's starts until netshim is ready.

## To decide

- **A′ (gate)** keeps "the first container is the caller's" with nothing extra running, at the price of the pod living and dying with that container.
- **B (pause)** costs about 2.4 MB of host memory, 2.5 MB of pod memory, 2 processes and 10 threads per gVisor pod. In return a caller's container is never the sandbox, the node program owns the pod's lifetime, and netshim-first ordering needs no change to any caller's container.
- A **mix**: a pause container only for pods that carry connections (those already have netshim and so need the ordering), and the caller's first container as the root for the rest. Pods without netshim then pay nothing.

Spike node program additions: `DEFER_FIRST=<container>` (A), `WAIT_READY=<container>` (B), `rootReadonly` on a container, and netshim writes `<pod-dir>/.netshim-ready` once up.
