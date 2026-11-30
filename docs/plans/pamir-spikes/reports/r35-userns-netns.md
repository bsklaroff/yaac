Spike 35 results: a user-mapped runc pod's /sys and its authority over its own network

**Design A works under runc through containerd.** The stand-in clones a user namespace with a network namespace inside it and pins both. runc 1.5.2, through containerd 2.4.1's shim, joins both by path, provided the spec repeats the same mappings. The pod then mounts its own sysfs (its own devices, none of the host's), its own cgroup namespace and cgroup2, and /proc as usual. The id-mapped image snapshots work unchanged. Pamir sets the netns up from outside as before; netshim runs with no capability; first dials got through 100 of 100. **Start time is unchanged:** in spike 28's fastest order (early, inotify), 149.6 ms median pinned, against 150.8 mapped in Pamir's own netns and 140.4 unmapped, interleaved 15 each (spike 28 had 144.4). Making and pinning the pair costs 1.3–1.6 ms in process, less than `ip netns add`.

**What argues for B, none of it decisive in my view:**
1. **Under A, a capability the pod is granted is real over its own netns, so nothing Pamir puts inside that netns can be policy.** With `CAP_NET_ADMIN` alone, the pod's root flushes Pamir's nftables rules (nft over netlink needs nothing more; iptables-legacy also needs `CAP_NET_RAW`) and changes its routes and addresses. The floor outside held in every case (spoofed source, non-public destinations, the host's addresses, another pod). In a `none` pod that buys only broken dials. Under B the pod's root can do nothing to its netns even holding every capability: the flush gets `EPERM`.
2. **Under A, containerd's default capability set gives the pod's root a raw socket, a packet socket and port 80** (`CAP_NET_RAW` and `CAP_NET_BIND_SERVICE` are in it). Under B a raw socket is impossible, and a low port is had by setting the netns's own `ip_unprivileged_port_start` from outside. So under A, Pamir's default set should leave `CAP_NET_RAW` out unless a pod asks for it.
3. **runsc cannot take the pair**, so a mapped pod's namespaces are made two ways (item 7).

Nothing broke under A that works under B. One thing pamird must do: its clone child needs a parent-death signal, or a pamird killed mid-way leaves the pair alive in an orphan (item 5).

## Design A

**1. Joining a pinned user namespace by path.**
- With the **same mappings in the spec**, runc 1.5.2 joins both pins: the container's user and net namespace inodes are the pins', and its uid_map is `0 200000 65536`.
- With **no mappings in the spec**, runc refuses: `error preparing rootfs: remount-propagation dst=…/rootfs, flags=MS_PRIVATE: permission denied`.
- **The id-mapped image snapshots** (the snapshotter's `uidmapping`/`gidmapping` labels) work as before: root in the pod writes its image, and the files show as `0 0` inside.

**2. Its own sysfs.**
- runc mounts `sysfs` at /sys (ro). `/sys/class/net` shows `lo tunl0`, against the host's `eth0 lo tunl0`. tunl0 is the ipip module's fallback device, present in every new netns, not the host's.
- With a cgroup namespace in the spec, cgroup2 is mounted ro at /sys/fs/cgroup, `0::/`, with its own controllers.
- /proc is as usual.

**3. Set up from outside.**
- As host root, the stand-in adds 240.0.0.0 on lo, the default route with that source, and the NAT rule inside the pinned netns, through `nsenter --net=<pin>`.
- netshim runs as pod uid 54411 (host 254411), CapEff 0.
- A workload dialling in its first instruction got through 100 of 100.
- Medians: the pair plus that setup took 21 ms as spawned processes; the pod's start after it took 334 ms in the default order.
- For item 4's `egress` pods, the stand-in also made the veth, address and route from outside, into the pinned netns.

**4. What the pod can do to its own network.** Two `egress` pods (a, b), each behind a floor netns whose nft rules allow only the pod's own source to public addresses:

| caps in the spec | route / address | netfilter | port 80 | raw socket | public dst | non-public, host's, pod b | spoofed source |
|---|---|---|---|---|---|---|---|
| none | `EPERM` | iptables refused; nft list empty, flush `EPERM`\* | `EACCES` | refused | reached | dropped | can't add the address |
| containerd's default set | `EPERM` | refused | **allowed** | **allowed** (ping reached the public address) | reached | dropped | can't add the address |
| `CAP_NET_ADMIN` | **changed / added** | **nft list and flush allowed**\*; iptables-legacy refused (wants a raw socket too) | `EACCES` | refused | reached | dropped | **dropped by the floor** |
| `CAP_NET_ADMIN` + `CAP_NET_RAW` | changed | iptables too | `EACCES` | allowed | reached | dropped | dropped |
| `CAP_NET_BIND_SERVICE` | `EPERM` | refused | allowed | refused | reached | dropped | — |
| `CAP_NET_RAW` | `EPERM` | refused | `EACCES` | allowed | reached | dropped | — |

\* The nft cells come from `nsenter` into the pair with `setpriv` keeping only that capability set (the busybox image has no nft). Every other cell is from a pod with those caps in its spec.

- **Two layers drop the spoofed packet:** the floor's reverse-path filter, `rp_filter=2`, which a new netns inherits, drops it first. With rp_filter forced to 0, the floor's `ip saddr != <pod>` rule dropped it (its counter went to 2). So the floor's own source rule holds without relying on rp_filter.
- A raw socket reaches only what the floor lets through, since the floor filters on addresses whatever the socket type.

**5. Two containers, a restart, removal, a killed stand-in.**
- A second container joins both pins: same inodes as the first and as the pins.
- The first container restarted alone (`restart ns1 l35 one`) came back in the same two namespaces; the second was untouched.
- Removing the pod leaves the two pin mounts. The stand-in's `--remove` unmounts both and removes the directory, leaving nothing.
- **The stand-in (nspair's parent) killed part way, as I first wrote it:** the cloned child is **left alive as an orphan** (ppid 1, asleep), holding the pair's namespaces. That happens whether the kill comes after the clone (nothing pinned) or after pinning (both pins mounted too). The child never sees end of file, because it holds its own copy of the pipe's write end.
- **With the fix:** the child sets `PR_SET_PDEATHSIG` to `SIGKILL`, closes the parent's pipe ends, and checks its parent is still there. Now it dies with the parent, its namespaces gone, in both cases.
- So what a killed pamird leaves is only the pins (after pinning) or nothing (before). pamird's clone child needs that death signal, and pamird should sweep its pin directory at start, unmounting pins for pods it doesn't know.

**6. Start time.**

| layout (runc, early/inotify, 15 each, interleaved, load ~5) | first instruction, median | p90 | setup before the clock | first dial |
|---|---|---|---|---|
| unmapped (spike 28's) | 140.4 ms | 173.3 | 34 ms | 15/15 |
| user-mapped, Pamir's host-owned netns, host /sys bound | 150.8 | 159.7 | 34 | 15/15 |
| user-mapped, the pinned pair (design A) | 149.6 | 164.8 | 24 | 15/15 |

- The pinned pod is no slower than the mapped one. The mapping itself costs about 10 ms either way (id-mapped mounts, the user namespace).
- The pair: 1.25–1.64 ms inside nspair (clone, maps, lo up, two bind mounts). As a spawned process: median 10.7 ms, against 14.0 ms for `ip netns add` plus `ip link set lo up` (20 each).
- "Setup before the clock" includes spawned `nsenter`/`ip`/`nft` that pamird would do over netlink.
- The node spike's early path still made its own unused netns during the pinned starts (in parallel with the snapshot); pamird would skip that.
- The pinned variant also had its own cgroup namespace and cgroup2 mount (`cgroupMount`); the mapped one didn't, so its /sys is the host's bound.

**7. runsc: no.**
- Given the pair by path, runsc 20261116.0 refuses: `cannot create gofer process: gofer: error setting namespace of type user and path "/run/pamir/ns/g35/user": invalid argument`. That holds with Pamir's `network = "none"` and with `network = "sandbox"`. The likely cause, not checked in runsc's source: the gofer is a Go program, and the kernel refuses `setns` into a user namespace from a multithreaded process (`EINVAL`). runc does it in C before the Go runtime starts.
- The **netns alone** by path, with runsc making its own user namespace:
  - under `network = "sandbox"`, it is accepted: the sentry's netns is the pin's, and inside, the mapped pod saw the pin's `pod0` address;
  - under Pamir's `network = "none"`, runsc ignores the path and makes its own empty netns. Pamir's gVisor pods reach the network only through netshim's sockets, so it doesn't matter.
- So gVisor stays as it is.
- One oddity I didn't chase: unmapped under `network = "sandbox"`, the sentry was in the pin's netns but showed only `lo`, not `pod0`.

## Design B

**1. Its own devices, and the cgroup mount over it.**
- The stand-in made a host-owned netns with a dummy `pod0`, and mounted sysfs from inside it at `/run/pamir/sys/b35` (`nsenter --net=… mount -t sysfs`). The spec binds that read-only at /sys.
- The pod sees `lo pod0 tunl0` and none of the host's devices.
- runc's cgroup namespace and cgroup2 mount over the bind work: its own controllers, 3 processes in its cgroup.procs.
- Submounts are the same as A's: /sys (ro), /sys/fs/cgroup (ro), /sys/firmware masked.

**2. What stays impossible for its root.**
- Raw socket `EPERM`, packet socket `EPERM`, bind :80 `EACCES`, for root and uid 1000 alike, with containerd's default set.
- With `net.ipv4.ip_unprivileged_port_start=0` set from outside in that netns only (the host's stays 1024), root binds 80 and uid 1000 binds 443. So the sysctl is enough for the low port.
- A raw socket stays impossible; there is no per-namespace switch for it.
- nft flush from a caller holding every capability in its own user namespace: `EPERM`.
- B's own cost: one more mount per pod, which pamird must unmount and sweep like the pins.

## The /sys diff (spike 29's workaround against an unmapped container's own)

**Corrected: not only the network devices.** The host's whole cgroup tree comes too, read-write:

| | user-mapped, host /sys bound ro (spike 29) | the same plus its own cgroupns and cgroup2 | unmapped runc, its own sysfs |
|---|---|---|---|
| /sys/class/net | **the host's: `eth0 lo tunl0`** | the host's | its own: `lo tunl0` |
| /sys/fs/cgroup | **the host's cgroup2, mounted rw**: every pod's cgroup readable (1,345 directories under pamir/ns1 here, most left empty by earlier spike pods: the node spike doesn't remove them); another live pod's `memory.current` read | its own cgroup2 mounted over it; the host's still underneath | none (this spec asked for no cgroup mount) |
| writes to the host's cgroup tree | refused (`EACCES`: moving into another pod's cgroup, setting its `memory.max`, mkdir); files are owned by unmapped host root | — | — |
| /sys/block | the node's block devices (loop0…) | same | same: sysfs doesn't namespace them |
| /sys/firmware | masked by runc's tmpfs | same | same |
| DMI `product_uuid`, `product_serial` (0400 root) | `EACCES` | `EACCES` | **read** (unmapped root is host root) |

- The rbind's `ro` applies only to the top mount; runc doesn't make submounts read-only recursively. So the cgroup2 submount stays rw, and only file ownership stops writes.
- The spike node is a privileged container whose /sys has only cgroup2 beneath it. A **real host's** /sys also carries these, and the rbind would bring each:

| submount | mode | to the mapped root |
|---|---|---|
| debugfs, tracefs, bpf | 0700 root | unreadable |
| pstore | 0750 | unreadable |
| securityfs | 0755, files 0444 | readable: the LSM list, and AppArmor's `profiles`, the loaded profiles by name |
| configfs | 0755 | listable |
| fusectl | — | carried along |

  (From the host's `findmnt -R /sys` and modes; not seen from a pod.)
- Under A or B the pod has its own sysfs and none of this.

## yaac's own case

**It works as you expected**, run two ways with the same mapping, `0:200000:1000, 1000:1000:1, 1001:201001:64535`, in design A's pinned pair. The workload runs as uid 1000, which is host uid 1000, and gets host-path `/srv/y35/work` (owned 1000) at /work.

- **As an `egress` pod** (y2.sh): item 4's floor rig, with the veth, address and route made from outside into the pinned netns. The workload (host uid 1000) reached the public address (`floor-198.51.100.10`); its dial to non-public 10.99.9.9 got no answer. Its files are host 1000's, and root's are host 200000's.
- **As a `none` pod with netshim** (y.sh): netshim uid 54411 (host 254411). The table below is from this run.

| | inside (`ls -ln`) | on the host |
|---|---|---|
| file and dir written by the workload (uid 1000) | 1000 | **1000** |
| file and dir written by the pod's root | 0 | **200000** |
| a file already there, owned 1000 | 1000, appended to fine | 1000 |
| a file owned by an unmapped host uid (5000) | 65534; the workload can't write it, and root can't chown it (`EPERM`) | 5000 |

- In the `none` run, the workload's first dial went through netshim to the broker (`pod=y35`).
- The pod's root can chown its own files to 1000, so it can leave files owned by the host user in any directory it can write. That follows from the mapping.

## Versions

- runc 1.5.2
- containerd v2.4.1
- runsc release-20261116.0 (`grouping = true`; Pamir's config `network = "none"`, a copy with `network = "sandbox"` for item 7)
- kernel 7.0.0-34-generic
- The spike node is a privileged podman container on the host.

## Not run

- A `none` pod granted `CAP_NET_ADMIN`, as a pod. The flush of Pamir's rules was shown with `nsenter` into the pair and `setpriv` keeping only `net_admin`; what it buys a `none` pod (no route out) is inferred.
- A raw socket's spoofed source (`IP_HDRINCL`). The floor's source rule is address-based, so I expect the same drop.
- Design B with an `egress` pod's veth.
- The /sys diff from a pod on a real host: the extra submounts are read from the host itself (above).
- runsc in design B.

## Scripts

All under /home/ben/pamir-spikes/r35/:
- nspair.c: the pair, `--remove`, and `NSPAIR_HANG=clone|pinned` for the kill test. Its child now dies with its parent.
- a12.sh: items 1–2.
- a3.sh: item 3, 100 first dials.
- a4.sh: item 4 (`CAPS=…`, `RPF=0`), with floorlisten.py.
- a567.sh: items 5–7. a7b.sh, a7c.sh, a7d.sh: runsc with the netns alone.
- a6.sh: the timing.
- b.sh: design B, A for comparison, the /sys diff.
- y.sh: yaac's case as a `none` pod with netshim, and the host cgroup write check. y2.sh: as an `egress` pod.
- a5k.sh: the parent alone killed, before and after nspair's fix (`NSPAIR_NOFIX=1` for the original).
- rawcheck.c (in bin/, with the probe sys.sh).

Outputs: a12.txt, a12b.txt, a3.txt, a4.txt, a4-spoof.txt, a4-nft.txt, a567.txt, a5k.txt, a6.txt, a7b.txt, a7c.txt, a7d.txt, b.txt, y.txt, y2.txt.

The node spike's additions:
- pod `"pin"` and `"cgroupMount"`;
- `PIN_USER=none` (the netns by path only);
- pod `"sysBind"` (design B).
