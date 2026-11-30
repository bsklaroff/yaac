Spike results for request 17 (netshim as a gVisor pod's first container) and 17a (the first dial under runc)

**Point 1 passes: host sockets stay netshim's alone.** With netshim as the sandbox's root container carrying `dev.gvisor.flag.host-uds` (`open` or `all`) and the handler granting none, the workspace and tree containers can neither connect to a host socket in their own host directories nor create one there. The root container's flag does not become the sandbox's.

Everything else holds too:
- the sandbox's settings on netshim's spec apply to the pod;
- the first dial got through 100 of 100;
- the caller's containers restart alone;
- killing netshim stops the pod.

Two things change with netshim as root, and the plan should say them:
1. **The root container's `/proc` shows every process in the sandbox**, so netshim sees, and as the same mapped root could signal, the workspace's and tree's processes. The caller's first container no longer sees its siblings' processes.
2. **When netshim dies, the callers' exit events arrive before netshim's own** (8 ms earlier here), all with status 137. Pamir has to wait for netshim's event, or check netshim's task, before calling a caller's exit "the workload exited".

Separately, and not caused by netshim's position: **a host process limit on a gVisor pod crashes the whole sandbox** when the workload passes it. It doesn't refuse the fork.

17a: under runc, set up as pamir.md describes (route, source address and redirect made from the host; netshim as the pod's user with no capabilities), the first dial got through 100 of 100 by address and 100 of 100 by name. Details below.

Setup for 17: gVisor 20261116.0, `grouping = true`. A pod of netshim (first, `container-type` sandbox), workspace and tree, user-mapped (container 0 → host 200000, 65,536 ids, `idmapImage`), with the pod directory owned by 200000 plus the relay's ACL as in spike 12. Scripts: /home/ben/pamir-spikes/r17/ (hostuds.sh, pod.sh, timing.sh, runc.sh, failmode.sh); outputs in hostuds.txt, settings.txt, lifecycle.txt, timing.txt, runc.txt there.

## 1. Host sockets with netshim as the root container

The handler config grants no `host-uds`. netshim is the root and carries `dev.gvisor.flag.host-uds=$NET`. Workspace and tree each mount a host directory holding a socket a host process serves, and try to connect to it and to bind a socket there (does a socket file appear on the host?):

| netshim's flag | netshim → host socket / bind | workspace → host socket / bind | tree → host socket / bind |
|---|---|---|---|
| none | refused / sandbox-internal only | refused / sandbox-internal only | refused / sandbox-internal only |
| `open` | **connected** / sandbox-internal only | refused / sandbox-internal only | refused / sandbox-internal only |
| `all` | **connected** / **real host socket** | refused / sandbox-internal only | refused / sandbox-internal only |

The flag stays per container even on the root: each container has its own gofer, which enforces it. Nothing has to lower it on the others. The rule from spike 6 still applies: a container's own annotation can raise it, so Pamir must never pass `dev.gvisor.flag.*` from a caller's spec. (This check ran through `ctr` with a pod built the same way, without the user mapping. The flag is decided at the gofer, before the mapping matters.)

## 2. The sandbox's settings on netshim's spec

Memory 256 MB with no swap, a process limit of 128, `/run/pod` as the pod-wide sentry tmpfs capped at 16 MiB (mount hints on every container's spec, so the root's), and a disk-backed scratch mount on the workspace (`type=tmpfs, share=container`, 64 MiB). Each was checked with netshim as root and, for comparison, with the workspace as root:

| | netshim root | workspace root |
|---|---|---|
| the sandbox's processes are in | netshim's cgroup (13 processes there, none in the others') | the workspace's cgroup |
| limits on that cgroup | memory.max 256 MB, swap.max 0, pids.max 128 | the same |
| workspace sees `/run/pod` | 16384k tmpfs, holding netshim's ready file | the same |
| workspace sees `/scratch` | 65536k | the same |
| 32 MB into `/run/pod` | `No space left on device` at 16 MB | the same |
| 100 MB into `/scratch` | `No space left on device` at 64 MB | the same |
| workspace allocates past 256 MB | **whole pod OOM-killed**: `/tasks/oom` for all three, then all exit 137 | the same |
| workspace starts 200 processes under the limit of 128 | **whole sandbox dies**: exec gets `urpc … EOF`, all three exit **128**, no OOM event | the same |

So everything a caller's first container carried, netshim's spec carries alike. The last row is a separate finding, and its cause is my reading. The sandbox's host cgroup counts the sentry's own host threads and stub processes (45–51 when idle). When the workload makes processes, the sentry needs more host threads, the cgroup refuses them, and the sentry dies instead of failing the workload's `fork`. A small host `pids.max` is therefore no per-pod process limit under gVisor. It needs to sit well above what the sentry uses, with the workload's own limit enforced inside the sandbox. That holds whichever container is root.

## 3. Order and the first dial

netshim started, its `shim: up` waited for, then the workload, whose first instruction dials out: **100 of 100 got through.**

Time from the pod's start to the workload running, five pods per layout, back to back (single machine, other work on the host):

| layout | workload running at (median of 5) | range |
|---|---|---|
| **netshim as root** (this request) | **305 ms** (after netshim ready at ~200 ms) | 245–318 ms |
| pause container (spike 24's B) | 360 ms | 340–418 ms |
| gate (spike 24's A′): the program runs once netshim is up, ~50 ms after netshim starts at 277 ms | about 320 ms | |
| no ordering (the dial fails) | 165 ms | 131–186 ms |

netshim as root is about as fast as the gate and about 55 ms faster than a pause container: one container fewer to start, with nothing waiting inside the workload.

## 4. The caller's containers alone

- Workspace killed, deleted and started again on a fresh layer: netshim and tree untouched (their PID 1 start times unchanged); its first dial got through again.
- Tree the same: netshim and workspace untouched.
- Both caller containers killed: netshim still running, the sandbox still there (exec into netshim works). A workspace started into it again, and its first dial got through.
- One shim and one sentry throughout.

## 5. netshim's exit

netshim killed (SIGKILL): every container stopped and the sentry exited. Exit events, with containerd's timestamps:

```
exit workspace status 137 at 1795989870.960   <- the workspace killed alone, 1.7 s earlier
exit tree      status 137 at 1795989872.704   <- netshim killed: tree first,
exit net       status 137 at 1795989872.712   <- then netshim, 8 ms later
```

In the run without the separate workspace kill, the order was workspace, tree, netshim, all 137. So a pod's end arrives as its callers' exits first and netshim's last, a few milliseconds apart.

How Pamir tells the two apart: **netshim's (the root's) exit event means the pod died. A caller's exit means the workload exited only if netshim's task is still running once its own event has had time to arrive.** Waiting about 100 ms after a caller's exit, or asking containerd for netshim's task state then, settles it. An OOM gives `/tasks/oom` for every container first, which also marks it as the pod's death. A workload's own exit produced only its own event, with netshim and tree still running.

## 6. What else the root container is special for

- **`/proc` and PIDs: changes.** Each container has its own PID namespace (PID 1 is its own program). The root's namespace is the sandbox's top one, so **netshim's `/proc` lists the workspace's and tree's processes too** (`1:pamir-shim; 7:sleep; 10:sleep …`), while the workspace's lists only its own. With the workspace as root, the workspace saw everything instead. netshim runs as the same mapped root as the caller's containers, so it could signal them. It already carries every connection, so this adds little to what a compromised netshim could do, but the caller's first container loses sight of its siblings' processes.
- **Hostname: no change.** All three report the pod's hostname (`p17`) either way.
- **User mapping:** inside, every container sees an identity map (`0 0 4294967295`); the mapping is applied at the host. No change.
- **`runsc` state directory: works, names netshim as the sandbox.** `runsc --root /run/containerd/runsc/ns1 list` shows all three running, and `runsc exec <workspace's id> hostname` works. The state files are named `<container id>_sandbox:<root's id>.state`, so every container's file now carries netshim's id as the sandbox id. Looking a container up by its own id, or by its annotations as mountd does (`io.kubernetes.cri.container-name: workspace` is in `runsc state`), works unchanged. Anything that took "the sandbox's id" to mean the workspace's would now get netshim's.
- **Checkpoint and restore:** not run.

## 17a. The first dial under runc, set up as pamir.md describes

What the spike had to change, which is what Pamir would do:

1. **The node program makes the pod's network in the pod's namespace before any container starts** (here this script as root on the host, in the namespace pamir-node then uses):
   - `ip addr add 240.0.0.0/32 dev lo`;
   - `ip route replace default dev lo src 240.0.0.0`;
   - an nft table: `type nat hook output priority dstnat; ip daddr != 127.0.0.0/8 meta l4proto tcp redirect to :10301; ip daddr != 127.0.0.0/8 udp dport 53 redirect to :10302`.

   The spike node has no iptables at all, and nft from the host does it. 240.0.0.0 is outside the names netshim hands out (from 240.0.0.1, request 13).
2. **netshim runs as the pod's user (54411) with no capabilities and `--no-setup`**: its process shows `Uid 54411`, `CapPrm 0`, `CapEff 0`. It binds 127.0.0.1:10301 and :10302 (unprivileged ports).
3. **netshim reaches the relay as the pod directory's owner**: the directory is 54411:54411 0770 with the relay's ACL, as spike 12 settled. No permission override; the relay's `egress.sock` and `control.sock` are 0666 in it.
4. **The workload's resolv.conf** names an address the redirect catches. The spike's workload wrote it as root in its first instruction; Pamir would supply the file.

Results (runc, the spike shim image, an echo broker):

| | first dial through |
|---|---|
| netshim started and waited for, workload dials an address first thing | **100 of 100** |
| the same, workload looks a name up first (`nc svc-N.example.com`) | **100 of 100** |
| control: netshim started first, the workload right after **without** the wait | 100 of 100 (by address), 50 of 50 (by name) |
| control: the caller's container started **before** netshim | **0 of 50** |

- Without the wait it still worked every time: the node program starts containers one after another, and netshim was listening before the next container's start (about 85 ms) was done. The wait costs about 6 ms here and removes the race, so it is worth keeping.
- **How a dial fails when netshim isn't listening: refused at once, no hang.** With the redirect in place and nothing on 127.0.0.1:10301 or :10302, `nc` fails in 0.00 s (TCP reset) and `nslookup` gets `write to '192.0.2.53': Connection refused` in 0.00 s (ICMP port unreachable on its connected UDP socket). A workload retrying gets through as soon as netshim is up.
- **netshim killed and started again alone while the workload dials every ~100 ms:** 23–27 dials before, all through; 3 failed during the restart, each refused at once, over about 0.3 s; 26–29 after, all through. Twice the same.
- **Time from the pod's start to the workload running, with the wait:** netshim started at about 100 ms, ready about 6 ms later, the workload started at 180–190 ms, the pod up in 185–197 ms. The first pod after an image import took about 0.5 s.

So under runc the order is the plan's: the route, its source and the redirect are Pamir's from the host, netshim needs nothing but the pod's own uid, and waiting for netshim before the caller's containers costs a few milliseconds.

Spike node program additions for these: a pod's `pids` limit, and (from 16) `WAIT_READY`. The spike netshim takes `--no-setup` under runc and writes a ready file under gVisor.
