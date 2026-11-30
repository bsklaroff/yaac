Spike 36 results: root sizes in a pod of several containers, and nftables events

**Part 1: the root size is per container under both runtimes.**
- **gVisor:** `dev.gvisor.flag.overlay2=root:self,size=N` is read from **each container's own spec**, not only the sandbox's (the first container's). With N on every spec, each of netshim, workspace and tree holds N on its own, so the pod holds 3N. A size on one spec applies to that container alone. So **netshim can have a small root while the callers get N**: 16 MiB against 64 MiB, each held. That also means a caller's own `dev.gvisor.flag.overlay2` would set its own size, which is one more reason Pamir never passes a `dev.gvisor.flag.*` from a caller's spec.
- **runc:** each snapshot's project quota holds that container alone.
- **A pod-wide total** takes one project id over all of the pod's snapshots, set before the containers start. It works under runc and under gVisor. But it puts netshim in the callers' pool: a workspace that fills the total leaves netshim unable to write a byte. A pod-wide total should cover the callers' snapshots only, with netshim in a project of its own.

**Part 2: every nftables change message names its table and family, except the generation message that ends each transaction.** So the filter rule is:
- read to each `NEWGEN`;
- compare if any message in that transaction named family `ip` and table `pamir`, or if the socket reported `ENOBUFS` (messages were lost);
- otherwise ignore the transaction.

A `NEWGEN` alone is never cause to compare: it ends every transaction and names none.

**Changes to Pamir's own table that send no message at all:**
- a set element timing out;
- a rule adding to a set from the packet path.

So the table must use neither for state that pamird relies on being told about.

**Cost of a burst:** 300 transactions in another table cost the filtered monitor 602 messages read and **1** nft exec (for the one change to Pamir's set in the middle). Unfiltered, it ran 301 execs, about 1.2 s of CPU, against about 60 ms in the stand-in.

## Part 1: root sizes

### gVisor

The pod is netshim's place first (`container-type` sandbox), then workspace and tree, user-mapped with id-mapped images. The handler config has `overlay2 = "root:self"` with no size. Each container in turn got a 100 MB write to `/fill`, then I read `df /` in all three.

| sizes given | net `df /` | workspace | tree | what each fill got |
|---|---|---|---|---|
| (a) the pod's `root:self,size=64m` on every spec | 64 MiB | 64 MiB | 64 MiB | 64 MB each, three times: **192 MB in the pod, each held on its own** |
| (b) the workspace's spec alone `size=32m` | no limit | **32 MiB** | no limit | workspace 32 MB; tree and net 100 MB each |
| (b′) netshim's spec alone `size=32m` | **32 MiB** | no limit | no limit | net 32 MB; the others 100 MB |
| (c) netshim's spec `16m`, workspace's and tree's `64m` | **16 MiB** | 64 MiB | 64 MiB | net 16 MB, workspace 64, tree 64 |

- Every write past a size got `ENOSPC`, and the pod carried on.
- One container full had no effect on another's `df` or writes.
- So the flag is not the sandbox's: runsc takes `overlay2` from each container's own spec, and each container's root is its own overlay with its own backing file.
- **gVisor's own per-container rootfs annotation** (`dev.gvisor.spec.rootfs.overlay`) names a medium only: `self,size=32m` was refused (`invalid rootfs annotation … unexpected medium`), and the container failed to start. The flag is the way.

### runc, and a pod-wide total

- **Setup:** spike 29's xfs filesystem with `prjquota` holding a second containerd's snapshots. The node spike gave each snapshot's upper and work directories a project and a block limit before the container started.
- **Each snapshot its own project, 64 MiB:** each of net, workspace and tree stopped at 64 MB (`No space left on device`), and the others were untouched. `df /` in each shows its own 64 MiB.
- **One project over the pod's three snapshots, 96 MiB** (the id taken from the pod, not the container):
  - under **runc**, the workspace's write stopped at 96 MB, and then **tree and net could not even create a file** (`can't open '/fill': No space left on device`). `df /` showed 96 MiB used in all three.
  - under **gVisor** (the same, with no `size=`), the workspace got 96 MB, and tree and net got nothing. `df /` there doesn't show the quota (gVisor's "no limit" figure), but the writes are held: the backing files sit in the project's directories, as spike 29 found.

  What it takes: the node program sets the same project id on every snapshot's upper and work directories before any container starts, and clears it once the last snapshot goes. For netshim's sake, its snapshot should keep a project of its own.

## Part 2: nftables events

**Setup:**
- A Python subscriber to `NFNLGRP_NFTABLES` on `NETLINK_NETFILTER`, as `nft monitor` subscribes, in a network namespace of its own. It decodes each message's type, the `nfgenmsg` family, and attribute 1, which for every object type is the table's name.
- Changes made by nft 1.1.6, and by iptables-nft 1.8.11 for the Docker and fail2ban cases.

| scenario | messages (type, family, table) |
|---|---|
| another table (`inet docker2`): table, chain, rule, set, two elements added, one removed, rule and chain removed | NEWTABLE, NEWCHAIN, NEWRULE, NEWSET, 2×NEWSETELEM, DELSETELEM, DELRULE, DELCHAIN, each `inet docker2`; one NEWGEN per transaction (8) |
| iptables-nft: `-A`, `-N`, `-I`, `-A` to the new chain, `-t nat -A … MASQUERADE`, `-D` | NEWTABLE, NEWCHAIN×2, NEWRULE×3, DELRULE, each `ip filter`; NEWTABLE, NEWCHAIN, NEWRULE, each `ip nat`; NEWGEN×6 (`proc=iptables-nft`) |
| a named counter in another table | NEWOBJ `inet docker2`, NEWGEN |
| Pamir's set: an element added, then removed | NEWSETELEM `ip pamir`, NEWGEN; DELSETELEM `ip pamir`, NEWGEN |
| Pamir's table replaced whole in one `nft -f` (`table`, `delete table`, the definition) | DELRULE, DELCHAIN, DELSET, DELTABLE, NEWTABLE, NEWSET, NEWCHAIN, NEWRULE, each `ip pamir`; one NEWGEN |
| Pamir's table alone deleted (its set holding 3 elements) | DELRULE, DELCHAIN, DELSET, DELTABLE, each `ip pamir`; NEWGEN. **No per-element messages** |
| `nft flush ruleset` (Pamir's, iptables-nft's and docker2's tables) | a DEL for every rule, chain, set and table, each naming its own table and family (Pamir's among them), and **one** NEWGEN. No per-element messages |
| `nft destroy table` (absent, then present) | nothing for the absent one; DELTABLE `inet docker2`, NEWGEN for the present one |
| one transaction touching another table and Pamir's | NEWTABLE `inet docker3`, NEWSETELEM `ip pamir`, one NEWGEN |
| an element added to Pamir's set with a 1 s timeout, 3 s waited | NEWSETELEM on the add; **nothing on expiry** (the element was gone from the listing) |
| a packet hitting a rule in Pamir's table that adds to a dynamic set | **nothing** (the element was in the set) |

**Which messages carry the table:**
- Every NEW and DEL for tables, chains, rules, sets, set elements and objects carries its table's name (attribute 1) and its family (in `nfgenmsg`). That includes those a flush or a table deletion sends.
- **`NEWGEN` carries neither.** It holds the generation id, the committing process's pid and name (`nft`, `iptables-nft`), and its `res_id` is the generation's low bits.
- A destroy of something absent sends nothing.

**The filter's rule:**
- Collect a transaction's messages up to its `NEWGEN`. Compare if any of them names family `ip` and table `pamir`; the family matters, since `inet pamir` is another table.
- Compare after `ENOBUFS`, then resynchronise; size the socket's buffer so that's rare (8 MiB here; nothing was lost).
- Nothing else needs comparing: every message of a change to Pamir's table names it, a flush included, so no message is "one it cannot place" apart from the `NEWGEN` that ends every transaction.
- **Silent changes:** an element's timeout and a packet-path set update give no message, so Pamir's own model must not count on hearing of them. If Pamir gives elements timeouts, it must expire them in its own model.

**Cost of a burst of another table's changes (300 transactions, one element each, with one change to Pamir's set in the middle; then the same 300 as one transaction):**

| | messages read | nft execs | the stand-in's CPU (less 29 ms of Python start-up) | its children's CPU |
|---|---|---|---|---|
| 300 transactions, filtered | 602 | **1** | about 56 ms | 3 ms |
| 300 transactions, unfiltered (compare at every transaction's end) | 602 | **301** | about 162 ms | **1,037 ms** |
| one transaction of 300, filtered | 301 | 0 | about 4 ms | 0 |
| one transaction of 300, unfiltered | 301 | 1 | about 34 ms | 3 ms |

- Each compare by exec costs about 4 ms of CPU, so unfiltered, the burst costs about 1.2 s.
- Filtered, it costs the message reads alone: about 0.1 ms each in Python, and far less in pamird's Rust.
- The burst itself (300 `nft` processes) took 1.9 s either way.

## Versions

- runsc release-20261116.0 (`grouping = true`)
- runc 1.5.2
- containerd v2.4.1
- kernel 7.0.0-34-generic
- nftables 1.1.6, iptables-nft 1.8.11 (from the spike's own Ubuntu 26.04 image)
- xfs with `prjquota` on a 2 GiB loop image (since removed)

## Not run

- ext4's project quota for part 1 (spike 29 covered it for one container).
- A pod-wide project that leaves netshim out (two projects); the mechanism is the same.
- `ENOBUFS` on the nft subscription: I didn't force a loss.
- Flowtables and IPv6 tables: their messages carry the table the same way, by the kernel's code, but I didn't observe them.
- The filter in Rust.

## Scripts

All under /home/ben/pamir-spikes/r36/:
- p1g.sh: gVisor cases.
- p1r.sh: runc cases, `RT=runsc ONLY_POD=1` for gVisor's pod-wide run.
- qsetup.sh: the xfs containerd.
- mon.py: the subscriber, `log` or `cost filtered|unfiltered`.
- ev.sh, ev2.sh: the scenarios and the cost.

Outputs: p1g.txt, p1r.txt, p1r-runsc.txt, ev.txt, ev2.txt.

The node spike's additions:
- a container's own `annotations`;
- `PQUOTA_POD=1` for one project id per pod.
