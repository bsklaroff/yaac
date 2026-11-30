Spike results for spike 28: how much of netshim's wait a pod's start can take back

**Fastest layout that keeps the first dial at 100 of 100: "early". Median 189 ms, p90 227 ms** from the start request to the workload's first instruction, against **398 ms** for spike 26's order run the same way here (spike 26 itself measured 305 ms on a pod without a user mapping; the comparable row here is 286 ms, see the breakdown). 100 of 100 first dials got through. Spike 26's 165 ms "no ordering" came from a pod whose workload was the sandbox's root and started before netshim, a layout that no longer exists. Here, starting the callers without waiting for netshim gave 343 ms. The early layout beats it, because it overlaps work instead of only dropping the wait.

What early requires of pamird's start sequence, in order of what it saves:

1. **Make the user namespace for id-mapped mounts only when a mount asks for one, and without a sleep.** The spike's node program spawned `unshare --user sleep 60` and slept 100 ms for every user-mapped pod, though no mount here was id-mapped. That one sleep is 101 ms of the 398. Pamir's own code must not carry it over: make the namespace by `clone(CLONE_NEWUSER)` and a pipe, and only for `idmap` mounts.
2. **netshim sets its route and rules without spawning five processes.** In the sandbox it ran `ip route` twice (the `src` form, which gVisor refuses, then the plain one) and three `iptables-legacy` commands. That took 51–64 ms of its 43–66 ms to ready. With the route over netlink in-process (gVisor takes RTM_NEWROUTE) and both NAT rules in one `iptables-legacy-restore`, setup takes 17–22 ms.
3. **Overlap everything that does not need the sandbox.**
   - Pin the namespace while netshim's snapshot is made.
   - Make the callers' snapshots and container objects once netshim's are made (not alongside them: three at once slowed netshim's from 28 to 63 ms).
   - Create each caller's task as soon as netshim's task exists.
   - Start each caller the moment netshim is ready, each on its own, not one after another.
4. **Use one lease the node program keeps**, not one created and deleted per pod (7.6 ms each start).

The readiness signal: a host inotify watch for `ingress.sock` renamed into place saves nothing measurable over the stand-in's 5 ms log poll (397.8 against 397.6 ms). It is the right mechanism, since it needs no poll and reads no log, but it is not where the time is.

Everything spike 26 showed holds for early: the pod's memory limit from netshim's spec (OOM kills the pod), a caller's container killed and started again alone with netshim and tree untouched (its first dial through again), and netshim killed taking the pod.

## Where the time goes today (spike 26's order, 100 starts)

The pod: user-mapped gVisor (20261116.0, grouping on), netshim first, then a workspace (whose first instruction prints the wall clock, then dials out) and a tree, with spike 26's memory and process limits, `/run/pod` and scratch mount, and the same image already unpacked. Medians, ms from the start request (the node program's own clock after connecting to containerd):

