Spike results for request 2 — the relay under a user of its own

What ran: in the spike container (Linux 7.0, runsc 20261005), a user `pamir-relay` (uid/gid 54410, unused on the host). Each operation the relay performs was run in a fresh process as pamir-relay under one capability set at a time (setpriv with matching inheritable, ambient and bounding sets; /home/ben/pamir-spikes/r2/ops.py and captable.sh). Then the spike relay itself ran as pamir-relay against a real user-mapped gVisor pod (map 0->200000, 1000->1000, 1001->201001) whose netshim runs as the pod's mapped root (realpod.sh, acl.sh), and held 3,000 idle connections (pipes.sh). Nothing that splices ran as root; clients and the hold broker ran as uid 54411.

**Capability × operation** (layout as the plan writes it: socket root `root:pamir-relay 0750`, pod dir `200000:pamir-relay 2770`, api.sock `root:pamir-relay 0660`):

| operation | none | NET_BIND_SERVICE | SYS_ADMIN | SYS_ADMIN + NET_BIND_SERVICE | SYS_RESOURCE | DAC_OVERRIDE |
|---|---|---|---|---|---|---|
| bind directly in the socket root (0750) | EACCES | EACCES | EACCES | EACCES | EACCES | ok |
| bind in a pod dir (group pamir-relay, 0770/2770) | ok | ok | ok | ok | ok | ok |
| connect to a netshim socket 0660, group pamir-relay | ok | ok | ok | ok | ok | ok |
| connect to a netshim socket 0600 | EACCES | EACCES | EACCES | EACCES | EACCES | ok |
| connect to api.sock root:pamir-relay 0660 | ok | ok | ok | ok | ok | ok |
| join the floor's netns (setns) | EPERM | EPERM | ok | ok | EPERM | EPERM |
| join the floor + bind udp 10.250.0.1:53 | EPERM | EPERM | EACCES | ok | EPERM | EPERM |
| hold 1,100 pipes, the last full size | 8 KiB | 8 KiB | ok | ok | ok | 8 KiB |

**Smallest set: CAP_SYS_ADMIN (setns into the floor; it also exempts the relay from the pipe allowance) + CAP_NET_BIND_SERVICE (port 53).** The second can go if the node program sets `net.ipv4.ip_unprivileged_port_start=53` (or lower) inside the floor's netns, which is the floor's own sysctl. CAP_SYS_RESOURCE is not needed once SYS_ADMIN is held. The relay binds nothing directly in the socket root in this design (its sockets are in pod directories; api.sock and registry.sock are the node program's), so the 0750 socket root needs nothing beyond the group's traversal; binding there would need DAC_OVERRIDE.

**Real pod, relay as pamir-relay with SYS_ADMIN + NET_BIND_SERVICE ambient:** the relay bound egress.sock and control.sock in the pod dir (made 0666, owner pamir-relay; the 0770 directory is the guard); netshim, as the mapped root, connected to both; an egress connection was delivered to a broker socket that is `root:pamir-relay 0660`, stamped `pod=urelay-1 ns=ns1 dst=1.2.3.4:443`; the relay joined the floor's netns and served the resolver on 10.250.0.1:53.

**The plan's pod directory does not work under gVisor with a user mapping, and needs a change.** "A pod's directory there is owned by the pod's mapped root … and has the relay's group and mode 0770":
- netshim (mapped root, owner of the directory) gets **EPERM creating any regular file or directory there** whenever the directory's group is one not mapped into the pod's user namespace: the relay's group (with or without setgid, 0770 or 0777), or any other unmapped gid. With the pod's own group (200000) or another mapped gid (200005) it can. So netshim cannot write its `names` file, and name lookups get no answer (seen: nslookup returned no address, no names file).
- A socket netshim binds there (through host-uds) lands on the host as `200000:200000`: the setgid directory's group is not inherited through gVisor's gofer (it is when the same uid binds it outside gVisor: `200000:54410`). So at 0660 the relay's user is refused (EACCES).
- **What works, with no capability override:** the pod's own group on the directory (`200000:200000 0770`) plus a POSIX ACL granting the relay: `setfacl -m u:pamir-relay:rwx -m d:u:pamir-relay:rw- <dir>`. Then netshim creates files (its names file was written and lookups answered), a socket netshim binds at 0660 inherits `user:pamir-relay:rw-` from the default ACL and the relay's user connects to it, and the relay's user binds in the directory. Suggested wording: the pod's directory is owned by the pod's mapped root and its group, mode 0770, with an access ACL and a default ACL granting `pamir-relay`, so the relay reaches the directory and what netshim makes in it without overriding permissions.

**Pipes, relay as pamir-relay (SYS_ADMIN + NET_BIND_SERVICE), 3,000 idle connections through it** (unpooled spike relay, two pipes each; client and hold broker uid 54411 holding sockets only):
- relay: 6,000 pipes, 18,012 descriptors, RSS 9.5 MB (920 kB idle after the connections closed); **no pipe it was given was below 64 KiB**.
- while it held them, **uid 0 with every capability dropped got a 64 KiB pipe and grew it to 1 MiB**.
- a process of pamir-relay itself without capabilities got 8 KiB pipes and could not grow them (EPERM): the allowance used up is the relay's user's alone, as intended.
- control: the same with the relay holding only NET_BIND_SERVICE (no SYS_ADMIN): the relay itself started being given pipes smaller than 64 KiB, root was still unaffected. So the exemption the relay needs comes from SYS_ADMIN (or SYS_RESOURCE), and the separate user is what keeps root's allowance whole.
- (Defaults on this host: pipe-user-pages-soft 16,384, hard 0.)

Not run: the relay under systemd (setpriv with ambient capabilities and prlimit stands in for the unit's AmbientCapabilities= and LimitNOFILE=); a pod without a user mapping (its directory is root's there; the ACL form works the same); published ports.
