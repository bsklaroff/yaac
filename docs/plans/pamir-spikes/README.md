# Pamir's spikes

What is worth keeping of the spikes that docs/plans/pamir.md and
docs/plans/pamir-multi-node.md record: each spike's report, the code
the spikes shared, and a few of their files that the plan describes and
does not hold. It is for whoever builds Pamir, to read and to test
against. It is evidence and not a start on the code: the spikes take
shortcuts the plan replaces, such as running `ip`, and `nft` for a pod's
own rule, where pamird is to speak netlink.

Everything ran on one machine (x86-64, Linux 7.0), most of it in a
privileged container with a containerd of its own. The scripts name
`/home/ben/pamir-spikes`, where they ran, and call others that are not
kept, so they are to be read and not run as they are.

## Reports

`RESULTS.md` covers the plan's spikes 1 to 9. Spike 10, a user's
allowance of pipes, has no report of its own, and
`reports/r2-relay-user.md` repeats its checks. Each later spike has a
report in `reports/`, named for the order it was asked for, which is not
the plan's numbering:

| Plan's spike | Report |
|---|---|
| 11 to 15 | `r1`, `r2`, `r3`, `r4`, `r5` |
| 16, 17, 18 | `r7`, `r8`, `r6` |
| 19 to 22 | `r9`, `r10`, `r11`, `r12` |
| 23, 24, 25, 26 | `r14`, `r16`, `r13`, `r17` |
| 27 to 38 | the report of the same number; 31 also has `r31b` and `r31c`, and 32 and 33 share theirs, with `r33c` and `r33d` for 33's later checks |
| 39, 40, 41 | `r40`, `r41`, `r39` |
| 42 | `r42` |
| 43 | `r43` |
| 44 | `r44` |
| 45 | `r45` |
| Several machines, spike 1 | `r15` |

## Code

| Folder | Holds |
|---|---|
| `net-rs` | the spike's relay, netshim and a broker: the wire format between them, how a connection is copied and ended, pooled pipes, and the copying of container output |
| `node-rs` | the stand-in for pamird's worker half: containerd through its gRPC API from Rust, with leases, id-mapped snapshots, unpacking and the start order |
| `nft-rs` | the followers of nftables' events and of the host's addresses |
| `r27/units` | the systemd units of spike 27: the floor's early unit, the relay's socket unit and the relay's |
| `r31` | the draft `.proto`, the stand-in that reads a stamp ahead of gRPC, and a Connect client and fake in TypeScript |
| `r34/regindex` | the registry's index of what each repository holds |
| `r41` | the floor's and the host's nftables files as spike 40 ran them, and the follower of the host's routes |
| `r29/pquota.c`, `r35/nspair.c` | a project quota on a directory, and a user namespace made with its network namespace and pinned |

## Scripts that show a failure

| Script | Shows |
|---|---|
| `r31b/stress.sh` | a call left open with nothing behind it, when pamird restarts under a caller |
| `r39/reply.sh`, `r39/order.py` | a reply in flight lost by closing a connection on any error |
| `r32/full.sh` | a container that hangs when its output cannot be written |
| `r38/many.sh` | a running container stopped by another's many-layered image, on an older gVisor |
| `r40/run.sh`, `r40/inside.sh` | an old systemd binding the relay's sockets in the host's namespace |
| `r42/ipv6.sh` | IPv6 crossing the floor's table once forwarding for it is on |
| `r43/run.sh` with `parts345.sh` | a gVisor pod's whole sandbox killed when it crosses a host process limit, and `fork` refused inside by `RLIMIT_NPROC` |
| `r45/race.sh` with an `ORDER=` knob | a control connection missed when either end dials or looks before it is in place |
| `r45/flood2.sh` | a pod saturating the relay by connecting to its `control.sock` in a loop |
| `r33/send3.py` with `envoy.yaml`, `haproxy.cfg` | what a stock proxy reads of a stamp |
| `r33/send4.py` with `echo.py`, `envoy.yaml`, `haproxy-found.cfg` | a stock proxy taking a stamp's field that has no value, and telling it from none |
| `r36/mon.py`, `r37/follow.py` | nftables' events as they arrive, and a log followed across its files |

## Surveys

`survey/pamir-alternatives.md` asks whether anything maintained already
does what Pamir does, and `survey/floor-blocklist.md` whether the
floor's list of non-public addresses is enough.