| step | at | takes |
|---|---|---|
| state file written | 0.1 | 0.1 |
| namespace pinned (`ip netns add` + `ip link set lo up`, two processes) | 6.8 | 6.7 |
| relay's file written / relay bound `egress.sock` (inotify) | 7.0 / 7.3 | 0.1 / 0.3 |
| image config / unpack check | 9.0 / 10.4 | 1.7 / 1.7 |
| **user namespace for id-mapped mounts (`unshare` + 100 ms sleep), unused** | 112.0 | **101.5** |
| lease created | 120.1 | 7.6 |
| netshim: snapshot + container object | 151.9 | 30.8 |
| netshim: task create (the sandbox's creation) | 204.6 | 52.5 |
| netshim: task start | 249.4 | 44.6 |
| **netshim ready** (`shim: up` in its log, polled every 5 ms) | 301.2 | 49.6 |
| workspace: snapshot + container object / task create / task start | 328.7 / 355.2 / 398.2 | 28.2 / 26.0 / 40.0 |
| tree: the same | 431.0 / 457.6 / 496.9 | 30.3 / 26.1 / 38.3 |

- How the stand-in learns netshim is ready today: it re-reads netshim's log file every 5 ms until it holds `shim: up`. Inside, netshim was ready 52–66 ms after its process started, 51–64 ms of it in setup (five process spawns at about 11 ms each under gVisor).
- With the user-namespace helper left out (it is needed only for id-mapped mounts, and this pod has none), the same order takes 286 ms. That is spike 26's own measurement (305 ms, a pod without a user mapping).

## The variants (100 starts each, interleaved, the order rotated each round)

| layout | what changes | median | p90 | first dial |
|---|---|---|---|---|
| no wait | netshim started, callers right after, no wait | 343.0 | 371.5 | 100/100 * |
| **spike 26's order** (baseline) | netshim, wait (log poll), then each caller in turn | **397.6** | 441.0 | 100/100 |
| 1 prepared ahead | callers' snapshots and container objects while netshim is created and started | 360.8 | 389.9 | 100/100 |
| 2 created ahead | as 1, and callers' tasks created before netshim is ready; only Start held | 362.6 | 398.0 | 100/100 |
| 3 in parallel | as 2, both callers' creates (and starts) at once | 341.7 | 375.0 | 100/100 |
| 4 readiness by inotify | baseline with `ingress.sock` renamed into place, watched from the host | 397.8 | 433.8 | 100/100 |
| 5a no user-namespace helper | baseline without the unneeded 100 ms helper | 286.0 | 334.3 | 100/100 |
| 5b netshim's quick setup | baseline with netlink route + one restore | 356.7 | 398.3 | 100/100 |
| 1–5 together | parallel + inotify + no helper + quick setup | 226.2 | 257.4 | 100/100 |
| **early** | 1–5, plus netns pinned during the snapshot, callers' tasks created as soon as netshim's exists and each started on readiness, a kept lease | **189.4** | **226.9** | **100/100** |

\* Without the wait the first dial still got through every time here, because a caller's snapshot, container object and task create (about 80 ms) outlast netshim's start to ready (about 95 ms). That is a race won by margin, not an order, and early is faster anyway.

- Load: the 1-minute load average ran 1.4–7.6 (median 3.0) over the 100 rounds. The 2 rounds above 6 changed no median by more than 3 ms (the "quiet" columns in run-analysis.txt). One warm-up start after each image rebuild was not counted.
- Time to first instruction is measured from the request (the node program's clock) to the workspace's first instruction printing the wall clock inside gVisor; gVisor's realtime clock is the host's. That runs within a few ms of the workspace's task Start returning (the "task" column in the analysis).
- **Variant 2's "create as soon as runsc allows":** a caller's task create is **refused before netshim's task exists** (`OCI runtime create failed: creating container: cannot load sandbox: open /run/containerd/runsc/ns1/<netshim>_sandbox:<netshim>.state: no such file or directory`). It is **accepted once netshim's task is created, before netshim is started** (the createfirst probe; spike 24 found that only a *start* is refused then). So the earliest point is right after netshim's task create.
- **Variant 3, whether the shared shim serialises creates:** partly. Two caller creates issued at once finished 26–33 ms after issue, against 26 ms each one after the other. The shim takes them concurrently, but they share its work. Starts issued at once finished in about 45–48 ms, against 40 ms for one.
- Early's critical path (medians, ms): netshim prepared 35.6 → task created 86.1 → started 133.8 → ready 145.5 → workspace started 193.6. What is left is the sandbox's own creation (about 50 ms), netshim's start (about 48 ms, contended by the callers' creates running alongside), its setup (about 12 ms), and the workspace's own start (about 48 ms). Each needs the step before it.

## Under runc (60 starts each, interleaved; 17a's setup)

| layout | median | p90 | first dial |
|---|---|---|---|
| no wait | 191.4 | 210.7 | 60/60 |
| netshim waited for, then each caller (baseline) | 195.8 | 213.9 | 60/60 |
| early | 144.4 | 169.2 | 60/60 |

The load was higher during this run (median 5.95); the 30 quiet rounds give the same medians within 2–10 ms. The host-side network setup (address, route, nft rules) ran before each start's clock, about 35 ms as spawned `ip` and `nft` processes, which pamird would do over netlink. netshim under runc is ready within a few ms of its start (no setup of its own), so the wait costs about 5 ms. Early's gain there is the overlap.

## Checks on early (gVisor)

- Memory: the sandbox's processes are in netshim's cgroup (memory.max 256 MB). The tree container allocating past it: the pod OOM-killed (OOM events, every task exited, sentry gone).
- The workspace killed and started again alone (fresh layer, same sandbox): netshim and tree untouched (their PID 1 start times unchanged), and its first dial got through again (2 of 2).
- netshim killed: every container stopped, the sentry exited.

## Not run

- pamird itself. The steps here are the spike node program's, over containerd's API on one connection, and it connects per run: connecting is outside the clock.
- A user namespace made without the sleep (clone and pipe). The win is measured as leaving the helper out, which is right for this pod, which has no id-mapped mount.
- netshim setting its NAT rules in-process (`IPT_SO_SET_REPLACE`). It still spawns one `iptables-legacy-restore` (about 11 ms of its 17–22).
- Checkpoint and restore, and a pod with more than two caller containers.

Scripts: /home/ben/pamir-spikes/r28/ (lib.sh: one timed start; run.sh: the gVisor rounds; runc.sh; checks.sh; analyze.py; steps.py). Results: run.txt, runc.txt, checks.txt, checks-mem.txt, and per-start step files in out/. The node program's modes are `run_fast` and `run_early` in /home/ben/pamir-spikes/node-rs/src/main.rs (`START=noorder|seq|prep|create|par|createfirst|subfirst|early`, `READY=log|inotify`, `USERNS_ALWAYS=1`). netshim's `--fast-setup` and the `ingress.sock` rename are in net-rs/src/bin/shim.rs.
