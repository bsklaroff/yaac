Spike results for request 11 — what netshim's container costs beyond its own process

What ran: 10 idle gVisor pods (runsc 20261005, the plan's flags) with one container that sleeps, then 10 with the same container plus netshim beside it as a real pod runs it (its iptables route and rules set, connected to the relay's control socket). Only those pods running; 20 s idle; totals over every runsc sandbox, its stub processes, gofer and containerd-shim-runsc-v1 process, and the pods' cgroups. Script: /home/ben/pamir-spikes/r11/run.sh. Per pod:

| | without netshim | with netshim | **netshim's container adds** |
|---|---|---|---|
| host processes | 5 (1 sentry, 2 stubs, 1 gofer, 1 containerd shim) | 9 (1 sentry, 4 stubs, 2 gofers, 2 shims) | **+4** (2 sentry stubs, 1 gofer, 1 containerd shim) |
| host threads | 33.7 (sentry+stubs 18.4, gofer 6.1, shim 9.2) | 54.2 (23.8, 12.2, 18.2) | **+20.5** |
| host PSS | 22.2 MB (sentry+stubs 10.6, gofers 4.5, shims 7.2) | 33.1 MB (12.7, 8.0, 12.4) | **+10.9 MB** (shim +5.3, gofer +3.5, sentry+stubs +2.2) |
| pod cgroup memory.current (the sandbox's own memory) | 12.6 MB | 19.0 MB | **+6.4 MB** (anon +5.2, kernel +0.8, shmem +0.3, file +0.3) |

So adding netshim to a pod costs about 4 host processes, 20 host threads and 11 MB of host memory, of which about 6.4 MB is charged to the pod (the gofer and the sentry's share) and the rest, mostly the containerd shim (5.3 MB), to containerd's own cgroup. netshim's own resident memory (1.6-1.9 MB) is inside the +6.4 MB. The largest single item is the second containerd shim, which comes from one shim per container (spike 1); if a pod's containers shared a shim, the figure would be about 5 MB lower.

Not run: under runc (no sentry or gofer; netshim is then one process and one containerd shim).
