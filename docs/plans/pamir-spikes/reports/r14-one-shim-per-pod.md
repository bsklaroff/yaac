Spike results for request 14: one containerd shim for a pod's containers

Short answer: yes, through the plain container and task API. The shims already group a pod's containers by `io.kubernetes.cri.sandbox-id`, which Pamir already sets. runc's shim does this by default. runsc's shim does it only when a host-wide shim config file says `grouping = true`, and only from gVisor release-20261102.0 on, because older releases fail to delete a grouped container. Every check passed with one shim per pod, under both runtimes. A three-container gVisor pod saves 2 processes, 16 threads and about 8 MB of host memory. Scripts: /home/ben/pamir-spikes/r14/ (grouptest.sh, killdbg.sh, verify.sh, restarts.sh, cost.sh); raw numbers in cost-runsc.txt and cost-runc.txt there.

## 1. Why one shim per container today

It is the runsc shim's own choice, and none of the other suspects:
- Not the annotations: the spike node program already sets `io.kubernetes.cri.container-type` and `io.kubernetes.cri.sandbox-id`, and the containers already join the first one's sentry with them.
- Not containerd or CRI: containerd asks the shim binary where to connect for each new task (`shim start`), and the shim answers.
- The grouping key: `pkg/shim/v1/manager.go` `Start()` names the shim's socket after `io.kubernetes.cri.sandbox-id` (or CRI-O's sandbox id) only when grouping is enabled, and after the container id otherwise. When the socket for that key already exists and accepts a connection, it returns that address, so containerd reuses the running shim.
- Enabled by: `Options.Grouping` (`grouping` in TOML). It is read by `GetRuntimeOptions()`, which reads only a global file, the first of `/run/containerd/runsc/config.toml`, `/etc/containerd/runsc/config.toml`, or `config.toml` in the bundle directory. It is **not** read from the per-container `config_path` that Pamir passes in `runtimeoptions.v1.Options`. Tested: `grouping = true` at the top of the handler's `config_path` file still gave 2 shims for a 2-container pod; the same line in `/etc/containerd/runsc/config.toml` gave 1.

runc's shim (`containerd-shim-runc-v2`) groups by `io.kubernetes.cri.sandbox-id` with no setting: a 2- or 3-container runc pod already had one shim. Dropping the annotation (`NO_SANDBOX_ID=1` in the spike node program) gave one shim per container.

## 2. What Pamir must set (runsc)

- The two annotations it already writes on every container: the pod's first container id as `io.kubernetes.cri.sandbox-id`, and `container-type` sandbox/container.
- A global shim config file holding `grouping = true`. `/run/containerd/runsc/config.toml` is checked first and lives on tmpfs, so the node program can write it at start and nothing lingers after an uninstall. The file is host-wide: every runsc shim on the machine reads it, including any a CRI on the same host starts. Containers without a sandbox-id annotation group by their own id, so they keep one shim each. The same file also feeds the shim's other global options (shim_cgroup, log_level, root, binary_name). Pamir should write only `grouping`.
- **gVisor ≥ release-20261102.0.** On release-20261005.0 (the version these spikes started on, and what yaac pins today in `GVISOR_VERSION`), deleting any task but the last in a grouped shim fails with `failed to invoke shutdown: ttrpc: marshal called with nil`. The shim's `Shutdown` returns a nil response while it still serves other containers. Pamir's removal then gives up with the container kept. Upstream fixed it in 5066e07d ("shim: Fix task deletion when the shim serves other containers", 2026-10-21), first released in 20261102.0. Everything below ran on release-20261116.0. Downloading it showed that gVisor releases are now published only as `gvisor.tar.{bz2,zstd}`; the per-binary `.../x86_64/runsc` URLs return 404. That matters to yaac's gvisor-installer whenever it moves past 20261005.0.

## 2a. The checks, with one shim (runsc 20261116.0, `grouping = true`; and runc)

The pod: workspace, tree, netshim (as a real pod runs it, with its iptables, connected to the relay), and a "hog" container; pod memory 256 MB.

| check | runsc, one shim | runc, one shim |
|---|---|---|
| containers per shim | 1 shim, 1 sentry; all 4 tasks report the sandbox's pid | 1 shim |
| second container joins the first's sentry | yes; `/run/pod` (sentry tmpfs) written in workspace is read in netshim | n/a (host dir shared) |
| exec into each container | ok, all 4 | ok, all 4 |
| each container's output in its own file | yes: workspace.log, tree.log, net.log, hog.log each hold only their own lines | yes |
| exit event per container | tree `exit 7` → one `/tasks/exit` for tree, status 7; the others keep running | same |
| OOM | hog passes the pod's 256 MB → `/tasks/oom` for **every** container, then each exits 137 (the sentry is the pod's one process, so the whole pod dies) | `/tasks/oom` for hog only, hog exits 137, the others run on (per-container cgroups) |
| netshim restarted alone (kill, delete task/container/snapshot, new container on a fresh layer, same sandbox) | ok: same sentry, same shim, the workspace's process untouched, the new netshim sees the pod's `/run/pod` and runs | ok: same shim, new netshim pid, others untouched |
| node program restarted (a new process reading pods back) | adopted, 3 running | adopted, 3 running |
| containerd restarted | the shim stays up while containerd is down; after restart containerd reconnects to it: tasks listed RUNNING, exec works, netshim restarts again, a killed container's exit event arrives, the pod is removed and the shim exits | same |

