# Running gVisor pods without a shim

A proposal, not built, preliminary, and a follow-up to
docs/plans/pamir.md. It adds a second way to run a gVisor pod: pamird
drives `runsc` itself, with no containerd shim beside the pod. Nothing
else changes. containerd still runs runc pods and any runtime that comes
as a shim, a micro-VM's among them, and still holds every pod's image.
One test has run ("Evidence so far"), and the spikes that would settle
the rest are at the end.

## A seam first

docs/plans/pamir.md's worker role runs every pod through containerd.
This plan puts one interface there, which a driver answers for the
runtimes it runs, and a node's settings say which driver a runtime
handler goes to. What a driver does:

- makes a pod's sandbox and adds containers to it, starts, stops and
  deletes them, and says in what order it will take those calls;
- reports each container's exit with its status, the sandbox's end, and
  a kill for want of memory, as each happens;
- runs an exec, with its streams, its terminal and its exit status;
- gives each container's output to the path pamird names;
- carries out or refuses what a spec asks: limits, a network namespace
  made for it, a user mapping, mounts and their propagation, scratch, a
  root size, capabilities, host sockets for netshim alone;
- after pamird restarts, says what is running and what ended meanwhile;
- reads what a pod is using.

And what a driver says of itself, which pamird's own logic turns on in
place of a runtime's name: whether a pod's first container is its
sandbox, whether a mount made inside reaches the host, how netshim
reaches the relay, whether a watch inside sees what the host changes,
and where `/run/pod` lives.

| Driver | Runs |
|---|---|
| containerd | runc pods; gVisor pods where the other is not chosen; later, a micro-VM runtime, which comes as a shim |
| `runsc` | gVisor pods |

**The containerd driver stays, because it is the general one.** Any
runtime with a containerd shim runs through it with no code of Pamir's
for that runtime. Kata is reached that way and no other. A machine has
few runc pods, so their shims' cost does not matter, and containerd can
be given a smaller shim for them with nothing of Pamir's changed.

## Why a second driver for gVisor