Grouping changes none of the events. I ran the same pod under runsc with grouping off (4 shims): identical exit and OOM events, the same pod-wide OOM. Two more facts, the same with or without grouping: under gVisor, killing the pod's first container (the sandbox's root) stops every container in it, so netshim must never be a pod's first container; and the runc OOM-per-container difference comes from the node program putting each runc container in its own cgroup, not from the shim.

Spike node program additions: `restart <ns> <id> <container>`, and `NO_SANDBOX_ID=1` for the ungrouped runc baseline.

## 3. Savings: request 11's table with a shared shim (runsc)

10 idle pods per row, 20 s idle, gVisor 20261116.0, the plan's flags, netshim as a real pod runs it. Per pod:

| | processes | host threads (of which shims) | host PSS (of which shims) | pod cgroup memory.current |
|---|---|---|---|---|
| 1 container | 5 | 33.1 (9.1) | 16.8 MB (5.7) | 8.9 MB |
| 2 containers (app + netshim), shim each | 9 | 54.2 (18.2) | 25.1 MB (9.8) | 13.7 MB |
| 2 containers, one shim | **8** | **45.5** (10.4) | **21.1 MB** (5.8) | 13.6 MB |
| 3 containers (workspace + tree + netshim), shim each | 12 | 72.6 (27.5) | 31.9 MB (13.9) | 16.8 MB |
| 3 containers, one shim | **10** | **56.8** (11.5) | **23.8 MB** (6.2) | 16.6 MB |

- Saved by one shim: 2-container pod −1 process, −8.7 threads, −4.0 MB; 3-container pod −2 processes, −15.8 threads, −8.1 MB. A container joining a grouped shim adds about 0.6–1.3 threads and 0.1–0.3 MB to it, against about 9 threads and 4 MB for a shim of its own.
- netshim's container now adds (2-container one shim vs 1 container): +3 processes (2 sentry stubs, 1 gofer), +12.4 threads, +4.3 MB host PSS, +4.7 MB in the pod's cgroup. Without grouping, on this same version: +4 processes, +21.1 threads, +8.2 MB.
- The shim's memory is charged to containerd's cgroup, not the pod's, so the pod cgroup column barely moves.
- Request 11's figures came from 20261005.0, whose single-container pod measured 22.2 MB PSS against 16.8 MB here. Compare rows within this table, not across the two reports.

## 4. runc (containerd-shim-runc-v2)

Same 10 pods per row; per pod:

| | shims | shim threads | shim PSS | container processes' PSS | pod cgroup |
|---|---|---|---|---|---|
| 1 container | 1 | 10.3 | 4.3 MB | 0.14 MB | 0.27 MB |
| 2 containers, shim each (no sandbox-id) | 2 | 21.2 | 7.7 MB | 0.33 MB | 0.61 MB |
| 2 containers, one shim (the default with Pamir's annotation) | 1 | 10.4 | 4.4 MB | 0.33 MB | 0.64 MB |
| 3 containers, shim each | 3 | 31.1 | 11.1 MB | 0.38 MB | 0.86 MB |
| 3 containers, one shim | 1 | 10.6 | 4.7 MB | 0.38 MB | 0.88 MB |

Under runc the shim is most of a pod's host cost: one shim saves 3.2 MB and 11 threads for a 2-container pod and 6.5 MB and 20.5 threads for 3. Pamir gets this already through the annotation it sets; nothing more to do.

## 5. Other routes (not needed, recorded for completeness)

containerd 2.x also has a sandbox route. A container whose `sandbox` field names a sandbox in containerd's sandbox store (made through the Sandbox Controller API with the `shim` sandboxer) reuses that sandbox's shim without calling `shim start`. It does so only when the shim's bootstrap version is ≥ 3 (task v3 / the sandbox API), and lower versions fall back to invoking the shim binary. gVisor's shim moved to task v3 on 2026-11-25 (2e4e7f04), after the releases tested here. So for runsc that route would need the newest gVisor plus Pamir driving the sandbox API, and it would buy nothing the annotation plus `grouping = true` doesn't already give. No upstream or CRI change is needed.

## Undecided, for you

- Whether Pamir writes `/run/containerd/runsc/config.toml` itself at start (my suggestion: yes, only `grouping = true`, and refuse to run if the file exists with other content it didn't write), or documents it as an install step.
- The minimum gVisor version becomes 20261102.0 for grouped pods. yaac's k8s install pins 20261005.0 today. If a kind cluster ever sets grouping (it doesn't now), the same deletion bug would hit it.