- **A sandbox with no first container.** `runsc` can make an empty
  sandbox and add containers to it (`--no-root-container`). Through
  containerd that waits on gVisor's open work on the sandbox API
  (#15552). With it netshim is a container like any other: it can be
  started again without ending its pod, an exit needs no ordering to
  tell whose it was, and netshim no longer sees the pod's other
  processes. That undoes most of what docs/plans/pamir.md takes on to
  make netshim a pod's first container.
- **A shim's memory.** Measured here, a gVisor pod's shim held about
  11.5 MB and 13 to 15 threads, where spike 23 counted 4 MB and nine.
  The two need reconciling (spike 4). At sixteen workspaces either is
  small; it matters to a machine of hundreds of pods.
- **The rest of `runsc`**, checkpoint and restore above all, which its
  shim does not offer.
- **Less between Pamir and gVisor**: no machine-wide `grouping` file and
  no shim protocol to follow as it changes.

What it costs is that Pamir comes to know `runsc`: its commands, its
state directory and how it reports an exit. And while both drivers
exist, a gVisor pod has two ways to run.

## Evidence so far

One test, on 2026-11-30, with `runsc` release-20261123.2 driven by hand
under a state directory of its own and no containerd:

- a second container joined the first's sentry by the sandbox
  annotations, which `runsc` reads itself, so a pod's containers share
  one sentry with no shim;
- the second container exited with nothing waiting on it, and `runsc
  wait` gave its status four seconds later, and again after that: the
  sentry keeps an exited container's status while the sandbox runs;
- a first container that exited by itself left no status to ask for.
  It is the sandbox, and its status is had only by a wait already
  running when it exits.

## What the `runsc` driver does

- **Prepares the root and writes the bundle.** It has containerd
  prepare the image's snapshot, under a lease that lasts the pod's
  life, and mounts it itself. For a user-mapped pod that means doing
  what containerd's own mounting does with an id-mapped snapshot, which
  is not yet worked out.
- **Runs `runsc create` and `start`** for each container, with the
  annotations that put them in one sandbox, in the order "A start
  overlaps what it can" sets.
- **Gives every call a deadline, off pamird's working loop.** `runsc`
  locks its state directory, and a stuck sandbox makes other calls
  wait. A call that overruns is killed and its pod failed. What a
  killed `create` leaves half made has to be found and removed.
- **Learns an exit from a wait that outlives pamird.** A `runsc wait`
  for each container, started apart from pamird and writing its answer
  to a file, so a first container's status is not lost while pamird is
  down. A watch on the sentry itself (a pidfd) says when the sandbox
  ends. Nothing is listed on a timer. Each wait is a `runsc` process of
  its own, and a pod's waits together may hold more memory than the one
  shim they replace (spike 4). In a sandbox with no first container the
  sentry keeps every container's status, so there a wait need not
  outlive pamird, and what is left to settle is what blocks for each
  exit.
- **Reads a kill for want of memory from the pod's cgroup.**
- **Runs an exec as `runsc exec`**, its child for the length of the
  call.
- **Takes pods up again from `runsc`'s state and the specs on disk**
  when pamird restarts.

Four things the shim does without being asked, which this driver has to
do on purpose:

- **Keep sandboxes out of pamird's own unit.** A pod under a shim is no
  child of pamird's. Here a sandbox starts from pamird, and one left in
  pamird's cgroup dies with it when systemd restarts the unit. So each
  sandbox, wait and exec has a cgroup that is not pamird's, and the
  unit kills only pamird.
- **Hold a reading end of each container's FIFO.** The shim's is why a
  relay that restarts loses no output (spike 37). With no shim
  something else holds one, the relay through systemd's store of
  descriptors say.
- **Drive a pod with the `runsc` that made it**, kept by version, so an
  upgrade does not strand a running sandbox.
- **Set what the shim sets on a sandbox**, its score for the kernel's
  memory killer among them.

## What it changes in docs/plans/pamir.md

- "The pod runner" gains the seam and loses nothing. What it says of
  containerd is the containerd driver's.
- Under the `runsc` driver with an empty sandbox, "netshim is a pod's
  first container" and what follows from it no longer hold: a netshim
  that exits is started again alone, as under runc. It is told that
  the pod's kernel is its own ("netshim goes in every pod"), so it sets
  its own rules, and it reads back the names file every netshim keeps. A netshim started
  again sets its rules over its own table: gVisor takes the block
  whatever count of the old table's entries it carries, which was
  shown of a new table and not yet of netshim's own.
- "What a host must have": the gVisor release that a shared shim needs
  is still needed by a pod with an egress proxy, since netshim sets its
  rules on that release with `CAP_NET_ADMIN` alone. It does not bind a
  node whose other gVisor pods run this way.

## Not in this plan

- **runc pods without a shim.** A monitor in the shim's place
  (conmon-rs), or pamird as their parent, would be a third way to run a
  pod, for the few runc pods a machine has.
- **A micro-VM runtime.** It runs through the containerd driver when it
  comes.
- **containerd without its image half.**
- **gVisor's shim with containerd's sandbox API.** If that lands, the
  containerd driver has an empty sandbox too, and this driver's case
  rests on memory and on reaching the rest of `runsc`.

## Spikes

1. **The plan's gVisor pod with no shim**: netshim and a workload in one
   sandbox from a prepared snapshot, user-mapped from an id-mapped one,
   with everything spike 28's pod has; exec into each; each container's
   output through its FIFO.
2. **An empty sandbox** (`--no-root-container`) carrying the pod's
   network namespace and mounts: netshim killed and started again with
   the pod untouched, and every container's status kept.
3. **Exits across a pamird that is killed**: waits that outlive it, a
   workload killed by its memory limit, a sentry killed by it, and
   pamird ended by systemd with its unit set to kill only itself.
4. **Memory for each pod**, as spike 23 measured it, with the shim and
   without, counting a `runsc wait` for each container.
5. **A start's latency** against spike 28's 189 ms.
6. **The relay restarted** under a printing pod with no shim, and what
   has to hold the FIFO for nothing to be lost.
7. **`runsc` upgraded** under running pods, each driven by the one that
   made it.
