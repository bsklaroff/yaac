# Pamir: a small, fast, security-minded container orchestrator

A proposal, not built. Its spikes have run on one machine, inside a
privileged container as the e2e tier would ("Spikes"). Pamir is three
Rust programs on a node (pamird, the relay and the registry)
and netshim, which it
puts in the pods that carry connections, which together do
for yaac what Kubernetes does today: they start
sandboxes, watch them, and carry connections to and from them. It is
what the `pamir` driver of docs/plans/off-kubernetes.md talks to. It lives
in a repository of its own and knows nothing of yaac, so it can be
deployed without it and for other things.

This plan is Pamir on one machine, where pamird runs both its roles,
the control role and the worker role, in one process. Several machines are
a follow-up,
docs/plans/pamir-multi-node.md, which adds nodes behind the same API.

**One path for one machine and for many.** The control role (the API,
namespaces, Pamir's config) reaches the worker role (pods, the relay, the
netwall) only through the protocol a remote node's connection will carry:
the worker role serves it and the control role is its client, joined here by
an in-memory pipe instead of a network connection. The protocol is gRPC
over HTTP/2, which pamird already speaks to containerd, so the
multiplexing of calls, their streams, cancelling and deadlines are its
and none is Pamir's to invent. Requests are encoded, streams multiplexed
and cancelled, and errors returned as
they will be between machines, so a single-machine install exercises the
code a fleet does, as kind does for Kubernetes today, and the follow-up
adds a transport and the joining machinery rather than a second way to run
pods. The protocol carries control messages only, on one machine and on
several. No carried connection rides it and none waits on it: the relay
decides each from what pamird last told it ("Three programs"), and joins
the two ends itself.

## What it replaces

On one machine, Kubernetes does these things for yaac and nothing else:

| Job | Today |
|---|---|
| A sandbox is started, watched and stopped | Job, pod, kubelet, informers |
| Some programs run beside the sandboxes | DaemonSets: netd, mountd, the gVisor installer |
| The server and the proxy reach a sandbox | the pod network, then netd's relay |
| A sandbox's image is on the machine | the in-cluster registry and containerd's pull |
| Several installs and test runs share one cluster without meeting | namespaces |

Pamir has no overlay network, Services, cluster DNS, NetworkPolicy,
replicas, rescheduling, RBAC or custom resources, and holds desired state
only for the pods it is asked to keep running (below).

## Three programs

On a node Pamir is three programs, each a system service of its own, so
that pamird's fault or restart is not the connections' nor a
push's:

| Program | Started as | Does | Runs as | Hears from |
|---|---|---|---|---|
| pamird | `pamir daemon` | the API, Pamir's config, pods through containerd, the netwall, the image API | root | the callers of its API sockets |
| The relay | `pamir relay` | carries every connection: pods' sockets, upstreams, egress proxies, published ports, `internet` pods' DNS; writes what containers print | `pamir-relay`, a user of its own, with `CAP_SYS_RESOURCE` alone | the header of each connection, from pods no one trusts |
| The registry | `pamir registry` | serves each namespace's registry over containerd's store | root | builds no one trusts, through the relay |

**The three are one file, `pamir`.** Its first argument names the
program it runs as. Each is still a process of its own, under its own
unit, user and confinement, so what one's fault or restart costs the
others is as it would be with three files. With any other argument
`pamir` is the command an operator runs, a client of the admin socket.
`pamir-netshim` is a program of its own, in a pod's netshim container.

- **One file is one thing to put on a host**, and no two of the three
  are of different versions on disk.
- **It costs no memory.** Each program locks its memory (below), and
  three processes of one file hold one copy of its code between them. A
  stand-in of 4.4 MB that locked its memory cost each of three processes
  1.5 MB, against 4.4 MB each as three files.
- **The relay has the other two's code in its memory**, and it is the
  one that reads from pods no one trusts. Its user, its one capability
  and its unit's filter are what bound it, so that code can do nothing
  there that the relay's own could not. It can be made a file of its
  own again without a change to the others.
- **All three show as `pamir` among the host's processes**, so each
  unit names its program for the journal (`SyslogIdentifier=`).

**`pamir install` writes the units.** They are compiled into the
program, so a release is that one file and its checksum, and nothing is
unpacked onto a host. It writes them under
`/usr/local/lib/systemd/system`, and expects the program at
`/usr/local/bin/pamir`, which is what the units name. It
does not put the program there: the script that fetches a release does.
On the machine it sets up, it refuses to run from anywhere else. It
reads the host and refuses before it writes anything, where the services
would not start or the netwall would not hold, and otherwise says what
it found and goes on. Beside the units it writes pamird's settings to
`/etc/pamir/pamird.conf`, the relay's user as a file under
`/etc/sysusers.d`, and this host's drop-ins under
`/etc/systemd/system`: containerd's `TasksMax=infinity` among them, so a
distribution's unit is never edited, and the relay's grant of low ports
where the node allows them. Then it has systemd take what it wrote, as
an installer for a host's service does, at every run: it makes the
relay's user, reloads the units, restarts each running service that
started before a file it reads changed, pamird first and the other two
once it is ready ("What a restart costs"), and enables and starts the
units. Under another root, a host's image, it makes the user and enables
the units for the image's first boot. With `--no-start` it leaves all of
that to the operator, whom it tells the commands. It is run again at
every upgrade, and keeps the settings it finds.

**pamird is the only writer.** What may connect to what is decided there
and nowhere else: pods and their sockets, caller lists, upstreams,
egress proxies, published ports. It tells the relay the outcome over a
gRPC API of their own, the relay API, which the relay serves to pamird's
worker role on a connection it dials to `/run/pamir/relay-api.sock`: a
message for each pod, one for each namespace, and one for the machine.
That API, the registry's ("The registry is told, and never asks"), and
the worker API between pamird's roles are Pamir's internal APIs, and
have one shape: the program an API is named for serves it, and pamird
calls it. The first two and the resolver's sockets, which pamird hands
the relay (below), are all that its services share while they run. A
pod's message holds what the relay needs and no more: the pod's name and
namespace, its run number, whether it is an operator pod or a tenant pod
("Pods are of two kinds"), its labels, its egress proxy, its upstreams,
its listeners with who may open each, the version of the format its
netshim speaks ("The hop between netshim and the relay is a format of
Pamir's own"), its containers' names, and for an `internet` pod its
address. It holds names and no path: the relay works out the pod's
socket directory, its containers' FIFOs and the directory their output
is written to from those names and the run number, as pamird did to make
them, so nothing in a message leads the relay outside its directories. A
namespace's message holds who may open its management API and its
registry, the resolvers its `internet` pods' queries go to, and how many
connections one of its tenant pods may hold. The machine's holds the
published ports, the relay's caps and what a container's output is held
to. The labels and the kind are what a caller list is matched against,
so a pod's start sends its own message and no other pod's. It is not the
pod's spec, which may hold the pod's environment.

- **Each message is checked on receipt.** A reader turns every name into
  its type, and refuses a name that does not parse, a field it needs
  that is unset, and a set that names an entry twice, so a message is
  taken whole or not at all.
- **One stream in each direction keeps the two in step**, as between
  pamird's roles: each side sends everything it holds, then says that is
  all, then sends each change. The relay takes pamird's list as one
  change, and removes what it did not name, so a pod that ended while
  the two were apart is gone when they meet.
- **A connection carries one stream.** Where the stream ends, for any
  cause, pamird closes the connection, and the service dials again: at
  once, and then after a wait that doubles while that does not last.
  What the far end did not read of a stream stays in pamird's memory
  until the connection closes. A stand-in for a relay taken over ended
  each stream and read nothing, with twenty namespaces at the config's
  limits. After an hour by a test's clock, pamird held 396 MB where each
  new stream was on one connection, and 35 MB with a connection for each.
- **Each message is at most 5 MiB**, in all three, and a usual pod's is
  about a kilobyte. The largest that the config's limits allow is a
  namespace's config, of 4.4 MiB, from the control role to a worker. The
  largest from the relay is 1.0 MiB, but pamird decodes a message before
  it can check it, and one of 5 MiB full of empty entries took it 143 MiB
  for a moment. A list by label is a rule and not the pods it admits, so a
  pod that every other pod of its namespace may open has a message no
  longer than one that a single pod may.
- **Two ends exchange only where their builds have the same schema for
  the API**, which each tells by the schema's hash ("What a restart
  costs").

**The relay decides every connection from what it was last told. It
never asks.** It holds what pamird's stream told it and takes each
change as it comes, so it needs no timer for them, and idle it makes no
system call but its word to systemd's watchdog (below). Each change says
what changed: reading everything again at each one would take the
relay's one thread from carrying connections for 21 ms at each pod's
start with 1,000 pods, against 0.6 ms (spike 15, which had files). So no
carried connection passes through pamird and none waits for it: while
pamird is down or being replaced, connections stay up, new ones are
carried, and DNS answers. What the relay holds cannot be wrong for being
old, since nothing changes who may open what while the only writer is
down. When pamird is back the relay dials it, the moment pamird's socket
is moved into place, and is sent everything again, which changes nothing
that was right. A relay that starts while pamird is down holds nothing,
and carries nothing until pamird is back.

- **A pod's containers start only once the relay says it has applied the
  pod**, so a pod's first connection finds its sockets. The relay answers
  on its half of the stream, with a status for each run. It says one of
  three things, each replacing the last:
  - *applied*, once everything the pod's message asks for is in place:
    its sockets bound, its upstreams set up, its containers' FIFOs held;
  - *netshim ready*, once the relay holds a control connection to the
    pod's netshim ("An upstream leads to one socket, or to every socket of
    a name"), which is when the caller's containers may start. The relay
    holds one once its dial is taken into netshim's queue, before netshim
    has read it, so a netshim that hangs after it moved its socket into
    place is reported ready all the same (spike 45);
  - *failed*, with why, for a pod it cannot apply, and pamird reports
    that pod's start as failed with the relay's reason.

  A status is the pod's for as long as that run is its current one, and
  not only an answer to its start. Where the relay later stops carrying
  for a pod for good, as when it gives up on the control connection to
  its netshim ("The relay makes the control connection"), it says
  *failed* again with why, and pamird reports that as an event on the
  watch and leaves the pod to its manager. The relay says nothing of
  what comes and goes: once a run's status has said *netshim ready*, a
  control connection lost and made again changes nothing there, so a pod
  that keeps the relay busy that way does not keep pamird busy too. What
  is only a count, output dropped or connections closed at a cap, stays
  in the relay's metrics.

  The relay answers the machine the same way, with one status that lists
  the published ports it could not bind and why: an address in use, an
  address the host does not have, a port below 1,024 without the
  capability. The status names the generation of the config it answers,
  so the same config said again after a restart of pamird keeps its
  answer, and pamird takes an answer for another generation as no answer
  yet. The worker's status says whether the relay that is connected has
  answered, so a caller never takes a relay that has said nothing, or one
  that is gone, for one that bound every port. Not run.

  The relay tries the ports it could not bind again when it is sent the
  machine again, as pamird is to do when the host gains an address. That
  call is not built, and comes with the netwall's watch of the host.

  A start goes on the moment the run's status arrives. pamird watches
  nothing a pod can write, and takes a status as data from a program it
  does not trust: of a bounded size, for a run it told the relay of,
  with a reason that is printable. One past the size ends the
  connection. One for another run, or with another reason, is dropped
  and logged, and the stream goes on. Not run: spike 45 timed a status file,
  which reached pamird 0.2 to 0.3 ms after the relay wrote it.

  A status belongs to one run, and names it by its run number. The
  number is from a counter the worker role keeps in its database for the
  whole node, so no two runs share one, not even two under a name whose
  pod was removed between them. A pod started again under its name
  therefore waits for a status only the relay's taking of its new run
  can make, and never takes the last run's status for an answer. A watch
  for the pod's socket did: it took an earlier run's socket for the new
  one, and that pod's first dial failed (spike 45).
  To the relay a pod's message that names another run number is a pod
  removed and a pod added: it closes what it carried for the old
  directory, sets up the new, and tells callers of both, so a caller's
  file for the pod goes and comes back (spike 14). A start does not wait
  for its status without end ("A start overlaps what it can").
- **pamird tells the relay when a pod's run ends**, and the relay then
  closes what it carried for the pod and removes its sockets. What the
  run's containers printed stays, for pamird to read and to remove
  ("Each run is kept for a while, and then all of it goes").
- **The relay is not root, and holds one capability.** It reads a
  header from every pod, none of them trusted, so a fault there should
  not be root's. Its unit runs it as `pamir-relay`, a user of its own,
  with `CAP_SYS_RESOURCE` and no other unless its node publishes ports
  below 1,024 ("On the host, a socket is a published port"), which
  exempts it from the
  kernel's allowance of pipes for one user ("Performance"). Its
  resolver's socket would have asked for more: it is in the netwall's
  namespace, on port 53, and joining a namespace takes `CAP_SYS_ADMIN`,
  which opens anything on the host. So pamird binds it. pamird is root
  and already acts in the netwall's namespace: it makes the two sockets
  there, one for UDP and one for TCP, and hands them to the relay over
  a unix socket of its own when the relay asks, so the relay never
  enters the namespace. The relay asks when it comes to have an
  `internet` pod, and holding the sockets is part of applying such a
  pod. It is the one thing the relay asks pamird for outside the relay
  API: a descriptor cannot travel in a gRPC message. Once it holds them,
  pamird's being down changes nothing. A relay that restarts asks again,
  so an `internet` pod's DNS is refused for the moment the relay is
  away, and until pamird is back where pamird is down too. Nothing holds
  the sockets meanwhile: pamird keeps no copy, so a query sent then is
  refused and its lookup fails, for the 0.4 s or so a relay takes to
  come back (spike 31). The same restart cuts every connection the relay
  carries, and an `internet` pod's open connections to the internet are
  the kernel's and carry on. The message that carries the sockets holds
  the hash of the relay API's schema, so the relay takes them only from
  a pamird it could be told things by ("What a restart costs"). Not run:
  spike 27 had systemd bind them, and the relay answered on sockets it
  was handed. The files it binds in and connects to it reaches as its
  user ("On the host, a socket is a published port"), and containerd's
  socket and the admin socket are root's, which it cannot open.

  What a relay taken over holds is what it carries: every pod's sockets,
  and each namespace's management socket and registry, where it could
  write any pod's stamp ("A socket whose program reads stamps can be
  opened only by the relay"). It also reads and writes what every
  container prints, an operator pod's included. That is every namespace's
  limits, and not the machine: pamird, which is root, follows no name
  the relay wrote ("Pamir keeps what each container prints"). The user
  is also for the kernel's accounting: what it
  counts for each user, pipes above all, the relay uses heavily, and
  under root that would be taken from every other program of root's on
  the host.

**The registry is told, and never asks, as the relay is.** pamird's
control role tells it what it needs over the registry API, which the
registry serves on a connection it dials to
`/run/pamir/registry-api.sock`: a message for each namespace, with the
keys its tokens are checked against and what its registry may hold, and
one for the machine, with the store's reserve and the two directories
containerd keeps its store in ("The store keeps a reserve of free
space"). No message names a containerd namespace: the registry works a
namespace's out from its name, by the rule it shares with pamird
(below), so a fault in pamird cannot point it at another program's
store. The registry takes pamird's list when it starts and each change
as it comes, and serves on what it was last told while pamird is down.
Everything else it does is between the relay, which delivers it each
connection, and containerd, which it reaches itself: no pushed byte
passes through pamird.

- **It holds containerd's socket, so it is root.** That socket has no
  finer permission than all of containerd, and whoever opens it can
  start a container with any privilege. A program of its own keeps a
  fault or a flood in the registry from stopping the API and the pods'
  management, and a push from ending with pamird. It does not
  make what reads a build's bytes any less than root ("Not planned, for
  now").
- **A push costs the API nothing.** With a 2 GB push on the thread that
  served it, one pod listing in ten took 11 ms and one in a hundred
  24 ms, against 4 and 8 ms with the push elsewhere (spike 22).
- **The two that write the store share its rules as code.** pamird serves
  the image API and the registry the registry's protocol, so no API is
  served twice, but both write image records to one store. How a
  repository and a tag name a record, which containerd namespace is a
  namespace's, the labels containerd's collector follows and the check of
  the reserve are one library both are built from, as netshim and the
  relay share the wire format's, so a record either writes is one the
  other reads the same way. An image's record is named for its
  repository and its tag, `<repository>:<tag>`, or for its repository
  and its digest where it has no tag, `<repository>@<digest>`, with
  nothing of Pamir's in the name. A record a builder or a pull wrote is
  read the same way, so its repository is its name's, with whatever
  host that has. A record whose name is neither form, or whose
  repository is one the registry's rule for a repository refuses, as a
  host with a port is, is in no repository, and the registry serves it
  under none. A digest is a SHA-256 or a SHA-512, the two OCI names.
  The same bytes under the two are two blobs to containerd.

**systemd's watchdog ends a program that hangs.** A program that dies
closes what it held, and whoever was waiting on it sees that at once.
One that hangs without dying closes nothing: a hung pamird is a watch
gone quiet, and a hung relay is every connection stalled and none
refused. So each of the three runs under systemd's own watchdog
(`WatchdogSec=`), which is what it is for: the program tells systemd it
is alive from the loop that does its work, at half the interval, and
systemd kills and starts again one it has not heard from for the whole
of it. The word has to come from that loop: sent from a thread of its
own it went on arriving through a hang, and nothing was ended (spike
31). A thread beside the loop is not under the watchdog: a database's
thread, or the relay's that writes what containers print, ends nothing
by waiting on a disk, and the loop alone answers. The interval is 10
seconds unless install sets another, so a hung relay is ended and back
well within what a pod's start waits for it ("A start returns when the
pod's containers are running"). A program reads the interval from what
systemd gives it (`WATCHDOG_USEC`), so the unit is the one place it is
written. What could make a live program miss it is a machine short of
memory, where a program waits to have its own pages read back in. So
each of the three locks its memory in RAM (`mlockall` with `MCL_CURRENT`
and `MCL_FUTURE`, and the unit's `LimitMEMLOCK=infinity`): megabytes for
each as a rule, tens for a registry or a pamird with thousands of images
or pods, and the relay's 450 MB only at its caps. A page is resident
from the moment it is mapped, a thread's whole stack among them
("Language and footprint"). `MCL_ONFAULT` would lock a page only once it
is touched, and leave code never yet run to be read from disk the first
time it runs: up to 10 ms a read in a cgroup at its limit, for paths
that most often run first when something has gone wrong (spike 46). The
unit's limit is not optional. Under the usual one of 8 MiB the lock is
taken, and the relay then dies at the allocation that passes it, near
1,500 connections. Before that, a thread whose stack would pass it is
refused, and glibc's `malloc` in any thread but the first tries for an
arena the limit refuses on every allocation, which made it 300 times
slower (spike 46). Where the program already maps more than the limit,
the lock itself is refused. So the unit sets the limit, and each program
refuses to start under a finite one. A test starts one unlocked, by a
variable no unit sets, and a program that runs so says it at every
start. That word is the one thing each program does on a timer, a system
call every 5 seconds on the host. It is there so that no caller has to
ping through its pod, netshim and the relay to learn the same thing
("What the connection costs, and what a caller sets"). netshim has none:
it is in a pod, where no systemd is, and one that hangs costs its own
pod its connections.

**Each program speaks to systemd itself.** It says that it is ready,
that it is alive and that it is stopping, each a datagram of text on
the socket systemd gives it. systemd documents that protocol as stable
and as one a program may write for itself, and Pamir takes no library
for it. The socket's queue is the host's, shared by every service that
sends systemd a word, and a send waits when it is full, which is
systemd not reading. So a word is sent by a task of the loop's: a full
queue holds that task and no other, and the word goes the moment
systemd reads. pamird says it is ready once its start is done and its
API is served. The relay's and the registry's units are ordered after
pamird's, and a unit ordered after one that reports ready waits for
that report, so at a boot the two start then, when no pod is running
to need them, and find pamird there to tell them what to hold. Either is
ready once it has taken pamird's first list, or once it has found no
pamird to ask, so one that starts while pamird is down is running and
idle, and not started again and again. That holds once a pamird has run
since the machine started: before one has made `/run/pamir`, which the
two units name as a path they may write in, systemd cannot start either,
and tries again up to 5 seconds apart. Not run: what a systemd that is
busy for seconds does to its services' watchdogs.

**A program that dies is started again at once.** While the relay is
down nothing is carried, so how long systemd waits before starting it
again is most of what its death costs: the relay itself has its pods'
sockets back 0.3 s after it starts (spike 31), and a unit that waited
two seconds answered 1.8 s after its kill (spike 27). So each unit
starts its program again 100 ms after it dies (`Restart=always`,
`RestartSec=`), and never gives up on it (`StartLimitIntervalSec=0`):
at that pace systemd's usual allowance of five starts in ten seconds
would be spent in a second, and the unit left dead. A program that
keeps dying is started more slowly, up to five seconds apart
(`RestartSteps=`, `RestartMaxDelaySec=`), where systemd has those
settings, which is from 254; an older one keeps to 100 ms. Not run.
A program asked to stop has 10 seconds (`TimeoutStopSec=`), the
watchdog's own interval, so that one that hangs is ended as fast when
it is being replaced as when it is not. A second signal to stop ends
it at once.

**No program leaves a core.** A core is a copy of a program's memory,
written when a signal ends it, as a panic and the watchdog both do.
pamird's memory holds each pod's spec, and a spec may hold the pod's
environment. So each unit sets the largest core to nothing
(`LimitCORE=0`), and each program marks itself not to be dumped when
it starts, for a host that hands cores to a program of its own, where
the kernel does not go by the limit. Under the mark a program still
reaches a socket through its own descriptor, as the relay does. Root
still reads a marked program's memory with a debugger, having stopped
the watchdog for that unit, since the watchdog ends a hung loop within
its interval. The mark does not follow the limit: a drop-in that
lifted the limit for every service of a host would then lift the mark
from Pamir's with no one meaning it.

**Each program logs to the journal through its standard error.** A
line is an event in the stock format of the logging library the
programs' dependencies already speak (`tracing`): its level, its
target, its message and its fields, with no time, which the journal
has. One writer of Pamir's own stands between that format and
standard error. Where standard error is the journal's it puts the
journal's priority before each line, so `journalctl -p` finds a
program's errors, and it writes a newline within a line as `\n`, so
no text a caller gives starts a line with a priority of its choosing,
within journald's line limit (`LineMax=`).
It sends without waiting. A line the journal has no room for is
dropped and counted, and the count is logged once a line gets
through: a write that waited would stop the loop. Each unit's stream
to the journal has a buffer of its own, 8 MiB as measured, so only a
program's own lines fill it. The journal's own socket is not used:
its queue is the host's, and another program's flood would cost Pamir
its lines. The level is set in the unit's environment (`PAMIR_LOG`,
`info` unless set, which may name a crate), a value that does not
parse fails the start, and it changes by a restart. Nothing is logged
for each connection ("The relay counts what it carries"). A panic is
logged as an error ahead of its usual message, and ends the program
in every build.

**Each unit is confined to what its program does.** A user and a
capability bound what a program is. systemd also bounds what it can
reach, which costs nothing and stops a fault short of a takeover: a
write to a path that was not meant, a connection made where a request
sent it. None of it is a wall this plan counts on: a systemd that does
not know a setting ignores it ("What a host must have"), and a program
taken whole still holds what it held. Not run.

- **The relay and the registry see little of the host.** The filesystem
  is read-only to each but for its own directories
  (`ProtectSystem=strict` with `ReadWritePaths=`), with no home, no
  shared `/tmp` and no device (`ProtectHome=`, `PrivateTmp=`,
  `PrivateDevices=`). Neither makes a namespace
  (`RestrictNamespaces=`), which a kernel exploit most often starts
  from, and each is held to a service's usual system calls
  (`SystemCallFilter=@system-service`). The relay opens unix and IP
  sockets and no other family (`RestrictAddressFamilies=`). The registry
  opens unix sockets alone, so it has no network at all
  (`PrivateNetwork=`). The relay has two threads and the registry one, and
  each at most two of tokio's for blocking work ("Language and
  footprint"), so its unit lets it no more than 16 tasks (`TasksMax=`).
  A thread the limit refuses fails the program's start, and never
  panics later (spike 46).
- **The registry is root with no capability.** It needs root's name to
  open containerd's socket and none of root's powers. The one it would
  have used is giving `registry.sock` the relay's group, so pamird makes
  each namespace's socket directory with that group and the bit that
  hands it to what is bound there, and the registry's unit has an empty
  bounding set. A registry taken over still holds containerd's socket,
  and is root by it. What it loses is every other way there.
- **pamird takes little of this.** It mounts, makes namespaces and
  speaks netlink, which is what the settings refuse.
- **The kernel's memory killer is turned from all three**
  (`OOMScoreAdjust=`), as containerd's own unit turns it. The relay
  holds the most memory of the three, and its end is every connection's.
- **A confined unit has a mount namespace of its own**, which receives
  the host's mounts as they are made. So the e2e tier shows that the
  relay carries for a pod whose directory was made after it started,
  and that no unit keeps a pod's mount from being taken down.
- **Pamir's build scores each unit** (`systemd-analyze security`) and
  fails where a change worsens one, so a setting dropped is seen.

**What a restart costs:**

| Restarted | Stops meanwhile | Carries on | Comes back by |
|---|---|---|---|
| pamird | API calls, which a client retries; watches, which resume; pod starts and stops; an exec in flight; reloading the host's table and following the host's addresses; handing the resolver's sockets to a relay that starts; telling the relay and the registry of anything, and a relay or a registry that starts meanwhile, which holds nothing until pamird is back | pods; every carried connection, and new ones, decided from what the relay was last told; DNS; the netwall; pushes and pulls, on what the registry was last told; what containers print | reading its worker database and containerd, then binding the two sockets the relay and the registry dial, and sending each everything again, which changes nothing that was right |
| The relay | every connection it carries, which reconnect, a push among them; published ports, for the moment; the writing of what containers print, which waits in each one's FIFO; an `internet` pod's DNS, for the moment; all of it until pamird is back, where pamird is down too | pods; the API; the netwall | dialing pamird and taking its list, and asking pamird for the resolver's sockets where it has an `internet` pod |
| The registry | pushes and pulls in flight, which a build retries; every push and pull until pamird is back, where pamird is down too | pods; the API; every other connection | dialing pamird and taking its list |

The three are restarted apart, the relay API and the registry API being
all they share while they run, with the resolver's sockets. Each end
knows an API's schema by its hash, which each build works out for
itself, and two ends of different schemas exchange nothing.

- **An upgrade restarts pamird first.** The three are one file, so a new
  release is new code for all three. `pamir install`, run after the file
  is replaced, restarts pamird where it started before a file it reads
  changed, waits for it to say it is ready, and only then restarts the
  relay and the registry, so that neither starts before there is a
  pamird to tell it what to hold. Where pamird does not start, install
  restarts nothing else, and the relay and the registry run on as they
  were. Stopping them too would turn an API that is down into pods with
  no network.
- **A change to an API changes the code of both services that speak
  it**, and its schema's hash with it. An upgrade restarts both. A
  change to the relay API therefore ends every connection the relay
  carries, as any restart of it does.
- **pamird asks a service the hash of its schema before anything else.**
  To one of another schema it sends nothing, and that service changes
  nothing it holds until one of the two is replaced.
- **A relay or a registry that starts while pamird is down holds nothing
  until pamird is back.** Install's order keeps an upgrade from causing
  it. What is left is one of the two dying while pamird cannot start.

## Pods

**It is generic.** Pamir runs pods. A pod is what it is in Kubernetes and
podman: one or more containers that share a network namespace and are
started, watched and stopped together. It keeps none of the Kubernetes pod
network: a pod has no address another can dial. Pamir has no notion of a
workspace, a project, a spare or an allowlist. A runtime handler is a
name it passes to containerd, and what Pamir knows of gVisor is only what
running on it takes: grouping a pod's containers, its scratch and
`/run/pod` mounts and netshim's host socket, all written by Pamir and
none taken from a caller. The test of this is a second user: a
pool of machines running CI jobs in sandboxes should need nothing from
yaac.

**A node is the record of its pods, and the control role of what was
asked.** Each role of pamird keeps what is its own, in a database of its
own:

| | The control role's | The worker role's, on every node |
|---|---|---|
| Is the record of | what was asked for | what is there |
| Holds | Pamir's config; each pod's spec with every default filled in, who manages it, whether it is restarted, where it was placed, and the last its node said of it | each of its pods' specs as the control role sent it, each run of each pod with its containers' exit statuses, the machine's own settings as it last applied them, its counters, and the last of Pamir's config it was sent: what its netwall, what the relay is told, and its keeping of runs are worked out from |
| Is written by | the control role alone | the worker role alone |

A pamird that restarts finds its pods still running and takes them up
again from its worker database and containerd, asking no one. A machine
that reboots has stopped every pod: pamird then starts again the ones
whose `restart` is `always`, and reports each of the others as died with
the machine, which is its caller's to start again or not ("Pods are of
two kinds").

**A reboot is told by the kernel's boot id, kept with the runs.** The
worker role keeps the id of `/proc/sys/kernel/random/boot_id` in its
store, and changes it in the one commit that ends every run the reboot
ended. So a start that fails before that commit leaves the old id, and
the next start still finds that the machine restarted. `/run/pamir`
being absent does not do: a start makes it first, and one that then
fails, on a store that does not open say, hides the reboot from the
next, which would tell the relay of runs whose directories are gone.
This is the pod runner's to build. Until then pamird goes by `/run/pamir`,
and no run is recorded as running.

**Both are redb stores, in files of root's.**
`/var/lib/pamir/control/control.redb` and
`/var/lib/pamir/worker/worker.redb`, mode `0600`, since a pod's spec may
hold its environment, each in a directory of its own that pamird locks.
redb, a key-value store written in Rust, is linked into pamird, so a
host needs no package for it. Each role decides from a state in memory
that holds every record, and the store makes that state durable and is
read only at a start.

- **A change is whole or absent**, through a crash, a power cut and a
  full disk. Each record as a file of its own would leave that to
  pamird: written under another name, synced, renamed, its directory
  synced, and a file found empty or half written dealt with at start.
- **Each role opens its own and never the other's**, on one machine as
  on several, so the control role still learns of a pod only through
  the protocol ("One path for one machine and for many").
- **A change is on disk before pamird acts on it.** The control role
  commits a pod's spec and placement before it asks a node to start it,
  and the worker role commits its record before it makes anything of
  the pod. A commit is two syncs of the disk, a few milliseconds, since
  the store syncs a commit before the byte that makes it current, and a
  start on one machine waits for four. Not run.
- **A commit is never on the loop that serves the API.** A sync waits
  on the disk: milliseconds as a rule, and seconds while an image
  unpacks onto that disk or a laptop's wakes. pamird's loop answers
  every watch, carries every exec and tells systemd it is alive
  ("systemd's watchdog ends a program that hangs"), so a sync made
  there would hold all of them for its length, and one of ten seconds
  would have the watchdog end a pamird with nothing wrong with it. So
  each role's database has a thread of its own that does nothing else,
  as the relay has one for the files it writes ("Pamir keeps what each
  container prints"). The loop hands it a change and goes on, and takes
  up whatever waited on that change when the thread says it is on disk.
  A sync that does not return is a disk that has failed: the calls
  waiting on it end at their callers' deadlines, and the rest of the
  API is served. Not run.
- **Changes that wait together share a commit.** The thread commits as
  one everything it was handed while its last commit ran, so fifty
  starts at once cost a commit or two and not fifty. It decides each
  change against the state the changes before it left, so two starts
  under one name in one commit are told apart. Each change is still whole
  or absent by itself: one the role refuses was never written, and is
  answered as refused, and the others stand. Not run.
- **The schema changes by protobuf's rules**, and a change that older
  builds could not read whole needs a migration, which registers the
  schema it makes. The store keeps each migration's id and its schema's
  hash, and a pamird refuses a store that has had a migration it does not
  know. A spec and each piece of the config are messages of the records'
  own, which the API's follow.
- **What is removed leaves the file within a day.** redb overwrites no
  freed page, so a removed or replaced value stays in the file until the
  thread rewrites the store into a new file: at each start, once the
  bytes removed reach the bytes live, and a day after any removal, a day
  of the machine running. A full disk puts the rewrite off, and it is
  tried again after a minute, then after a wait that doubles, up to an
  hour.
- **What is not in them:** what containers printed, which the relay
  writes as files under `/var/lib/pamir/logs`; images, which are
  containerd's; what the relay and the registry are told, worked out from
  these each time it is said; watch versions and the registry's index,
  which are memory's.

**The two roles agree by comparing, at each full sync**: when pamird
starts, and on several machines whenever a node's connection is made
again. Neither writes the other's facts, so nothing has to be voted on.
The control role sends a node no command. It says which pods the node
should have, each with its id and its generation, a count of the starts
and restarts asked for it, and the node says which pods it has and how
each is. Each acts on the difference, at each full sync and at every
change after:

| The node is asked for | The node has | Then |
|---|---|---|
| a pod | none | it makes it |
| a pod | it, at that generation | nothing, but to stop it where it is asked to be stopped |
| a pod | it, at an earlier generation | it starts a new run |
| nothing | a pod | it stops and removes it |

One case is the control role's. A pod the node reported and no longer
has was lost, with its disk. A pod whose `restart` is `never` is
removed, since a node that made it again could run it twice. One whose
`restart` is `always` is still asked for, and the node makes it again.

What is asked goes down and each change in a pod goes up, as it
happens. Each says how things should be or are, and not a step from the
last, so one sent twice changes nothing ("A pod has a name, and each run
of it a number"), and neither role has to know whether its last message
arrived. A role stores a record before it passes it on: the control
role before it asks a node, the worker role before it reports, and the
control role again before it tells a watcher.

**An empty control database is nothing asked for.** The control role is
the record of what should exist, and `worker.redb` is never read to fill
it. A pamird that starts with `/var/lib/pamir/control` removed makes a
new one, with no namespace, no pod and no placement in it, and the node
is then asked for no pod, and stops and removes every pod it has.
Removing it is how a machine is cleared. A database pamird cannot read
is not an empty one: pamird does not start on it, and stops nothing. A
worker store that is not there is made new as well: pamird's start then
removes everything of Pamir's on the node, since no record names it, and
the control role finds every pod it asked of the node lost.

**What a start makes, something always unmakes.** A pod's start makes
more than containers: its network namespace, what the relay holds of it,
its socket directory, the binds of its host paths, its scratch files, a
veth and the netwall's entries for an `internet` pod, its snapshots and
their lease, a quota for a runc pod's root, and the files its containers
print to. pamird commits the pod's record before any of them ("Both are
redb stores, in files of root's"), and they go in one of three ways:

- **A start that fails undoes what it made** before it answers, whatever
  stopped it: an image that is not there, a mount refused, the relay not
  answering, containerd refusing a container. The pod is reported as
  failed to start, with the reason. It is a run that ended: its record
  and what its containers printed are kept as any ended run's are, so a
  start sent again is answered with the failure and runs nothing. A
  request either role refuses before it commits leaves nothing there.
- **A run that ends keeps only its record**: its spec, each container's
  exit status and what the containers printed, for the time its
  namespace sets, so that its caller reads why ("Each run is kept for a
  while, and then all of it goes"), or not even that where its spec
  asks for the pod to be removed when it ends. The rest goes at its
  end, however it ended.
- **pamird's start removes what neither could.** Each kind of thing it
  makes is in a directory of its own or under a label of Pamir's, so it
  lists them and removes whatever no record in its database names, and whatever
  belongs to a pod that had not finished starting or has ended. A run
  that had not finished starting is recorded as ended by pamird's stop,
  and a pod is then started again only where its `restart` is `always`. That is
  where a pamird killed part way through a start is tidied, and a
  machine that restarted: a scratch file is on disk, outlives a restart,
  and holds a dead pod's files in clear.

**A pod keeps running when everything else is down.** Restarting or
upgrading the program that uses Pamir must not stop a pod, and neither
must restarting pamird.

**Pods are of two kinds**, told apart by who manages them. An operator
pod is made through the admin socket, by root, and may be given what its
namespace's limits would not allow. A tenant pod is the kind a
namespace's management socket makes, and is held to those limits:

| | Operator pods | Tenant pods |
|---|---|---|
| Made through | the admin socket | a namespace's management socket, or the admin socket where its request says so |
| For yaac | mountd and the memory pod; the server, proxy, site router and tunnels | workspaces, spares, site releases, builders |
| May use | any runtime, any host path, privilege, the host's process namespace (mountd), `internet`, no user mapping | only what their namespace's limits allow (below) |
| Through a management socket | its status watched, its labels and logs read, and restarted as it is: no spec, stop, exec or removal | everything the socket grants |
| In a caller list | admitted as an operator pod, by its name or by label | admitted as a tenant pod, by its name or by label |
| Counted by the relay | against the cap on every connection | against the caps on tenant pods too |

The kind is set by the socket a pod was made through, never by anything
in its spec, and stays for as long as the pod exists.

**Either kind is restarted or not, as its `restart` says.** `restart` is
`always` or `never`, a setting of the pod's spec and no kind of its own,
so a restart with a new spec may change it:

| | `restart: always` | `restart: never` |
|---|---|---|
| For yaac | each of its operator pods | each of its tenant pods |
| When a container exits | the pod is restarted, when any one of them exits | the pod is over once every container of its caller's has exited |
| After the machine reboots | started again, unless it has been explicitly stopped | reported as died |
| Where its node lost it, with its disk | started again, unless it has been explicitly stopped | removed, and whoever watches is told that it was lost |
| Stopped | stays stopped, and stays a pod, until it is restarted or removed | over |
| Lasts | until it is removed | until its last run's record goes (below), or it is removed |

A pod with `restart: always` is desired state that Pamir holds, for a
tenant as for the operator. Pamir holds none for a pod with `restart:
never`: its caller, yaac's database for yaac, is the record of intent,
and its reconcile loop converges, and nothing moves by itself.

**Every pod is one kind of record.** The control role keeps each pod's
spec, filled in, which holds its labels and its `restart`, and who
manages it, an operator pod's as a tenant's. None is an entry of Pamir's config
("Pamir's config").

**A pod has a name, and each run of it a number.** A pod's name is its
caller's, an operator pod's as a tenant's, and each run of a pod has a
run number of its own ("Three programs"). Pamir gives each pod an id as
well, a UUID made with its record, which tells a pod from an earlier one
under its name and is what the control role and a node name a pod by
between themselves:

- A start under a name that is taken, with the spec it was taken with,
  is answered with that pod as it stands, running or ended. So a start
  sent twice, its first answer lost, makes one pod and runs it once.
  What is compared is the spec filled in: the control role fills in the
  one it is sent and compares it with the one it keeps. Where a newer
  pamird or a changed namespace limit fills in another default between
  the two, the second start is refused, and the pod is left as it is.
- A start under a taken name with another spec is refused, and changes
  nothing.
- **A restart may be asked of any pod**, by whoever manages it, whatever
  its `restart` says: that setting is what Pamir does of its own
  accord. A pod that is running is stopped and started, and one that
  has ended or was stopped is started. Either is a new run under the
  same name.
- **A restart with a new spec is how a pod is replaced**, stopped then
  started, with the gap accepted. A namespace's socket restarts an
  operator pod only as it is, with no new spec.
- A new run keeps the pod's name, and its spec, mounts and listeners
  unless the restart changed them. Its containers are new, each on a
  fresh writable layer, as the kubelet's are, since runsc refuses to
  start a container again on a layer it has run on. So are its socket
  directory and the directory its containers print to, each named by the
  run's number.
- Removing a pod that still runs is refused: it is stopped first. A stop
  that was asked is enough, and need not be over.
- **A node accepts every pod it is asked for.** The control role checks a
  pod before it is stored. What a node cannot store, as where its disk is
  full, is sent again when it next connects, and a pod it can store but not
  run has a run that ended, with why. A pod that a node still cannot take
  is a fault of Pamir's: the node logs it, and goes on with the others.
- **A pod's name is free once its node says that the pod is gone.** Until
  then the pod is listed as being removed, and a start under its name, a
  stop, and a restart are refused. The control role shows what was asked
  of a pod and what its node has confirmed as two things, and lets go of
  nothing that its node may still have. Kubernetes keeps a pod that is
  being deleted until its kubelet confirms it, the same way. A pod with
  `restart: never` that its node lost is removed at once, and its name is
  free.
- **A spec may ask that its pod be removed when it ends**, unless the
  pod restarts by itself, as `docker run --rm` does. Its record then
  goes with the rest, and its name is free, once its node says that it
  is gone, however it ended. The control role asks its node to remove it
  when the node reports its end. Its caller learns how from the watch's
  last event for it, which carries each container's exit status, or,
  having missed that, from the pod no longer being listed. What its
  containers printed goes too, so it is for a pod whose caller does not
  read that afterwards.

**Each run is kept for a while, and then all of it goes.** The worker
role keeps a record of every run and not only the last: its number,
which spec it ran with, kept once for the runs that share it, when it
began and ended and why, each container's exit status, and what its
containers printed, in a directory of the run's own ("Pamir keeps what
each container prints"). A run that has ended is kept for a time its
namespace's config sets, an hour unless it says otherwise, so that its
caller reads why it ended. Then its record, its spec and its output go
together. A spec may hold a secret in its environment, and this is how
one that was replaced stops being kept: its bytes leave the store's file
at the store's next rewrite.

- **A pod with `restart: never` goes with its last run.** Once that
  run's time is up and nothing of the pod is running, the pod is removed
  and its name is free, with no call to remove it. Until then it may
  be restarted, and a start under its name is answered with it. One
  stopped before its new run began goes the same way, by the time its
  last run ended, or by its start where it never ran.
- **A pod with `restart: always` stays until it is removed**, stopped
  or not. Its older runs go when their time is up, and its latest run
  is kept whatever the setting, so that a pod stopped a week ago still
  says how it ended.
- **Nothing but the time bounds what a failing pod's runs take.** A pod
  that fails at once is restarted up to once a minute, which is sixty
  runs kept in an hour, each with up to the size its output is held to.
  Each run's record is in pamird's locked memory as well as on disk,
  since the worker role's state holds every record. No count of runs is
  kept beside the time.
- **Each role runs one retention sweep for this**: the worker role's
  for the next run that is not its pod's latest, and the control role's
  for the next pod with `restart: never` whose latest run's time is up,
  which it then has its node remove. Each waits for that time only while
  an ended run is kept, and nothing is polled for it.

Not run.

**A pod is over when every container of its caller's has exited**, where
its `restart` is `never`.
netshim is Pamir's and does not count, as a sidecar does not in
Kubernetes: once the caller's last container exits, Pamir stops netshim
and reports the pod as ended, with each container's exit status. It
stops netshim as it stops any container, with `SIGTERM` and then
`SIGKILL` after the wait the pod's spec gives, ten seconds unless it
says otherwise: netshim handles the first, having nothing to
save, and exits with success, where a first process of its container
with no handler would ignore it under runc. Each
container's exit is an event on the watch as it happens, so a caller for
whom one container is the pod, as the workspace's container is for yaac,
stops the pod itself when that one goes. Pamir does not choose which of
a caller's containers matters. Two cases are not the caller's to end:

- under gVisor a pod ends when its first container does, whatever the
  others are doing, since that container is the sandbox ("The pod runner").
  In a pod that carries connections it is netshim, and its exit is
  reported as netshim's and not as the workload's. The caller's
  containers are killed with it and their exits arrive first, a few
  milliseconds ahead of netshim's own, so Pamir calls a container's exit
  the workload's only once it knows netshim's task still runs (spike
  26). In a pod with no netshim it is the caller's first container;
- a pod with `restart: always` is restarted when any one of its
  containers exits, since each is part of something meant to stay up.
  It is restarted after a wait that doubles from a second to a minute
  while the pod keeps failing and goes back to a second once it has run
  for ten minutes, each restart an event on the watch.

**Every pod belongs to a namespace, operator pods included.** An
operator pod is made in a namespace, so its images are in that
namespace's containerd store, its management socket can watch it, and
caller lists can admit that namespace's pods to its sockets; what sets it
apart is that it may be given more than the namespace's limits
and that the management socket can only watch its status, read its
labels and logs and restart it as it is, never read its spec, stop it,
remove it or exec into it. A
service for the whole machine rather than one install is made in the
reserved `system` namespace, which has no management socket and is
managed only through the admin socket, so two installs on one machine
share it rather than each running their own. yaac's memory pod, which
kills the workspace furthest over its request under pressure across the
machine, is one; mountd, the server, the proxy, the router and the
tunnels are operator pods of yaac's own namespace.

`system`'s pods are the machine's, not any install's, and no owner is
recorded. Making one whose name is taken follows the rule for any pod,
and an install keeps to it:

- a start identical to the pod there changes nothing;
- a different one is refused, with both specs in the error. An install
  replaces the pod, by a restart with the new spec, only when its
  operator passes a flag for it, never on its own;
- uninstalling an install removes none of them; one goes only by an
  explicit removal through the admin socket.

A `system` pod therefore serves installs of different versions, and keeps
what it relies on (the labels it reads, how it finds the pods it watches)
stable across them.

`system`'s images are in its own containerd store, and it has a registry
as every namespace has, with keys of its own in Pamir's config. Who may
push there is root's to say three times over:

- every pod of `system` is made through the admin socket, so only
  root puts a pod there at all;
- the registry's socket admits only the pods of `system` that its caller
  list names, as any namespace's does, so an install names its builder
  pod for the length of a build and takes it off after, and the memory
  pod itself cannot push;
- each request carries a token signed by one of `system`'s keys.

A program on the host reaches it only through a port the admin socket's
config publishes. An install may instead build a `system` pod's image
straight into the store ("An image may be put straight into the store"),
and either way manages it with the image API on the admin socket (list,
check, pull by digest, remove). Layers it shares with another
namespace's images are stored once.

**Pamir keeps a pod running by one rule and no more.** A pod with
`restart: always` is restarted when a container of its exits, as
systemd restarts a service, and that is all Pamir does to keep one up.
There are no rollouts, replicas, rollbacks, liveness probes,
start ordering or dependencies between them: a pod that needs another
waits for its upstream's file ("An upstream's file is there while its
socket is"), or retries until it is there, as a program under systemd does.
Needing any of
those is the sign of growing into Kubernetes, and is refused.

**An operator pod takes what changes as data, never through its spec.**
Changing a spec takes the admin socket, so what a user turns on at run
time reaches an operator pod as files in a directory it mounts, or over a
socket it reads, from the caller that knows it. A program under gVisor
cannot watch a file that something outside its pod writes: gVisor's
inotify reports only changes made inside the sandbox (spike 8). So an
operator pod that watches files written from outside runs under runc,
and one under gVisor takes its data over a socket, or is restarted to
read it again. yaac's site router is under gVisor, and takes its routes
from the server over a listener of its own
(docs/plans/off-kubernetes.md "Sites"). A tunnel is made
from the start and idles until the server writes its credentials and
restarts it through the management socket, so it reads them as it starts
and watches nothing. No user action then needs root.

## The API

A gRPC API, served on unix sockets (below) and described by one schema,
from which a client is generated for TypeScript or any other language.
For a namespace, on its
management sockets and the admin socket alike:

- start a tenant pod under the caller's name;
- stop, exec into, and read the events and the logs of a tenant pod;
- restart a tenant pod, as it is or with a new spec;
- remove a tenant pod that is not running, whose record goes once its node
  says that the pod is gone;
- read each run of a tenant pod that is still kept: the spec it ran
  with, as pamird filled it in, how it ended and what it printed;
- read the logs of an operator pod of the namespace, and restart it as
  it is;
- read what the namespace's pods are using, operator pods included;
- watch everything in the namespace, operator pods included, as one
  stream.

The admin socket does all of that for either kind, and it alone starts
an operator pod, restarts one with a new spec, stops one and removes
one. A start there says which kind the pod is.

**A namespace's socket shows how an operator pod is doing, and not what
it was given.** A watch or a listing there gives an operator pod's name
and labels, its `restart`, each container's name, image digest, state
and exit status, its runs and what it uses. Its spec is the admin
socket's alone. An operator pod's spec is root's writing, and may hold
what the namespace's manager
was never given: a container's arguments and environment, and the host
paths it mounts. Its logs are read there all the same. They are what
the program chose to print, and reading them and restarting the pod are
how a manager without root finds why its operator pod fails and brings
it back, as `yaac engine logs` does. A tenant pod's spec is its caller's
own, and is listed whole.

The admin socket alone also execs into an operator pod, which is how an
operator opens a shell in one. An operator pod may hold what its
namespace's limits would not allow, so a namespace's own sockets do not
offer it, and the exec's process holds what its container does.

No connection into a pod is on it. A pod's socket is reached by a pod
that names it as an upstream ("Inside a pod, a socket is a file"),
which the relay carries, so a connection outlives a restart of pamird. A
manager that runs as a pod reaches its pods this way: yaac's server
reaches every workspace through one upstream.

It is gRPC, as containerd's API is, and as the interfaces the kubelet
has to its runtime, its storage drivers and its device plugins are: a
daemon on a unix socket whose callers are programs. Kubernetes', Docker's
and Incus's own APIs are REST with JSON, for callers who are people and
scripts. Pamir's callers are yaac's server and its own `pamir` command,
and each gets a generated client. pamird already speaks gRPC to
containerd and between its roles ("One path for one machine and for
many"), so its API adds no second server and no second way to describe
one. A TypeScript client in a pod reaches it through an upstream, under
gVisor and under runc, with pamird knowing the calling pod on every call
(spike 31). Three things about it:

- **Watching as Kubernetes does.** A watch is a call whose answer is a
  stream of events, each carrying a version, and a client that
  reconnects resumes from the last version it saw rather than missing
  events, with a full listing to resynchronize from when the version it
  holds is too old. Versions are kept in memory, with a short run of
  recent events to resume from, and each carries an epoch pamird takes
  when it starts. A client that reconnects to the same pamird resumes;
  one holding another epoch's version, after a restart, is told to list
  again, and the listing is the truth as it stands, so nothing is missed.
  Keeping versions across a restart would mean keeping on disk every
  event a client might have missed, each removed pod among them, to spare
  a listing of a few hundred pods after a restart. That is the
  list-then-watch a Kubernetes client does, and the "watch stream, plus a
  listing on resync" the `pamir` driver expects. Following a container's
  log is a stream of the same kind, and so is a listing: a pod to a
  message, ending with the version a watch resumes from. A thousand pods
  in one message is 6.5 MB, past the 4 MB a gRPC client takes unless
  told otherwise, and five thousand cost pamird 130 MB to send as one
  message against 11 MB as a stream, memory it keeps locked.
- **An exec is one call, with a stream each way.** The caller's first
  message names the command, whether it has a terminal and that
  terminal's size; after it come the command's input, a new size for
  its terminal, and the end of its input. Back come its output, its
  errors, and last its exit status. So a command is run and its status
  known in one call, with no id to ask by and nothing kept once the
  stream ends. A stream that ends with no status is one that broke, as
  it does when pamird restarts: an exec runs through containerd and so
  through pamird, and ends with it. With a terminal, output and errors
  arrive as one, as a terminal makes them, and a new size is taken only
  then: an exec without a terminal has nothing to resize, and refuses
  one. No exec outlives its call, and a caller that wants a command to
  run on starts it so inside the pod.
- **A published schema.** The API is its `.proto` files, which Pamir
  publishes with each release. They describe every call, its messages
  and its streams, a watch's events and an exec's messages among them,
  so no part of the API is prose alone. A client is generated from them,
  and the in-memory fake yaac's unit tests use implements the service
  they generate, so the compiler holds it to what pamird serves. Pamir's
  own build compares them with the last release's and refuses a change
  that would break a caller of it. pamird also answers what it serves
  (gRPC's reflection), so a tool such as `grpcurl` pointed at a socket
  needs no schema in hand, which is what `curl` would have been for.
- **Its reference is made from the same files.** What a call, a message
  or a field means is written once, as its comment in the `.proto`
  file, which a generated client carries too. The build makes the
  API's reference from those comments (a generator of Pamir's own, as a
  page of its documentation) and fails where one is missing or the
  reference is out of date, so it cannot fall behind the schema. One
  tool does the checks, `buf`: the comments, and a change that breaks a
  caller. Nothing is published to a registry of schemas. What no one
  call says is still prose beside it: how a watch resumes, what a start
  waits for.

**What the connection costs, and what a caller sets** (spike 31):

- **One connection carries everything a caller does**, a watch and its
  execs together, and so one carried connection through the relay. A
  watch's events were not held up by an exec's output on it.
- **Nothing pings unless a caller asks.** With a watch open and nothing
  happening, pamird, the relay and netshim made no system call in ten
  minutes, with either client. A pamird that ends closes its
  connections, so its callers see that at once, and a caller's own loop
  had its watch delivering again 0.4 s later. An exec does not resume:
  its caller starts it again.
- **A pamird that hangs without ending closes nothing**, until
  systemd's watchdog ends it, within ten seconds ("systemd's watchdog
  ends a program that hangs"): a watch on a frozen pamird was delivering
  again 9 s after the freeze.
- **So a caller sets no ping.** One was needed in the spike: with
  pamird's stand-in killed again and again, 12 of 19 calls made just
  after a restart stayed open for good, with no event and no error. The
  cause was the spike's netshim. The relay, unable to reach the stand-in,
  closed the connection netshim had already sent the caller's first
  bytes into; netshim's read was answered with a reset, and it ended
  that direction and waited on the other, which had nothing to wait
  for. Ending the connection on a failed read left none of 118 such
  calls hanging, with no ping ("Performance"). On one machine every end
  of a connection is a process on one kernel, a process that dies closes
  its sockets, and with that rule the close reaches the caller. What is
  left is a program alive and stuck: the watchdog ends pamird, the relay
  and the registry, and a pod's netshim has none.
- **The API is no way to move much data.** A stream on it carried 26
  MiB/s from a gVisor pod and 66 from a runc one, held there by HTTP/2's
  windows, which Pamir leaves as they are: nothing on the API is bulkier
  than a command's output, which containerd's own exec holds to about 35
  MiB/s whatever the windows. What has to move fast goes by a pod's
  socket through an upstream, which the relay splices at 250 to 1,000
  MiB/s.
- **An exec's keystroke** took 2.6 ms from a gVisor pod and 1.6 from a
  runc one at the median, against 1.1 and 0.6 for as many bytes over a
  plain connection the same way. A caller that cancels an exec ends its
  command, within milliseconds.

**A caller reads what pods use, and Pamir keeps none of it.** One call
answers for every pod of a namespace, as a stream, a pod to a message:

- its memory in use, the most it has used, its swap, and its limit;
- the CPU time it has had in all, from which a caller works out a rate
  between two readings;
- what each container's root filesystem holds, and what the pod's
  scratch does.

pamird reads them when it is asked, from the pod's cgroup and from the
sizes of the files that back its root and scratch, and holds no history:
how often to ask, and what to keep of the answers, are the caller's, so
nothing here runs on a timer. The figures are a pod's and not a
container's, but for the root filesystem. Under gVisor a pod's
containers are one process to the host, which counts them together, and
telling them apart would mean asking the sentry at each reading. What
the whole machine has and uses is not on this call. Not run.

**Pamir keeps what each container prints, and the relay writes it.**
With no CRI between them, giving a container its output is Pamir's to
do. pamird makes two FIFOs for each container and names one as the
task's output and the other as its errors; the containerd shim opens the
paths it is given and writes what the container prints to each. The
relay reads each FIFO and writes the container's file, as containerd's
own CRI and Docker read a container's output themselves (spike 37). It
writes each line with the time it read it and which of the two it came
from, a line longer than one read in parts marked as parts, as CRI's
log format has it. The logs call gives a caller both, and may be asked
for one stream alone or for what was printed since a time.

- **The shim is given no file.** A shim whose write to a file fails, for
  a full disk as for a file at its limit, stops reading the container's
  output for good: the container stays running, blocks at its next
  write, and nothing frees it, not space coming back nor a quota raised
  (spike 32). A reader of Pamir's own that cannot write drops what it
  read and reads on, so the container never waits on the disk: with no
  room its output was dropped, and written again once there was room.
  The relay counts what it drops for each pod.
- **The relay, and not pamird, so that pamird's restart is no
  container's wait.** While nothing reads a FIFO, a container that
  prints blocks once the FIFO is full. With pamird reading, a pamird
  that stayed down would in time stop every program that prints, yaac's
  server and proxy among them, though no connection waits on pamird.
  The relay being down already stops every connection, so a container's
  output waiting on it too is nothing new to go wrong.
- **A relay that restarts loses nothing, and no container is told.**
  The shim keeps a reading end of the FIFO open itself, so a write to
  it never fails for want of a reader: the container blocks when the
  FIFO is full and goes on when the relay reads again. A relay killed
  and started again five seconds later left no gap and no repeat in any
  log, under gVisor and under runc. The FIFO is left at the kernel's
  64 KiB, half an hour's printing at a line a second and milliseconds'
  at megabytes a second. Grown to 1 MiB it held a second or so more,
  and a thousand of them could keep a gigabyte of the kernel's memory.
- **On a thread of its own.** Writing a file can wait on the disk, and
  the relay's one thread for connections must not. So the relay reads
  the FIFOs and writes the files on a second thread, which touches no
  connection. With it, 16-byte round trips through the relay took 0.5
  ms at the median beside a printer at full speed, a slow disk and a
  full one, as with nothing printing; on the relay's one thread a
  printer took them to 1.7 ms and a slow disk to a second each. It
  learns each container's name from the pod's message, and from that and
  the run's number where its FIFOs and its files are, as it
  learns everything else. How the thread waits on its FIFOs and hears
  from the loop of a pod started or stopped is not chosen. It runs a
  loop of its own, as spike 37's copier did with its own epoll set.
  The ways open: a single-threaded tokio runtime of its own, whose
  channel, pipes and timers wake it, with the rate below as timers; an
  epoll loop with a descriptor the loop makes readable for each job it
  hands; or an epoll loop to which the main loop adds each new FIFO
  itself, so that a pod started needs no job at all. Reading the FIFOs
  on the main loop and handing the thread only the bytes is not one:
  reading at full speed took a whole core, which on the main loop
  every connection would pay.
- **A container that prints faster than a rate waits.** Copying one
  container's output at full speed took that thread's whole core, and
  every other container's output waits behind it. So each container
  has a rate, 1 MiB a second unless Pamir's config says otherwise, for
  its two streams together, past which the relay stops reading its
  FIFOs until the rate allows, and the container blocks in its write, as
  on a slow terminal. Reading and dropping what is over the rate cost
  the same core as writing it. The rate has a burst of four seconds'
  worth, 4 MiB, so a program that prints much at once and little after
  it is never held: only one that keeps above the rate is.
- **The cap is the relay's own writing.** A container's output is kept
  to a size Pamir's config sets, 10 MB unless it says otherwise, the
  oldest going first. The relay writes one file until it holds half
  that, then starts another, numbered after it, and removes the one
  before, on any filesystem: no cut of a file another program is
  writing, and no watch on a file's size. Between half the cap and all
  of it is kept.
- **The relay opens a FIFO before the shim does.** The FIFO is root's
  with the relay's group, mode `0660`, and the relay opens it for
  reading and writing, so the shim's open never waits for a reader. The
  files are under `/var/lib/pamir/logs`, a directory for each run of a
  pod and a container's two files in it, so that a run's output is its
  own ("Each run is kept for a while, and then all of it goes"). The
  directory is named as the run's socket directory is, by the pod's
  namespace, its name and the run's number, and is the relay's own,
  which its unit has systemd make (`StateDirectory=`):
  root's programs read there and write nothing. `/var/lib/pamir` above
  it is root's with the relay's group, as the socket root is, so the
  relay passes through to its logs and no pod's user does. It is on disk and not
  under `/run`, so what a pod printed is still there to read after the
  machine restarts and the pod is reported as died with it. The relay
  makes a container's
  first file once it holds its FIFOs, and says the pod is applied only
  after ("Three programs"), so no container starts before its
  output has a reader.
- **The logs call is pamird's, and reads those files.** It reads the
  older file and then the newer, and may follow: a follower is woken by
  a watch of its own on the directory (inotify), kept for as long as it
  follows, and goes on into the next file when the relay starts one.
  Every follower's watch is on pamird's one inotify instance: the
  kernel allows a user 128 instances unless told otherwise, and root's
  are shared with everything else root runs. A
  follower more than a file behind is told what it missed, the files
  being numbered. The call reads a pod's latest run unless it is asked
  for another. A run's files go when its record does, and not when it
  ends, so a caller reads why ("Each run is kept for a while, and then
  all of it goes"). pamird removes them, and the relay is told nothing
  of how long a run is kept.
- **What netshim prints is kept as a container's is**, under its own
  name, `netshim`, which no caller's container has. A pod that ends "by
  netshim" then says why somewhere. netshim prints little: a line at its
  start, why it ends, and the first of each kind of fault, and nothing
  for each connection or lookup. So it never fills its FIFO, and never
  waits on a relay that is down or on its rate. A line for each
  connection, if one is ever wanted, is the relay's to write: it sees
  both ends, knows the caller by the socket, and knows what it decided.
- **pamird trusts no name in a directory the relay writes.** The relay
  is not root so that a fault in it is not root's, and pamird, which is
  root, reads what the relay wrote: a container's files for the logs
  call. A relay taken over could put a
  link there to any file on the host and have root read it out through
  the logs call, or a FIFO and have that read wait for good. So pamird:
  - opens what it reads there beneath the directory by descriptor,
    following no link (`openat2` with `RESOLVE_BENEATH` and
    `RESOLVE_NO_SYMLINKS`), and without blocking;
  - reads only what turns out to be a regular file;
  - removes a run's files entry by entry, by descriptor, as the relay
    removes a pod's directory ("The relay trusts no name in a pod's
    directory").

  The FIFOs are in a directory of root's, which the relay opens them in
  and cannot write. Not run.
- **Output and errors have a FIFO each.** The shim copies the two
  apart, so their order against each other is lost before either is
  written, whatever they are written to, and the relay's times are of
  its reading. Apart, each line keeps which stream it was, and neither
  stream cuts into the other's line: in one FIFO that is full, as a
  container held to its rate fills it, the shim's write of the one may
  land part way through its write of the other, a write of more than
  4 KiB being no single step. An idle FIFO costs the relay a descriptor
  and the kernel a few kB. Not run: spike 37 ran one FIFO for both.

**Namespaces separate the users of one machine**, such as an install and
the test runs beside it, as Kubernetes namespaces do. Every pod belongs to
one namespace, and a pod's name is unique within it. Each Pamir namespace is
a containerd namespace of its own, so installs keep separate image and
snapshot records too. That one is named `pamir-` and the namespace's
name, and carries a label of Pamir's, `pamir.dev/namespace` with the
namespace's name, from when Pamir makes it. Pamir
takes up none it finds without the label: a namespace an operator calls
`moby` or `k8s.io` is then never Docker's store or a kubelet's, whose
images its image API would list and remove and its registry serve.

**Every name a caller chooses is a DNS label.** A namespace's name, a
pod's name, a container's name and a socket's or an
upstream's name each become part of a path: `/run/pamir/ns/<name>`, a
pod's directories for its mounts, its scratch, its sockets and its logs,
and `/run/pod/site/<pod>.sock` in another pod. So each is a DNS label, as
Kubernetes holds a namespace's and a container's name to one: lowercase
letters, digits and `-`, beginning and ending with a letter or a digit.
A namespace's name also has no two `-` in a row: its containerd namespace
is named for it ("Namespaces separate the users of one machine"), and
containerd takes none in a namespace's.
A label has no `/` and no `.`, so no name is `..` or leads out of its
directory, and no two differ only by case. Where a file or a directory
is named by more than one name, they are joined by dots, so its name
comes apart one way only, where a `-` between two labels would not. A
pod's labels are matched and never part of a path, and are not held to
it.

- **Each kind has a length.** A namespace's name, a container's, and a
  pod's name are at most 63 characters, which is
  all a DNS label holds, and a socket's or an upstream's 29. A program in
  a pod opens `/run/pod/<upstream>/<pod>.sock`, and a socket's path holds
  107 bytes, which an upstream of 29 and a pod of 63 fill exactly. So the
  path's limit falls on the name a person chooses and keeps short
  (`stream`, `site`, `api`), and not on a pod's name, which is most often
  generated: a UUID is 36, and a name may carry one behind a prefix.
- **A name is checked at the API and again where it becomes a path.**
  The control role refuses a request with a name that is not one before
  it commits anything. The relay and netshim read a name as one type,
  from the crate they share, so the relay answers a pod's message whose
  names do not parse as failed, and netshim binds no file for a name the
  relay sends that does not. A fault in pamird or a relay taken over
  then still makes no path outside its directory.
- **A few names are Pamir's.** `system` is the reserved namespace. No
  socket or upstream is named `ingress` or `egress`, which are Pamir's
  own in a pod's directory, and a pod's sockets and upstreams share
  `/run/pod`, so no two of them share a name. No container is named
  `netshim`, which is Pamir's own in a pod. No port listener is on
  10301 or 10302, the loopback ports a pod's dialed connections and
  lookups are sent to, which are netshim's ("A pod can ask for
  transparent egress"). These are in the crate that holds the names,
  so the words, the files they name, and the ports are written once.
- **An operator pod's name and a tenant pod's share one space** in a
  namespace. A start whose name is taken by a pod of the other kind is
  refused, so a stamp's caller is one pod whichever kind it is.

Not run.

**Access is a socket, not a token.** Every caller sits on the machine, so
identity is which socket a caller connected to. The API is one, with the
namespace named in each request, and its sockets differ only in how much
of it each serves:

| Socket | Who opens it | What it serves |
|---|---|---|
| `/run/pamir/admin.sock` | root, through `sudo pamir …` | the whole API: namespaces and their limits, operator pods, published ports, the netwall's openings, and every namespace's pods and images |
| `/run/pamir/ns/<name>/api.sock`, the namespace's management socket for pods | the relay alone, for a pod the namespace's config names, through an upstream (yaac's server) | that namespace's pods within its limits, and its images, and nothing else, each call known by the pod that made it |
| `/run/pamir/ns/<name>/host.sock`, its management socket for the host, bound only where its config names a group | a program on the host in that group (a test rig's user for a test run) | the same, each call known by the user that made it |
| `/run/pamir/ns/<name>/registry.sock`, the namespace's registry, which the registry program serves | the relay alone, for a pod the config names, through an upstream or an egress proxy (yaac's proxy, carrying builds), and for a program on the host, through a published port | what a signed token's scopes allow (below) |

A namespace's socket serves that namespace and refuses a request that
names another, and the registry's namespace is its socket's. The admin
socket serves the same calls for every namespace, and a tenant pod it
starts is held to the same limits: what goes past a namespace's limits
is an operator pod, which it alone makes, changes and removes. Two other
calls are the admin socket's alone: the pull of an image from an outside
registry ("Only the admin socket pulls from an outside registry"), and
an exec into an operator pod. So a token
is checked against that namespace's keys, its repositories are that
namespace's containerd namespace's, and nothing aimed at one namespace
reaches another.

A pod comes through the relay and the host through a socket file it
opens, so no socket has callers of both kinds. None of these files is
mounted into a pod: a pod reaches one only through an upstream, a socket
file in its own pod that netshim serves ("Inside a pod, a socket is a
file"), which the relay carries and checks against that socket's caller
list, as it does for every listener of a pod's. yaac's server thus
reaches its management API at a path in its own pod, like everything
else it reaches, and a pod no config names reaches none of them.

**A socket whose program reads stamps can be opened only by the relay.**
A stamp is bytes at the front of a connection, which anything that can
open the socket could write. `api.sock` and `registry.sock` are root's,
with the relay's group and mode `0660`: the relay delivers a pod's
connection there with its stamp, as it delivers to any socket, and
pamird, or the registry, reads which pod is calling: the stamp comes
ahead of everything else on the connection, and names the caller of
every call made on it. `admin.sock` and
`host.sock`, which programs on the host open directly, read none, and
know a caller as the kernel reports it (`SO_PEERCRED`).

**A host socket exists only where an operator asks for one.** A namespace
whose config names a group gets `host.sock`, owned by root and that
group, mode `0660`, as Docker's socket is owned by its `docker` group and
as Incus and libvirt keep a narrower socket beside their administrator's.
A test rig's user is admitted by joining the group and needs no root. A
namespace that names none is reached from the host through the admin
socket alone.

pamird logs every call that changes something with its caller:
the user on `admin.sock` and `host.sock`, the pod on `api.sock`. So the
log says who did what even where a group admits several users or a
config names several pods. Opening the socket is the credential, which
is the model local daemons share (Docker, containerd, podman, Incus).

**Pamir's config** holds what an operator sets: namespaces, the netwall's
openings, each with the pods it is for, the destinations it drops beside
its own list, and published ports. No pod is in it: an operator pod is a
pod's record like any other ("Every pod is one kind of record"). The
control role keeps it in its database, the admin socket alone changes
it, a change of several things at once being one commit, and it applies
to every node. Each namespace has a section of it: its limits, its
sockets' caller lists, its host socket's group if it is to have one, the
host user its workloads run as where it names one, its
registry's public keys, what that registry may hold, the resolvers its
`internet` pods use where those are not the host's, and how long a run
of one of its pods is kept once it has ended, an hour unless it says
otherwise. A few settings are a node's own, chosen by install on that
machine because they depend on it: its pods' address range, the range
of host ids its namespaces' blocks of ids are cut from, whether its
relay may bind a port below 1,024, and which of its devices are its
uplinks. Install writes the two ranges and the uplinks to
`/etc/pamir/pamird.conf`, and pamird reads that file at every start. The
relay's drop-in for low ports is there exactly where the relay may bind
one.

**A namespace's pods are held to its limits**, set in its section of
Pamir's config. They hold every tenant pod, and an operator pod wherever
it was given no more:

- the runtimes they may use (for yaac, `gvisor-nonet` alone);
- the host paths they may mount, only beneath the prefixes named (for
  yaac, its data dir's tiers);
- no privilege, and capabilities from a short list (for yaac, a builder's
  engine capabilities and its bind helper's, inside gVisor), which an
  exec's process is held to as a container's is. netshim is
  Pamir's own container, not the caller's, so its capabilities are
  outside the limits: `CHOWN` and `DAC_OVERRIDE`, and `NET_ADMIN` under
  gVisor ("Inside a pod, a socket is a file");
- the network modes they may use (for yaac, `none` alone; a namespace
  whose pods need the internet directly, a CI pool's say, may be allowed
  `internet` too, behind the same netwall);
- the largest root filesystem a container of one may have, set apart
  for pods under gVisor and pods under runc, which a container whose
  spec names no size is then given ("A pod's root filesystem has a
  size"), and the largest scratch mount one may ask for ("A pod may also
  ask for scratch"). A namespace has none of the three unless its config
  sets it, and its pods are then bounded there by the disk alone;
- the most memory one may have, and the most swap, each of which a pod
  whose spec names none is then given ("A pod's memory limit is on a
  cgroup of the pod's"). A namespace has neither unless its config sets
  it, and a pod with no limit of its own is then bounded by the
  machine's memory and its swap;
- no annotations. A runtime reads some annotations as instructions,
  gVisor's own settings for one sandbox among them (runsc lets a
  container raise its own `host-uds` through `dev.gvisor.flag.` without
  the administrator's leave), and containerd's CRI service, which filters
  them under Kubernetes, is not in Pamir's path. So a pod's spec carries
  none, an operator pod's included, and one that does is refused. Pamir
  writes the few it needs itself: those that put a pod's containers in
  one sandbox and name its pod, the mount hints for `/run/pod` and for
  scratch mounts (below), and netshim's `host-uds`.

So the management socket is not root on the machine. One taken can do
whatever its namespace's limits allow, which for yaac is to read and
change everything in the data dir, a compromised install, but not run
anything outside gVisor, mount anything outside the data dir, give a pod
a way out other than the egress proxies it is admitted to (since yaac's
namespace has no `internet`, the only one is the proxy), do more to an
operator pod than see its status and labels, read what it logged and
restart it as it is, or change anything the admin socket guards. Root is
left to the admin socket, install that writes through it, and the
operator pods. For that to hold:

- **A host path is resolved beneath its prefix by descriptor, and the
  descriptor is what gets mounted.** Pamir opens the path with `openat2`
  and `RESOLVE_BENEATH`, so no link planted under the prefix reaches past
  it. A runtime mounts from a path in the container's spec, though, and
  would resolve that path again after Pamir's check, when a pod that
  writes under the prefix could have put a link in its way. So Pamir
  binds the opened descriptor at a path of its own,
  `/run/pamir/mounts/<namespace>/<pod>/<n>`, cloned with `open_tree` and
  attached with `move_mount`, and names that path in the spec. Nothing a
  pod can write lies on the way to it. The bind is made read-only before
  it is attached when the pod's mount is, keeps the propagation the pod
  asked for, so a mount made on the host beneath the directory afterwards
  still appears inside, and goes when the pod does. The kubelet mounts a
  volume's sub-path this way, and yaac's mountd its binds.
- **Every host path is on a mount with `nosuid` and `nodev`.** Root in a
  pod is root to the files it writes through a host path. Without
  `nosuid` it leaves a setuid-root program there, and a host user who
  reaches the path, one admitted to the namespace by group say, runs it
  as root; without `nodev` the same goes for a device file. Pamir reads
  the flags of the mount each prefix is on when the namespace is made,
  and of the mount a host path resolves to at every pod start, by its
  descriptor, and refuses either that lacks one. The flags are the
  host's mount's: on the pod's own view of the directory they would do
  nothing, since the file is run from the host's path. They are the second
  wall: the first is the pod's user mapping (below), under which a
  file a pod's root writes is nobody's on the host.
- **A pod runs in a user namespace**: its ids, root's among them, map
  into a block of 65,536 unprivileged host ids that is its namespace's.
  A node gives a namespace its block when it first holds the
  namespace's config, the lowest number no namespace holds there, and
  cuts it from a range of host ids that is the node's own, as it gives a
  namespace its addresses from its address range. So no one sets a
  block. The namespace keeps it while a run of it maps the block, so no
  two namespaces' runs map one block. A namespace's config may name
  one user beside that: the uid and gid its workloads run as, which then
  map to the host uid and gid that own the directories they mount (for
  yaac, the install uid), so those files keep one owner on both sides.
  That host uid is the namespace's and not a node's, since it is the
  number the files are stored under, which shared storage has the same
  on every node. A change to it reaches a pod at its next run, and the
  files written before it keep their owner. runsc runs a pod's
  sentry and gofers inside it. The image is not copied for it: Pamir
  prepares each container's root snapshot with containerd's id-mapping
  labels, so the overlay snapshotter mounts the image's layers id-mapped
  and gives the writable layer to the mapped root. A file host root owns
  is then out of the pod's reach, root's included, so an existing data
  dir whose files host root owns is shifted once, a `chown` pass over
  them (100k files took half a second). An operator pod runs unmapped,
  as the host's root, when its spec says so, which a tenant pod's cannot.
  What it costs is that a
  workload that got out of its sandbox would be that host user, which
  for yaac is the install's own and on a laptop the person's login, and
  no throwaway one. A user range for each pod would end that ("Not
  planned, for now").
- **What a pod's mapped root owns on the host is behind a directory only
  root enters.** A namespace's pods share one mapped root, so to the
  kernel one pod's root owns what every other's does: its directory
  under the socket root, where a connection is taken for that pod's ("A
  pod can ask for transparent egress"), the file behind its scratch,
  which holds its contents in clear, its `/run/pod` under runc and its
  writable layers. Code that got part way out of one pod, seeing the
  host's paths as that user and not as the host's root, would otherwise
  open them all, and pose as another pod to its egress proxy or as the
  namespace's manager. So each of those sits beneath a directory of host
  root's that no other user can pass: the socket root, which the relay's
  group alone also enters, Pamir's scratch, mount and pod directories,
  and containerd's snapshots. pamird checks the owner and mode of each
  when it starts, containerd's with its own, and starts no pod while one
  is open. It does not reach a caller's host paths: the files a
  namespace's pods mount are its workloads' user's on purpose, and the same
  code reads them, which only a user range for each pod ends. Not run.
- **mountd, an operator pod that binds into sandboxes at the server's
  request, applies the same rules**: only named directories, each opened
  by descriptor beneath its root, and every bind made with `nosuid` and
  `nodev`. It is where the limits are most easily undone.
- **An image an operator pod names cannot be removed** through the image
  API, so a taken management socket cannot break the operator pods' next
  start.
- **The management socket pulls no image from outside.** containerd
  would make the fetch from the host's own network, past the netwall
  ("Only the admin socket pulls from an outside registry").
- **A runc pod's containers are held to Pamir's baseline**: the default
  system-call filter, no new privileges and the usual masked paths,
  which no tenant pod's spec can lift ("The pod runner"). It is no limit a
  namespace sets. It is on every runc pod, and what a namespace chooses
  is whether its pods may use runc at all.
- **The management socket opens no pod's socket itself.** A socket is
  reached only by a pod on its caller list ("A listener names its
  callers"). So a taken management socket reaches what its exec reaches,
  in tenant pods alone, and what a pod it starts is admitted to: the
  sockets that admit tenant pods, by name or by label, an egress proxy's
  above all.

A namespace is a boundary against collisions between its users, such as
an install and a test run, not against one who means harm: within the
same limits, two namespaces' pods can mount the same prefixes.

## Networking

**Pods have no network. They have sockets.** A yaac sandbox's only links
to the outside are unix sockets in a directory on its node
(docs/workspace-egress.md "The contract"). Pamir makes that its model of
connectivity. A pod declares the sockets its programs listen on, its
listeners, and names the sockets it reaches out to, its upstreams, and
Pamir's relay carries a connection between a pod's socket and a
program, saying which pod it came from. That is what netd's relay does today, made general, and it removes
the CNI, the pod network, Services, DNS and policy at once.

**A pod's network is one of two modes**, which Pamir enforces whatever
the runtime handler is:

- **`none`**, the default: a network namespace holding only loopback,
  which Pamir creates and pins before any of the pod's containers start,
  and which all of them join. No CNI is called. Under gVisor this holds
  beneath runsc's own `network = "none"`; under runc it is the whole of
  it; under a micro-VM it is why the guest gets no NIC.
- **`internet`**, for a pod that must reach the internet itself, an
  operator pod (yaac's proxy, server and site tunnels) or a tenant pod
  in a namespace whose limits allow it: the same namespace plus one
  veth, whose other end is in the netwall's namespace (below) and whose
  traffic leaves by the host's uplink, masqueraded. The netwall passes
  public destinations other than the host's own addresses, what an
  opening names, and return traffic, and drops the rest. It is kernel
  state outside the pod, so nothing in the pod can change it, and it
  holds while Pamir is down. Internal destinations are opened only in
  Pamir's config, each for the pods it names, never through a
  namespace's socket.

**`internet` is the kernel's forwarding and not the relay's carrying.**
A pod with an interface is what most of this section is for: the netwall's
namespace and its table, the host's table and its reloading, the host's
addresses followed, forwarding turned on, a resolver. Carrying those
pods' connections through the relay instead, to an egress proxy of
Pamir's own on the host that dials public addresses, as a sandbox's are
carried to its egress proxy, would spare all of it. It is not done, for
what it would cost the pods `internet` is for:

- **UDP.** The relay carries streams ("Performance"). A tunnel without
  datagrams is slower or stops: tailscale falls back from its direct
  paths to its relays, and cloudflared from QUIC to HTTP/2.
- **A second crossing for every sandbox's connection.** yaac's proxy is
  an `internet` pod, and every sandbox's connection leaves through it.
  Carried, each would cross a netshim and the relay again on its way
  out, at what a hop costs there, and hold a second set of the relay's
  descriptors.
- **Whatever is not a TCP connection**: ICMP, and a program that needs a
  source port or an address of its own.

`internet` pods are few and their operator's: operator pods, or tenant
pods in a namespace whose limits allow them. What the netwall costs is
paid once for a machine, in pamird and in what install checks, and none
of it is on a sandbox's path.

**A user-mapped runc pod's network namespace is its user namespace's.**
A kernel lets a pod mount its own `/sys`, bind a low port or open a raw
socket only where the pod's user namespace owns its network namespace,
and one pamird made as the host's root is the host's. So for such a pod
pamird makes the two together, the network namespace inside the user
namespace, pins both, and has every container join both by path, its
spec repeating the mapping, which runc asks for. That is how Kubernetes
builds a pod with a user namespace. The pod then has its own `/sys`,
with its own devices and cgroup tree and nothing of the host's, and a
start takes no longer (spike 35). Three things follow:

- **pamird still sets the pod's network up from outside**, as the host's
  root: netshim's route and rule, and an `internet` pod's veth and
  address.
- **A capability a pod holds is real over its own network.** With
  `CAP_NET_ADMIN` a pod's root changes its routes and removes the rule
  that sends its connections to netshim. So nothing Pamir puts in a
  pod's network namespace is a wall. The walls are outside it: a `none`
  pod has no interface, so undoing the rule only breaks its own dials,
  and an `internet` pod's packets still meet the netwall, which dropped
  every destination and every spoofed source it should. A container's
  capabilities are containerd's usual set less `CAP_NET_RAW` unless its
  spec names others, and `CAP_NET_ADMIN` and `CAP_NET_RAW` are a tenant
  pod's only where its namespace's list has them.
- **The pair is one more thing a start makes.** The process pamird
  clones to make it dies with pamird, and pamird's start removes a
  pinned pair no spec names ("What a start makes, something always
  unmakes").

A gVisor pod is as it was: runsc makes its user namespace itself and
cannot join one made for it, and it needs none of this, the sentry
having a `/sys` and a network stack of its own. An unmapped pod's
network namespace is the host's root's, which is that pod's own root.

**The netwall has a network namespace of its own.** nftables rules belong
to a network namespace, and the host's is shared with whatever else
manages its firewall: a distribution's tooling may wipe the whole
ruleset (`flush ruleset`, as Ubuntu's `nftables.service` config begins),
and ufw, firewalld and Docker rewrite theirs. So Pamir makes one
namespace that nothing else enters, pinned at `/run/pamir/netwall`, and
every `internet` pod's veth ends there, not in the host's. One more
veth, `pamir0` on the host's side and `up` on the netwall's, joins it to
the host, which routes the pods' range to it and masquerades what comes
out.

```
pod ── pmr… ──► netwall's namespace (the rules) ── up / pamir0 ──► host (NAT) ──► uplink
```

- No other program's flush or reload reaches the rules, and they stand
  while pamird is down, and pamird follows them all the same, as it
  follows the host's table, since they are the wall.
- Every interface there but `up` is a pod's, so the rules need no mark to
  tell a pod's veth from a stranger's, and Pamir restricts no interface
  it did not make.
- The host gives nothing up. Nothing on it dials a pod's address, since
  every connection into a pod is a socket the relay carries, which is
  what keeps a CNI's rules in the host's namespace.

The namespace and its table exist before any pod's veth does. pamird
makes the namespace at its first start after a boot: it puts the
resolver's address on the namespace's loopback, since a socket bound
there for the relay ("Three programs") fails without the address
(spike 27), and pins the namespace. At every later start it finds the
namespace there. The pin is what keeps it while pamird is down or
being replaced. No unit makes it, and nothing of it has to happen
early in a boot. A netwall pamird cannot make right (a `pamir0` it did
not make, no `nft`, a table the kernel refuses, a namespace the kernel
will not make) keeps pamird from starting, and it says why: each is a
broken install, not a passing fault. pamird tells systemd it is ready
only once the netwall stands and the rest of its start is done ("Each
program speaks to systemd itself").

`/run/pamir/ns` has to be there before the registry is: it is the one
directory the registry's unit lets it write in, and the unit cannot
start without it. pamird makes it, and `/run/pamir` above it, as the
first act of each start, and corrects an owner or a mode that is wrong.
Beside it pamird binds the sockets its services dial, each under another
name and then renamed into place, so that none is found with the wrong
owner and the rename is what a service that waits for pamird sees:

| Socket | Bound by | Owner | Mode |
|---|---|---|---|
| `/run/pamir/relay-api.sock` | the worker role | root, group `pamir-relay` | `0660` |
| `/run/pamir/registry-api.sock` | the control role | root | `0600` |
| `/run/pamir/resolver.sock` | the worker role | root, group `pamir-relay` | `0660` |

A relay or a registry that starts while pamird is down finds no socket,
or one that nothing listens on, and waits for one to be moved into
place. One started before any pamird has made `/run/pamir` since the
machine started cannot start, and systemd tries again. Their units are
ordered after pamird's (`After=` and `Wants=`, which carry no stop or
restart), so each service still restarts alone.

pamird renders each table as text and loads it whole with `nft -f`, at
its start and whenever its inputs change, so it needs no nftables
library. A replacement in one transaction is not atomic for packets: for
a moment the new rules are in force while the new sets match nothing,
and a pod's packet to a non-public address passed (spike 47). So each
load defines the table under the one of its two names that is free, and
a second transaction deletes the other. The netwall's table is
`pamir-netwall-a` or `pamir-netwall-b`, and the host's `pamir-host-a` or
`pamir-host-b`, so either ruleset says which role of Pamir it holds. A
drop in either table is final, so while both stand the old one covers
the new one's moment, and neither load lets a packet through: nothing
passed at any size, and both steps in one transaction leaked (spike 47).
The second step deletes the table under the other name, so the same two
serve a first start, a restart, an upgrade that changes the table's
shape, and a table left by a crash between them. `sudo nsenter
--net=/run/pamir/netwall nft list ruleset` shows it.

**pamird runs `nft` for what is rare, and speaks netlink for what a
pod's start waits on.** A program run costs 4 to 11 ms, and a netlink
message from pamird's own process far under one:

- **Routes, rules, addresses and veths are netlink**, each on a socket
  in its own namespace: the host's namespace, the netwall's namespace,
  where pamird opens the socket once at its start, and a pod's
  namespace, where pamird opens the socket for the pod's start. The
  socket that follows the host's addresses and routes only listens, so
  a loss never discards an answer. They are a pod's veth and address, a
  runc pod's loopback route, the range's route and the rule that keeps
  it in the main table.
- **Whole tables are `nft`.** Each table loads when pamird starts, when
  its inputs change, and when it is found changed. Its inputs change
  when an operator pod that an opening names starts or stops, a
  namespace gains or loses a block, the host's addresses or routes
  change, or Pamir's config does. None is on a sandbox's start, and the
  text stays what a person reads.
- **A runc pod's NAT rule is one fixed batch of netlink messages.** It is the one
  write to nftables a pod's start makes, and it is the same for every
  pod: the table, the chain and the rule that sends the pod's
  connections to netshim. So pamird sends those bytes on a socket opened
  in the pod's namespace, with no library and no program run. A system
  test loads them into a namespace and compares what `nft` then lists with
  the rule as text, so the bytes cannot drift from what they are meant
  to say. Not run.

A pod's veth is named `pmr` and 12 hex digits of a SHA-256 of its
namespace's name and the pod's name on the netwall's side, which fits
Linux's 15-character limit and is only for people reading `ip link`. It
gets a `/31` from the node's range: `10.250.0.0/16`, or another private
`/16` the operator names with `--range`, so that every pod's address and
the link's is one the netwall drops as a destination. Install refuses a
range it is given, or the default, where a route of the host's takes it. The `/31` gives
the netwall's namespace its route back to the pod, which the
reverse-path check relies on. A veth there whose pod is gone is an
orphan pamird deletes.

The range's first pair holds the resolver's address. Its second pair is
the link: `up` has the even address and `pamir0` the odd. The rest of
the first `/24` is unused. Every later `/24` is a block of 128 pairs,
held by one namespace while one of its `internet` pods has a pair in
it, so an opening for a namespace's pods is one entry for each block
and not one for each pod. A pod takes a pair from its namespace's
oldest block with one free, and a namespace takes the next free block
when its blocks are full and gives a block up once no pod holds a pair
in it, after the tables are loaded without that block. A pair belongs
to one pod: the even address on the netwall's end of the veth, and the
odd address in the pod, on `eth0`. The host routes the range to `up`'s
address, and the netwall's default route is `pamir0`'s address. A new
range takes effect at pamird's next start, which refuses while a pod
holds an address outside it, and install refuses one while a pod's veth
is in the netwall.

At a pod's end pamird deletes the connection records of its address,
in the netwall's namespace and the host's, once its veth is gone, so a
late reply to the dead pod reaches no pod given the address later. A
late reply did reach such a pod without it, over TCP and UDP, and a
record left by a pod killed with a connection open lasts five days
(spike 47).

```
# in the netwall's namespace, as pamir-netwall-a or pamir-netwall-b
table inet pamir-netwall-a {
  set nonpublic { type ipv4_addr; flags interval;
                  elements = { 0.0.0.0/8, 10.0.0.0/8, 100.64.0.0/10, 127.0.0.0/8,
                               169.254.0.0/16, 172.16.0.0/12, 192.0.0.0/24, 192.0.2.0/24,
                               192.88.99.0/24, 192.168.0.0/16, 198.18.0.0/15,
                               198.51.100.0/24, 203.0.113.0/24, 224.0.0.0/3,
                               168.63.129.16 } }
  set nodeaddrs { type ipv4_addr; flags interval; }                              # every address the host holds, and its subnet
  set denied    { type ipv4_addr; flags interval; }                              # the operator's own additions
  set routed    { type ipv4_addr; flags interval; }                              # what the host sends out of no uplink
  set opened    { type ipv4_addr . ipv4_addr . inet_service; flags interval; }   # a pod, and what is opened for it

  chain prerouting {                       # before any routing decision
    type filter hook prerouting priority -150;
    iifname != "up" fib saddr . iif oif missing drop   # a pod's source must route back via its own veth
  }
  chain forward {
    type filter hook forward priority 0; policy drop;
    meta nfproto ipv6 drop                                          # the netwall is IPv4's
    iifname "up" ct state established,related accept                # replies to a pod, and nothing else in
    iifname != "up" ip hdrlength != 5 drop                          # no packet with options
    iifname != "up" ct state invalid drop                           # the host would not translate it
    iifname != "up" oifname "up" ip saddr . ip daddr . tcp dport @opened accept
    iifname != "up" oifname "up" ip daddr @nodeaddrs drop           # the host itself, unless opened
    iifname != "up" oifname "up" ip daddr @nonpublic drop
    iifname != "up" oifname "up" ip daddr @denied drop              # what the operator names
    iifname != "up" oifname "up" ip daddr @routed drop              # a tunnel's, a tailnet's, a second network's
    iifname != "up" oifname "up" meta l4proto { tcp, udp, icmp } accept   # a pod to a public address
  }
  chain input {                            # nothing is served in this namespace but DNS
    type filter hook input priority 0; policy drop;
    iifname != "up" ip daddr 10.250.0.1 meta l4proto { tcp, udp } th dport 53 accept
  }
}

# in the host's namespace, as pamir-host-a or pamir-host-b
table inet pamir-host-a {
  set opened { type ipv4_addr . ipv4_addr . inet_service; flags interval; }   # a copy of the netwall's
  set uplinks { type ifname; }                                                # the devices that lead to the internet
  chain input {                            # a pod to this host itself
    type filter hook input priority 0;
    iifname "pamir0" ip saddr . ip daddr . tcp dport @opened accept
    iifname "pamir0" drop                  # no other host service, on any of its addresses
  }
  chain nat {
    type nat hook postrouting priority srcnat;
    ip saddr 10.250.0.0/16 oifname != "pamir0" masquerade   # the pods' range
  }
  chain forward {
    type filter hook forward priority 0;
    iifname "pamir0" ip saddr . ip daddr . tcp dport @opened accept
    iifname "pamir0" oifname != @uplinks drop      # a pod leaves by an uplink, unless opened
    meta nfproto ipv4 iifname != "pamir0" oifname != "pamir0" drop   # only where pamird turned IPv4's forwarding on
  }
}
```

- The tables are rendered from the node's own range. `10.250.0.0/16` and
  `10.250.0.1`, the resolver's address, are the default's.
- `nonpublic` is the proxy's own list (`NON_PUBLIC_V4` in
  `k8s/proxy/upstream.ts`), and must stay equal to it. It is every
  special-purpose block that is not anyone's to reach, with multicast
  and the reserved space, and each address a cloud serves credentials
  at that could be found is inside it. No prefix is to be added to it:
  what it lacks is what only a host or its operator knows.
- `denied` is that: destinations Pamir's config names for the netwall to
  drop on every node, checked after `opened`, so an opening still
  passes. A fixed list cannot know them, and each is a real destination
  somewhere else, so none is a default: public ranges a network numbers
  its own machines from, as many do (`25.0.0.0/8` and the like); a
  cloud's services at public addresses that answer only inside it (IBM's
  `161.26.0.0/16`); a host's own public address where a cloud keeps it
  off the machine's interfaces, so `nodeaddrs` never sees it. The
  caller's egress proxy has to refuse the same, so yaac gives the list
  to its proxy too.
- `routed` holds what the host itself sends somewhere other than the
  internet: every destination it routes out of a device that is not an
  uplink. A VPN or a tailnet often routes addresses that are public to
  look at, a company's services or a partner's network, and a pod's
  packet to one would leave by the tunnel and arrive inside. Without
  the set both pods reached services behind two tunnels; with it
  neither did, an opening still passed one pod to one of them, and
  everything public passed (spike 40).
  - pamird reads the routes of every routing table, since a tailnet
    keeps its own in a table apart, and follows their changes over
    netlink, as it follows the host's addresses. It takes everything
    queued before it changes the set, in one transaction: a tunnel
    coming up with 300 routes took 57 ms that way and 4 s a route at a
    time. It asks for a buffer of 4 MiB, and after an overflow reads
    every table again.
  - The set is checked after `opened`, and errs toward dropping: a
    moment with no default route, or a second device on the uplink's
    own subnet, puts more in it and not less.
  - It is as old as pamird's last look. A route added while pamird is
    down is not in it, so the host's `forward` chain drops what a pod
    sends that would leave by anything but an uplink, behind the same
    openings. The netwall's set stands through a flush of the host's
    table, and that rule through pamird being down. The masquerade
    stays as it is, on every device but `pamir0`, so an opened
    destination behind a tunnel is still answered.
- **Which devices are uplinks is a node's own setting.** Unless it says
  otherwise, an uplink is any device that carries a default route, in
  any table, so pods go where the host does. Where a VPN takes the
  default route the tunnel is then an uplink, and pods reach what that
  network has at public addresses: pamird says so each time the uplinks
  change, and what should stay out of reach goes in `denied`. The
  setting may instead name the devices. A tunnel is then never an
  uplink, and while one holds the default route pods have no internet:
  Pamir drops what would go by it and sends nothing round it. Names
  suit a server whose network card is fixed, and not a laptop that
  moves between them. A device that carries both halves of the
  internet, `0.0.0.0/1` and `128.0.0.0/1`, carries a default route, as
  OpenVPN takes the default route that way.
- A pod's packets are plain ones. The netwall drops any with IP options,
  and passes TCP, UDP and ICMP to a public address and no other
  protocol, so no pod tunnels another packet inside one (GRE, IP in
  IP, IPv6 in IPv4) to something that would unwrap it: with the rule
  as it was, a far end received every one of those a pod sent, and with
  it none. The options rule cost nothing that could be measured. In its
  namespace pamird sets `accept_source_route`, `accept_redirects` and
  `send_redirects` to 0 itself, for `all` and for `default`, before it
  makes any veth: a new namespace has the last of them on, and the
  kernel sends redirects where either says so (spike 40). It also turns
  forwarding on there (`net.ipv4.ip_forward`), once the table is loaded,
  since the netwall is a router between each pod's veth and `up`. A new
  namespace copies the machine's own IPv4 settings, forwarding among
  them, so pamird turns forwarding off when it makes the namespace.
- `opened` holds the operator's internal openings, each as a source
  with the address or prefix and the TCP port opened for it, checked
  before the drop. An opening in Pamir's config names who it is for:
  one operator pod, whose address is the source while it runs; a
  namespace's `internet` pods, operator pods among them, whose blocks
  are the sources; or every `internet` pod on the node, with the range
  as the source. The reverse-path check is what makes a pod's source
  address its own. So an
  internal mirror opened for yaac's proxy is opened for nothing else, a
  namespace's own `internet` pods least of all.
- `nodeaddrs` holds every IPv4 address the host has, a public one
  included, and is checked after `opened`, so a pod's packet to the host
  leaves the netwall only where an opening names that address and port for
  it. It holds each address with the subnet the host has it in, which an
  interface's address says as its prefix length and the kernel reports
  with the address. A private subnet is in `nonpublic` already. A
  public one is the host's neighbours all the same: on a rented
  server's shared subnet the machines beside it, its gateway and their
  management interfaces, which often trust what comes from the subnet,
  and that subnet's broadcast address. So they are dropped as the host
  is, and an operator opens the one a pod is to reach. Where a host is
  given a lone address and a gateway, as some clouds give, there is no
  subnet to read: its gateway shows only as a route on that link, and
  such routes' destinations are held with the address. For an address
  with a peer the prefix is the far end's. With the subnet held, a pod
  that had reached a neighbour and the gateway's own service reached
  neither, an opening let one pod through to one of them, and the
  internet still left by the gateway (spike 40). A host on a very large
  subnet loses all of it, so install says what will be blocked. It asks
  nothing: an operator who wants part of it reached opens that. It is what keeps a pod off the host, and it is in the netwall because
  the host's own table cannot do it alone: other tooling flushes that
  one, and a destination the host rewrites itself, a port Docker
  publishes say, is forwarded there and never meets its `input` rule.
  pamird reads the host's addresses when it starts and subscribes to
  their changes over netlink (`RTM_NEWADDR`, `RTM_DELADDR`), which costs
  nothing while none changes, adding or removing an entry on each. A
  dropped notification fails the socket's next read with `ENOBUFS`.
  pamird then discards whatever is still queued on the socket and reads
  all the addresses again: a notification queued before the loss and
  applied after the re-read would undo it (spike 11).
- The netwall's `forward` drops by default, so what no rule names does not
  pass: one pod to another, and anything the host or the internet would
  open into a pod.
- **IPv6 is dropped by a rule of its own.** The table is of the `inet`
  family, which sees both protocols, and its last rule accepts by
  transport protocol, which matches IPv6's TCP and UDP as it does
  IPv4's. The drops ahead of it are of IPv4 addresses and pass an IPv6
  packet by. So the chain's first rule drops IPv6, and pamird sets
  `net.ipv6.conf.all.disable_ipv6` and `default.disable_ipv6` to 1 in
  the netwall's namespace before it makes any veth, with the settings
  above. Without either, a new namespace forwards no IPv6 and the netwall
  has no IPv6 route, and that was all that kept it in: with forwarding
  turned on there, a pod's IPv6 connection crossed the netwall and was
  answered, and with the rule or the setting none did (spike 42).
- The host's `input` rule is a second layer for the same. It refuses a
  pod whatever the host itself answers, whichever address is dialed, its
  resolver included, so a pod's DNS is Pamir's to carry (below), and it
  covers an address the host gains while pamird is down, which
  the set learns only when that is back. Ahead of the drop it accepts
  what an opening names, from a copy of `opened` pamird keeps
  beside the netwall's, so an opening for a host address reaches a service
  the host answers itself as it reaches one the host forwards. A wrong
  copy admits nothing, since a packet meets the netwall's first, and the
  accept ends only Pamir's chain, so the host's own firewall still
  decides.
- The kernel follows each connection of an `internet` pod in a table of
  a fixed size, in the netwall's namespace and again in the host's for the
  masquerade, which the host's own connections share, and drops new ones
  when it is full. pamird warns when it starts if the host's holds fewer
  than 262,144 entries (`net.netfilter.nf_conntrack_max`), the kernel's
  usual size on a machine of 4 GB or more and what Kubernetes' own proxy
  sets on one of eight cores. It changes nothing there, and limits no
  pod's share: one `internet` pod can fill the table and cost every
  other pod, and the host, their new connections. So `internet` is for
  pods trusted that far, and a namespace of pods no one trusts is
  allowed it only with that accepted.
- The host forwards between `pamir0` and its uplink, so pamird
  turns on `net.ipv4.ip_forward` when it starts, as Docker does, and adds
  the route for the range. A firewall whose forward policy drops (ufw's,
  Docker's) must let `pamir0`'s traffic through. Install warns of each
  other table's chain that hooks forwarding with a policy of drop, and
  names that firewall's own command where it knows it: it cannot tell
  from another's rules whether they drop `pamir0`'s traffic, and rules
  loaded through the older iptables are not in nftables at all.
  Install refuses a host that already has an interface named `pamir0`
  that pamird did not make.
- **The way back to a pod is in the host's main routing table, and
  pamird sees that it is the one consulted.** A host that sends its own
  traffic through a tailnet's exit node has a rule putting that
  tailnet's table ahead of the main one, with a route there for
  everything. The host's reply to a pod then goes into the tunnel, and
  every pod's connections stop. So pamird adds one rule of its own,
  that what is addressed to the pods' range is looked up in the main
  table, at priority 1,000, ahead of what such software adds
  (Tailscale's begin at 5,210). With it the pods came back, and reached
  the internet through the exit node as the host does (spike 40).
  - It is for the way back alone. What a pod sends out is routed by
    where it is going, so it still follows the host's rules, a VPN's
    among them.
  - A network manager may remove a rule that is not its own. pamird
    follows the rules over netlink and puts its own back, as it does
    its table. Until it has, pods have no network and nothing is opened
    by its absence.
  - It makes the pods' range Pamir's in every table. A network the host
    reaches through a tunnel at those same addresses can then not be
    reached from the host, as it could not through the main table
    either. Install refuses a range it is given, or the default, where a
    route of the host's takes it, and a route may come later: pamird,
    reading every route as it does for `routed`, says when one covers
    part of the range, and the operator names another range.

  Not run: a real Tailscale, or the rule removed under pamird.
- That switch is the whole host's. One that had it off would now pass
  on a packet that a neighbour on one of its networks routes through it
  to another, a VPN's or a second card's, and between two networks the
  host is on the answer finds its way back. So where pamird is the one
  to turn forwarding on, the host's table also drops whatever is
  forwarded that neither came in by `pamir0` nor leaves by it, which is
  what the host did with all of it before. Docker's iptables rules do
  the same when Docker is the one to turn it on.
  - pamird records that forwarding was off the first time it starts, in
    its worker database. After that it finds the switch on, its own doing
    or the last boot's, and could not tell.
  - Where forwarding was already on, something else on the host relies
    on it, and Pamir adds no rule.
  - Pamir's config may turn the rule off, for a host that comes to need
    forwarding afterwards, a Docker installed later or the machine made
    a tailnet's exit node say, as Docker's own `ip-forward-no-drop`
    does. Until it is turned off the rule drops what such a host
    forwards for others. A drop in one table is final whatever
    another accepts, so nothing else on the host can let its own
    traffic past the rule.
  - The rule is in the table other tooling flushes, so a flush lets the
    host forward between its other networks until pamird has reloaded
    the table ("What is left on the host"). No pod's wall rests on it.

**An `internet` pod's DNS is the host's, carried by Pamir.** The
resolver a host uses is often one the netwall drops: a router's or a cloud
network's private address, a company's server, or a stub on the host's
own loopback. A public one is often blocked, and knows none of the names
a proxy must resolve for an internal mirror or a tailnet. So the relay
serves a socket in the netwall's namespace, on port 53 of the range's
first address, which no pod is given and which pamird binds for it
("Three programs"), and Pamir writes that address into each `internet`
pod's `resolv.conf`. It sends each query on to whatever the host's own
`resolv.conf` names and returns the answer unread, so a pod's names
follow the host's when a VPN connects or the network changes. It reads
that file when it starts and when it changes, and not for a query: it
watches (inotify) the directory the file is in and the directory of each
link on the way to what it names, since the file is most often a link,
sometimes to another, and is replaced by a rename. A pod's queries are
capped in rate. An answer that names a private address opens nothing:
the netwall still drops what is sent there unless an opening covers it.

**The relay passes on only a plain lookup.** The host's resolver is a
service the netwall would keep a pod from, and it takes what the relay
sends as the host's own. So the relay reads each query's header and
question, and passes on a standard query for one name, in the internet
class, and nothing else:

- none in another class, which a resolver answers about itself: its
  software, its version and the host it runs on (`version.bind`,
  `hostname.bind`);

- no update, notify or zone transfer, which an internal server may
  accept from the host's address, and which would change its records or
  copy them out;
- none that asks not to recurse, which a resolver answers from its cache
  alone, and so says what the host looked up lately. The relay sets that
  bit on every query;
- none for a name of one label or under `.local`, which a host's
  resolver may ask of every machine on its local network (LLMNR, mDNS)
  in place of a server, so that a pod would find the machines there by
  name.

What it does not pass on it answers itself, as refused.

**A namespace may name its own resolvers.** Through the host's resolver
an `internet` pod looks up whatever the host can, the internal names of
a company's network or a tailnet among them, and learns their addresses,
and how soon an answer comes says whether the host had it cached. A
question does not say whether its name is internal, so no filter ends
that. A namespace's section of Pamir's config may instead name the
resolvers its `internet` pods' queries go to, public ones say, operator
pods' with the rest, and those pods then learn nothing the host's
resolver knows. The relay carries their queries as it does any, from the
host's namespace and under the same rules. A namespace that names none
keeps the host's resolver, as yaac's does, whose proxy needs it for an
internal mirror or a tailnet.

**What is left on the host** is that table, in the namespace other
tooling flushes. pamird subscribes to nftables' change
events over netlink, as `nft monitor` does, which costs nothing while
nothing changes. Every message of a change names its table and that
table's family, and one more with neither ends each transaction. So
pamird reads to that end and acts only where a message of the
transaction named its own table: what other programs do to theirs, as
Docker does at every container's start, costs it the reading. A flush of
the whole ruleset deletes pamird's table with the rest, and so names it.
Three hundred changes to another table cost one action, for the one
change to Pamir's set among them, where acting on every one cost three
hundred and one and over a second of CPU (spike 36). Two changes send no
message at all, an element timing out of a set and a rule adding to one
as packets pass, so Pamir's tables use neither. pamird follows the
netwall's table the same way, on a socket in its namespace, though
nothing but root entering that namespace reaches it. Three things keep
pamird from loading a table over and over:

- **pamird knows its own changes by the ruleset's generation**, never by
  listing the table. Each committed transaction raises the generation by
  one, and the message that ends it carries the number. pamird reads the
  generation before and after each load it makes, and keeps the one at
  which it last knew the table to be its own. A load is its own where
  the generation rose by exactly its own transactions, or where as many
  transactions in its span named the table as it committed. A
  transaction that names its table later, outside the span of a load of
  pamird's own, came from elsewhere: pamird loads again, and reports the
  program once until the next load begins. A dropped event is not
  silent: the socket's next read fails with `ENOBUFS`, and pamird reads
  the generation then, loading again only if it has moved past its own.
  The socket's buffer is forced to 16 MiB, since a whole load of a large
  table put more events on it than the kernel's usual 213 KB, and a
  follower that lost its own load's events loaded without end. With the
  buffer, the follower's loads equalled the foreign transactions that
  named the table, through flushes, refused and killed loads, and
  Docker's churn, and none followed once those stopped (spike 47).
- **pamird does not go by who made a change.** An event names the
  process that made it, by the host's id for it. Where pamird runs in a
  process namespace of its own, as in the e2e tier, that is not the id
  it has for the `nft` it ran: one that was process 5 in a container
  was named as 3,721,569. Going by it there, pamird would take its own
  loads for another's.
- **A table that is undone as often as it is loaded is loaded more
  slowly.** Something that removes the table each time it appears would
  otherwise have pamird load it without end. A reload within ten
  seconds of the last waits first, twice as long each time up to a
  minute, and pamird reports the table as fought over, with the process
  the events name. Pods have no internet meanwhile, and the netwall
  stands. That wait is the one timer here, and runs only then.

Otherwise it
reads nothing on a timer: the netwall is what holds a pod in, and what
a missed change here would cost is a pod's internet. Until it has reloaded:

- `internet` pods lose the internet, since nothing masquerades them. The
  netwall is untouched, so a wipe costs the connection and no more.
- A pod still reaches nothing on the host that no opening names for it,
  since `nodeaddrs` is in the netwall, which is what it reaches with the
  table in place. The one address outside the set is a public one the
  host gained
  while pamird was down too, which lasts until that is back;
  systemd restarts it within seconds.
- The host forwards between its other networks, where the table's
  `forward` rule was what kept it from that.

Nothing of Pamir's would answer there in any case: its programs listen
only on unix sockets and, for the published ports below, on loopback,
and on the resolver's port inside the netwall's namespace, and the netwall
never passes `127.0.0.0/8`. A published port on another address
authenticates every request. Health and metrics are on socket files
under `/run/pamir`, root's and a group's, and on no port: a loopback
port answers every user of the host and any program that can be made to
fetch a URL, and the metrics name each pod and what it carries. What
each serves there is not designed ("Not planned, for now").

**There is no host mode.** A pod in the host's own namespace would reach
the host's loopback, where a local server treats a caller as its owner,
and would have no netwall. yaac needs none: the browser's port is one
the relay itself listens on, and node setup is an install step.

**netshim goes in every pod that carries a connection, and in no
other.** Pamir adds it, a small container from Pamir's own image, to a
pod that names an egress proxy, declares a listener or names an
upstream; a pod with none of these has no netshim and no socket
directory, and is reached only by exec, its logs and its mounts. Nothing
is added to a running pod: its egress proxy, sockets and upstreams are
fixed by the spec it starts with. netshim learns them from a file pamird
writes into the pod's directory under the socket root before netshim
starts: whether the pod has an egress proxy, each listener with its form
and a port's number, and each upstream with its shape and its files'
owner and mode, as records in the format netshim and the relay share
("The hop between netshim and the relay is a format of Pamir's own").
pamird writes it once, and never again into a directory a pod has since
run in. netshim reads it whole, at most 256 KiB, and refuses all of it
if any of it does not read: it binds nothing then and exits, and the
pod's start fails with what it printed. netshim is told what it runs
under in one argument of its container's spec, a fact and not a
runtime's name, as docs/plans/pamir-direct-runtimes.md asks of pamird's
own logic: that the pod's kernel is its own, which only a program inside
reaches, so netshim sets its own route and rules and grows its pipes. A
gVisor pod has it, and a runc pod does not. netshim keeps its names in a
file under every runtime, so one started again alone, under runc or in a
sandbox with no first container, has them back.

**pamird puts netshim's image into each namespace's store itself.** A
container's layer is prepared over a snapshot of its own containerd
namespace, so the image has to be in every one. A release ships it as
an archive beside the program. pamird writes it straight into a
namespace's containerd namespace when it makes the namespace, and
unpacks it then, by the path the plan has for an image root trusts ("An
image may be put straight into the store"). It does not push it through
the registry: pamird would then need the registry running to make a
namespace, where the three share only files, and it holds no key to
sign a token with. A pod's netshim names the image by digest, and no
call of the image API removes it.

**netshim is a pod's first container, started and waited for before any
of the caller's.** A workload then finds its network there at its first
instruction, under every runtime, with nothing of the caller's altered
and no container added to hold the pod: started ahead of netshim, a
workload's first dial failed every time, under gVisor and under runc,
and behind it got through every time (spikes 24 and 26). The wait is
short, and pamird does around it whatever needs no order ("A start
overlaps what it can"): a gVisor pod's workload was running 189 ms after
the start request at the median, and a runc pod's 144 with the host's
setup of its route and rule left out of the clock (spike 28).

**What a netshim's exit costs depends on the runtime.** Under gVisor the
first container is the sandbox, so a netshim that exits takes its pod
with it, and Pamir reports the pod as ended by netshim. That is the
price of netshim being first: a pod whose netshim is gone has no network
either way, but its programs are gone with it, and a netshim cannot be
replaced under a running pod. It is left so here, and
docs/plans/pamir-direct-runtimes.md ends it with a sandbox that has no
first container, in which a netshim is started again alone. Under runc nothing holds a pod but
Pamir, so a netshim that exits is started again alone, as the kubelet
restarts a sidecar and not its pod: after the wait a restarted pod
has, a second, doubling to a minute while it keeps failing,
and a second again once one has run for ten minutes, each restart an
event on the watch. Meanwhile the pod's dials are refused and deliveries
to it closed, and what netshim was carrying ends; the route and the rule
that send the pod's connections to netshim stay, and the new netshim
reads its list of names back. It removes the files of its upstreams
that the last one left, each a socket nothing listens on, and binds
each again as the relay names its pod, so a program watching for one
sees it go and come back, and never a file that refuses ("An upstream's
file is there while its socket is"). A path listener's file is its
program's, and is never removed.

**A pod can ask for transparent egress, delivered to an egress proxy.**
netshim then takes every TCP connection the pod's other containers make,
so they need no proxy settings, and hands each to Pamir's relay. It
answers their DNS queries itself, each name with an address of its own
from a reserved block, so the name travels with the connection. Any
other UDP goes nowhere. Nor does a connection to an IPv6 address, for
now: netshim sets no IPv6 route in the pod, so the dial fails at once as
unreachable, and no name leads to one. A connection or a lookup to
`127.0.0.0/8` is left alone, so a pod's programs reach one another on
loopback as they would with no netshim.

- **A lookup reaches netshim at any address.** pamird writes each of
  the caller's containers' `resolv.conf` with one line, `nameserver
  192.0.2.53`, an address of the block kept for documentation, which no
  server has and which every client the spikes tried took (spike 25).
  It has no `search` line: netshim gives an address to every name it is
  asked, so with one a program that asked for `db` would have its
  connection stamped `db.example.net`. A pod with no egress proxy is
  given no resolver.
- **A lookup over TCP is netshim's too.** A connection to port 53, at
  any address, is answered as a lookup over UDP is, and never reaches
  the egress proxy, so the made-up resolver never leaves the pod and a
  name is always given by netshim. netshim's answers are never cut
  short, so only a program set to ask over TCP does.

The relay delivers each connection to the egress proxy the pod's spec
names, a socket served by another pod of its namespace, stamped with:

- the pod's name, from where the connection arrived, never from netshim;
- the destination address and port, and the name it looked up when
  there is one.

That is one wire format: a PROXY protocol v2 header with the pod's name
and the looked-up name in TLVs, which is the header netd's relay writes
to the proxy today with the looked-up name added. Every stamp below is one, so a stock
proxy (Envoy, HAProxy) reads them. What netshim and the relay exchange
is not: that hop has a format of Pamir's own (below). Pamir decides
nothing about the connection: the egress proxy does, and it is the
caller's (for yaac, its proxy). Pamir may ship a small reference egress
proxy, a name allowlist and a splice, for tests and for other users. An
egress proxy's socket is a path (below), which nothing outside its pod
reaches but the relay's deliveries, so no shared secret is needed ("A
stamp holds between pods, not within one").

**The stamp's layout is part of Pamir's API**, since an egress proxy is
written against it. The standard's own address fields say only what the
standard means by them, and what is Pamir's travels in fields of its
own:

| Connection | Source | Destination | Pamir's fields |
|---|---|---|---|
| A pod's outbound connection, at its egress proxy | the placeholder | the address and port the program dialed | the calling pod's name, and the name it looked up when there was one |
| A published port off loopback, at the socket it leads to | the peer's address and port | the address and port it came in by | that it came by a published port |
| A published port on loopback | the placeholder | the address and port it came in by | that it came by a published port |
| A pod opening a socket through an upstream, another pod's or its namespace's own | the placeholder | the placeholder | the calling pod's name |

- **A field of its own type for each thing.** The types are in the
  range the format keeps for its users, and none is one a cloud's load
  balancer writes (`0xE0`, `0xEA`, `0xEE`): `0xE1` the calling pod's name,
  `0xE2` the looked-up name, `0xE3` a published port, `0xE4` the
  calling node (docs/plans/pamir-multi-node.md). A stamp's fields are in
  that order, so the pod's name is first wherever there is one and the
  looked-up name follows it. A stock proxy reads a
  field by its type and takes the first of a type it finds, so two
  things under one type with a byte to tell them apart, which is how
  the clouds lay theirs out, would hide the second: Envoy and HAProxy
  both read only the pod's name from a stamp that also carried the
  looked-up name that way, and each read every field once it had a type of its own
  (spike 33). The spike ran with the first two numbers the other way
  round, the looked-up name as `0xE1`, and since neither proxy treats any of the
  four as its own, which thing has which number changes nothing it
  showed. A receiver ignores a type it does not know, so more can be
  added.
- **A published port's field has no value.** That it is there is what
  it says. The destination gives the address and the port already, and
  the field is there so that a receiver need not take the lack of a
  pod's name for a published port: a stamp of some later kind that names
  no pod would else be taken for one, by a program that knows its owner
  by this. Both proxies took the empty field and told it from none
  (spike 33).
- **No namespace.** A receiver hears only pods of its own namespace, so
  a pod's name is enough, and a field that never varies is one a receiver
  could come to lean on.
- **No address from inside a pod.** The source is never the program's
  loopback address, which says nothing to a receiver.
- **A placeholder where there is no address, never none and never
  zero.** Every stamp has the IPv4 family and an address in each place.
  Envoy and HAProxy both close a connection whose header's family says
  no address, and Envoy one whose addresses are zero, and each reads
  Pamir's field once the addresses are real ones (spike 33). The
  placeholder is `192.0.0.8` with port 0, the address the internet keeps
  for a source that is none, which both proxies took in every stamp
  above and report as the client's. Envoy closes a connection for a
  zero source alone, beside a real destination. Loopback would do for
  the proxies too, and is not used because a receiver that trusts what
  comes from loopback would then trust every caller.
- **At most 1,024 bytes.** The relay writes no stamp longer, and the
  longest it can write is 350.

**The hop between netshim and the relay is a format of Pamir's own**,
shared by the two in one crate, with the code that carries a
connection, and no part of the stamp. Every
connection between them, either way, opens with one header: a version,
a kind, a length, and exactly that kind's fields, 264 bytes at most.
The control connection's messages are in the same framing ("The relay
makes the control connection"), and so is the file netshim reads at its
start ("netshim goes in every pod"), so netshim holds one parser, which
is no JSON's.

- **netshim opens its connections on one socket**, `egress.sock`, which
  the relay binds in the pod's directory for every pod with a netshim.
  Its header says which of two things the connection is: one a program
  dialed, for the pod's egress proxy, with the address and port and the
  name it looked up; or one through an upstream, with the upstream's
  name, and the pod's where the program chose a pod's file in a
  directory. The calling pod is never in it: the relay knows that by the
  socket.
- **The relay opens its connections on `ingress.sock`**, which netshim
  binds. Its header names the listener a delivery is for, or
  says that the connection is the control connection. A path listener's
  stamp follows the header as the first of the bytes netshim moves, so
  netshim passes it on unread, and the relay parses no stamp anywhere.
- **The format has a version, which a pod's message names.** A netshim
  speaks one version for its pod's life, and the relay speaks every
  version a running pod's netshim has. On a connection the relay opens
  it has heard nothing from that netshim, so pamird records the version
  with the pod and puts it into the pod's message ("Three programs"). A
  pod whose netshim speaks a version the relay does not is answered as
  failed, and its start fails with that reason. netshim
  speaks the version its definitions file is written in, so the one
  number pamird writes reaches netshim and the relay alike.
- **A header that does not read closes its connection**, in the relay
  and in netshim, and neither answers it.

Not run: the spikes used PROXY protocol v2 on this hop, and lines of
JSON on the control connection.

**A stamp's name is what the pod looked up, not what the connection
says.** netshim gives each name a pod asks for an address of its own and
keeps the list, so a connection to that address is stamped with the
name, and an egress proxy can act on a protocol that never says one,
ssh's or a database's. A name is lowercase: labels joined by single
dots, each of 1 to 63 letters, digits, `-` and `_`, 253 bytes at most
with no dot at its end, the lengths being what a DNS query can carry.
Its last label is never a number, in decimal or as `0x` and hexadecimal
digits, so that no name is one a dialer would read as an IPv4 address
(`127.1`, `0x7f000001`), and it does not begin with `-`, so that no
program handed the name reads it as an option. netshim gives no address
to anything else and the relay closes a connection whose header carries
anything else, so an egress proxy's list never meets a capital, a space
or a slash. Two rules keep that name from misleading:

- **A request's own name comes first.** Where a connection carries a
  name of its own, TLS's server name or HTTP's `Host`, an egress proxy
  acts on that one in everything it decides, and refuses a connection
  whose stamp names another. A pod can look one name up and ask for a
  second, and an egress proxy that allowed by the one and chose a
  credential by the other would send a secret to the wrong place. The
  stamp decides alone only where the protocol carries no name.
- **An address keeps its name.** A program may keep an address long
  after it asked for it. So netshim keeps its list in the pod's
  directory under the socket root, under every runtime, where a
  restarted netshim reads it back and the relay reads nothing. The file
  is the names in the order they were given, a name to a line, so a
  name's line is its address, and it is only ever appended to: a new
  name's line is written before its answer is sent. Under gVisor a
  netshim's exit ends its pod today, so nothing reads the file back
  there yet, and keeping it costs little: an append is one system call
  for each new name, about 26 µs of the host's CPU under gVisor, and
  reading 131,072 names back takes about 0.2 s, most of it checking each
  name. The file is the host's memory under `/run`, and not the pod's.
  The addresses come from
  `240.0.0.0/8`, leaving its first for the pod's own under runc, in the
  block the internet keeps reserved, which no destination a program
  means to reach is in, and which Istio gives its made-up addresses from
  too. Once a name has an address it keeps it for the pod's life, and
  no other name is ever given it, so a stamp never names a host its pod
  did not look up at that address.
- **A pod's names are capped, and at the cap a new name is
  refused.** netshim keeps at most 131,072 names for a pod. The cap is
  what bounds its memory, which is the pod's, and its file: about 40 MB
  with short names and 100 MB with the longest, and a file of 4 to 33 MB
  (spike 25). What a caller and its users need to know of it:
  - A name the pod has looked up before goes on resolving, and its
    connections go on working. Only a name the pod has never asked for
    is refused, with a server failure, as a resolver that is down
    gives: at once, and as a failure that may pass. A question for
    another type than an IPv4 address is answered with no records, and
    a name netshim gives no address to with no such name. Neither
    counts as a refusal.
  - Nothing gives an address back. The count falls only when the pod
    ends, so a pod at its cap stays there until it is started again.
  - netshim logs the first refusal and tells the relay how many it
    has refused since it last said, over the control connection. The
    relay adds them up for each pod with its metrics, so an operator
    sees a pod at its cap without reading its log, and a pod that asks
    for names without end sends no faster than the relay reads.
  - Pamir's config may raise the cap, to the millions: the block holds
    16.7 million addresses, and what a higher cap costs is the pod's
    memory, 280 to 790 MB at a million as the spike kept them.

  A dev sandbox looks up hundreds of names, or a few thousand; a pod
  that crawls the web is the kind that reaches the cap. Giving the least
  recently used name's address to a new one, as Xray and Clash do, would
  let the cap never bind, at the price of the one way a stamp could name
  the wrong host: a program that kept an address past its reuse would
  reach another name's destination, with nothing to catch it where the
  protocol names none. It is left out until a pod needs it.

netshim is untrusted by position: whatever it writes only describes its
own pod's traffic. How it reaches the relay depends on the runtime, which
is why it is Pamir's and not the caller's: a host unix socket under gVisor
and runc, vsock under a micro-VM. A runc pod shares the host's kernel,
so the relay could open its sockets itself and spare it a netshim, but a
pod under gVisor or in a micro-VM has a kernel of its own that only a
program inside reaches. So every pod has a netshim, and there is one way
to carry a connection and not two. Under gVisor the runtime handler gives
no container `host-uds`, and Pamir grants it to netshim's container
alone, through runsc's per-container `dev.gvisor.flag.host-uds`: `all`,
since netshim connects to the relay's sockets and binds the
`ingress.sock` the relay delivers into, and its only host mount is the
pod's directory under the socket root. So no other container of a pod
reaches a host socket, whatever socket files its mounts hold, and none
creates one. Under gVisor netshim sets its own route and rules when it
starts, in its own process and not by running `ip` and `iptables`: a
program run in a sandbox costs about 11 ms, and five of them were most
of netshim's time to ready (spike 28). It sets the route over netlink,
and both rules by one socket option that takes the block of bytes
`iptables-legacy-restore` would send for them, set on an ordinary UDP
socket. gVisor took the block and redirected by it, and the two took
about 2 ms. For that its container holds `CAP_NET_ADMIN`,
and neither `CAP_NET_RAW` nor runsc's `net-raw`, which would be the
whole sandbox's, from gVisor 20261123.2. An older gVisor takes the
rules only through a raw socket, and netshim says so and exits ("What a
host must have"). Under runc Pamir installs netshim's loopback route and NAT
rule from the host before the pod starts, over netlink ("pamird runs
`nft` for what is rare"), so there netshim needs no
`CAP_NET_ADMIN`. The kernel needs one thing gVisor's network stack does
not: an address from the reserved block on loopback, named as the default
route's source, without which a connection to any other address hangs.

**A listener names its callers.** Each of a pod's listeners lists
who may open it, and the relay checks the list before it connects. An
entry names a kind of pod, operator or tenant, and then which pods of
that kind: one by its name, or every one that carries a set of labels. So
an entry has one of four shapes. The relay tells the kind by how the pod
was made, not by anything the pod says of itself:

- **operator pods, by name or by label.** No tenant pod can be one,
  whatever its name or its labels: only root makes an operator pod, and
  so only root writes its labels.
- **tenant pods, by name or by label.** Whoever holds the management
  socket writes a tenant pod's name and labels, so such an entry admits
  any pod that holder chooses to start, and is for sockets meant for
  them: an egress proxy's, which yaac's proxy opens to every sandbox.

The relay matches a label entry against the labels in the calling pod's
own file, and a pod is admitted where it carries every label of the
entry. A listener that means to admit both kinds has an entry for each.

- **An entry by label is a rule, and not the pods it admits.** A
  listener that every pod of a kind may open has one entry however many
  pods there are, and with an upstream to every socket of a name ("An
  upstream leads to one socket, or to every socket of a name") a pod
  that opens every other and is opened by every other has a file for
  the relay of well under a kilobyte, among a hundred pods or ten
  thousand. No file lists the pods of a label: who carries one is in
  each pod's own file, once.
- **What bounds such a mesh is what the relay carries.** Every pair
  holding a connection open at once meets the cap on every connection
  at 548 pods ("The relay caps what it carries"), an upstream to every
  socket of a name costs netshim a descriptor for each pod it leads to,
  and a pod's start costs the relay a message to each caller of its
  sockets. A mesh in which each pod may open any other, and holds only
  the connections it is using, meets none of them.

yaac's site router may open a release's site socket, by its name, and no
other pod may, and yaac's server a workspace's `stream` socket the same
way. Nothing reaches a socket but a pod on its list, a namespace's
manager included. So a taken management socket reaches no socket an
operator pod keeps for another operator pod, such as the one the router
serves the tailnet tunnel.

**Nothing a pod names leaves its namespace.** Its egress proxy, each
upstream and each entry of a caller list resolve among the pods of the
pod's own namespace and nowhere else. A pod's name is unique only there,
and that is enough for a stamp: an egress proxy hears no pod of another
namespace, so an install's proxy never serves a test run's pod that
carries a workspace's name. `system` is a namespace like any other here:
its pods name only one another, so none serves another namespace's pods
through a socket. What one does for the whole machine it does with the
host paths and privilege its spec grants.

**Inside a pod, a socket is a file.** Each pod whose programs use one has
a directory of its own for them, which Pamir mounts at `/run/pod` in
netshim and in each container whose spec asks for it. It is apart from the
pod's directory under the socket root, which holds the relay's end of
every connection and which only netshim mounts; netshim joins the two.
Which containers mount it decides who reaches a socket there, and each
file has the owner and mode the pod's spec gives it, since netshim binds
as root and a program such as cloudflared runs as a user of its own.
netshim's container holds `CAP_CHOWN` and `CAP_DAC_OVERRIDE`, to give a
file its owner and to reach a listener's file whatever its mode, and
under gVisor `CAP_NET_ADMIN` for its rules, and no other. Each is that
container's alone, a capability being each container's own, and the
first two are in the set a caller's container has anyway.
Under runc it is a directory Pamir makes for the pod, under a micro-VM
one in the guest, and under gVisor a tmpfs in the sentry's memory that
its containers share, so the pod's own sockets exist only in its sentry
and nothing on the host can open them. Pamir asks for it with gVisor's
mount hints (a pod-wide `tmpfs`, mounted as `tmpfs` in each container,
whose source path is only a key and is never written). Its pages are the
pod's memory and count against its limit, so it is capped small, 16 MiB
unless Pamir's config says otherwise: a program that fills it gets
`ENOSPC`, where an uncapped one past the pod's limit would have the whole
pod OOM-killed. Empty, it costs nothing. It is owned by the pod's root,
netshim's user, and has the sticky bit (`1777`), as `/tmp` has: a program
of the pod may bind and remove its own files and no other user's, and
netshim may still remove the files it gave away. netshim binds its own sockets in a directory of its
own inside, `.netshim`, with mode `0700`, and renames each into place,
so no program swaps one before its mode and owner are set.

- **An upstream**, for a program reaching out of its pod: the pod names a
  socket (the router's `public`), netshim keeps a file for it
  (`/run/pod/public.sock`) while that socket is there, and carries each
  connection through the relay,
  which checks the far socket's caller list. cloudflared reaches the
  router this way, as the origin `unix:/run/pod/public.sock`. An upstream is
  never a loopback port. A port answers anything in the pod that can be
  made to dial it, such as a program fetching a URL someone else supplied,
  and no URL names a file. A program that can only dial TCP gets a
  forwarder from whoever writes its pod, not from Pamir.
- **A listener** is served in one of two forms.
  - As a **path**, the program binds a file in `/run/pod`, and each
    connection netshim delivers there opens with the relay's stamp,
    which names the caller: a pod, or the published port a connection
    came in by, with the peer's address when that port is off loopback.
    A program that acts on who is calling takes this form: an egress
    proxy, or yaac's proxy taking its feed from the server.
  - As a **port**, netshim dials a loopback port and delivers the bytes
    alone, for a program that can neither bind a file nor read a stamp,
    such as a release's web server. The relay names the listener and never
    the port, and netshim dials only a port its pod declared, so a relay
    taken over reaches no other. That program cannot tell a delivery
    from a dial made inside its own pod, so a port belongs only in a pod
    where nothing dials on anyone else's behalf. A sandbox is such a pod;
    yaac's proxy and server are not.

**A stamp holds between pods, not within one.** A pod's socket is
reached from outside the pod only through the relay, so between pods a
stamp is the relay's word and nothing else can write one: no sandbox can
pose to an egress proxy, to its manager or to another sandbox. Inside a
pod it is weaker. A path listener's file is in `/run/pod`, and a program
of the same pod that can open the file connects to it without the relay,
and writes whatever stamp it likes. Who can open the file is the pod's
own to arrange, by which of its containers mount `/run/pod` and by the
file's owner and mode, and no further: root in the pod opens any. So a
pod is one trust. A program that acts on a stamp shares its pod only
with what it would trust with the answer, or gives a stamped caller
nothing the pod's own programs should not have. yaac's proxy, server and
router share their pods with nothing else; streamd shares a sandbox with
the code it runs for, and gives its caller nothing beyond that sandbox.

**A path listener is ready when it is bound.** netshim watches `/run/pod`,
and when a program binds a listener's file there it tells the
relay, over the control connection the relay holds to it (below). Until then the
relay carries no connection to that socket and names the pod to no
caller of it, and when the file goes netshim tells the relay that too.
So a caller learns that a program is listening from the kernel's own
notice of a file, with nothing polled, nothing retried and nothing the
program must say: a file is the signal at both ends. A netshim reports
all that is bound whenever a control connection is made to it.

- A program that binds its file and listens a moment later is reported
  at the bind. Binding and listening back to back was never caught
  between the two in 1,000 tries, the way to the caller being
  milliseconds long, but a program that must never be reported early
  binds under another name, listens, and renames the file into place,
  which netshim sees as it sees a bind (spike 19).
- netshim does that itself for every file it offers a caller: it
  binds under another name with no permission, gives the file its mode
  and its owner, listens, and renames. A file made by binding
  in place was caught before it listened in a few tries of a thousand.
  So a caller's watch is for a file moved into place.
- It says a program began to serve, not that it still does: a program
  that dies leaves its file, its pod stays named to callers, and a
  connection to it is closed.
- A pod stays named while its netshim is away. The relay keeps a pod's
  last report until the pod's netshim reports again or the pod goes, so
  a netshim that restarts takes no file from any caller.
- A port has no such notice. Nothing tells netshim that a program has
  begun to listen on one, short of trying it, so a port listener is taken
  as there from its pod's start, and a caller that must know asks the
  program some way of its own.
- From a program's bind to a caller's watch reporting its file took
  3 to 5 ms under gVisor and under 1 ms under runc, and 5 to 7 ms and
  2 to 3 ms with 500 pods (spike 19).

**An upstream leads to one socket, or to every socket of a name.** One of
the first kind names a pod's socket (the router's `public`) or one of its
namespace's own (the management API, the registry), and the program just
connects. One of the second kind names only a listener (`site`), and
leads to that listener in whichever pods of its namespace declare one
of the name and list this pod as a caller. It is a directory, not a file: netshim keeps one
socket file in it for each such pod, `/run/pod/site/<pod>.sock`, and the
program picks a pod by which file it opens, so it speaks nothing of
Pamir's. Every file in it has the one owner, group, and mode the
upstream is given, and the directory has that owner and group, to be
listed and entered by whoever may open the files and changed by none
but netshim: files of `0660` give it `0550`. Root in a container that
mounts `/run/pod` passes that, as it passes a file's mode. netshim
learns the pods over a control connection, on which
it also reports the pod's own path listeners as they are bound. The relay
sends each upstream's whole list of pods when the connection is made and
after that only each pod added or removed. A whole list is its pods a
message each, between one that begins it and one that ends it, at which
netshim removes any file the list did not name, so no message grows
with the namespace. A pod's start then costs the
relay one short message to each caller of its sockets, however many
pods the namespace has, and netshim binds or removes one file and
sleeps between (in spike 8, which sent whole lists to 20 pods, a file
appeared within 0.1 s of its pod). Polling a list file instead cost
3.6 ms of CPU a second in every pod, since under gVisor each read is a
trapped call and a watch inside the sandbox never sees a file the host
changes.

**An upstream's file is there while its socket is.** That holds for an
upstream to one pod's socket as for a directory of them. To the relay and
netshim the first is a list of one pod or of none, sent and kept current
over the control connection as a directory's is: netshim moves the file
into place when the relay names the pod, and removes it when the pod
goes. The relay names a pod once its socket is there, a path when it is
bound and a port from its pod's start ("A path listener is ready when it
is bound"). So a program that needs another pod's socket watches for its
own file and connects once, where it would else dial, wait and dial
again: a pod started ahead of the one it needs, a tunnel ahead of
its router, waits on the kernel's notice of a file and on no timer.

- A program that only connects is refused for want of the file, at
  once, where it was closed for want of a program listening, and retries as it
  would have.
- The file says what a directory's says and no more: that the socket's
  program began to serve.
- An upstream to one of the namespace's own sockets, the management API
  or the registry, is there from the pod's start. Those are pamird's
  and the registry's to serve, and no pod's to bind.

Not run: the spikes kept a directory's files this way (spikes 8, 14 and
19), and an upstream to one socket as a file that was always there.

**The relay makes the control connection, and netshim never dials for
it.** It is a connection into the pod's `ingress.sock`, as a delivery
is, with a header that says what it is. The relay dials it at two
moments, and at no other:

- **when the relay starts**, for every pod pamird's list names;
- **when a pod's `ingress.sock` is moved into place**, which the relay
  sees by a watch on the pod's directory (inotify, on the host). netshim
  binds the socket under another name, listens and renames, so the dial
  that follows always finds it listening. That is a pod's start, and
  under runc a netshim started again alone.

So whichever of the two started later, the connection is made, and
neither retries. A netshim whose relay has gone keeps its files and
waits to be dialed, on no timer: with the relay stopped for ten minutes
it made no system call, where one that dialed the relay itself, and
tried again every five seconds at most, made 949 (spike 45). A
restarted relay had every pod's control connection back 1 to 10 ms
after its start with 5 pods and 58 to 115 ms with 500, where a netshim
that retried took 0.95 to 4.65 s, as its wait had grown. No order of
the two starts left a pod without one in 4,000 trials, 400 of them
within a millisecond of each other, nor in 1,200 with real pods under
gVisor and runc. Four things go with it:

- **A relay that starts holds an upstream's list until its targets have
  reported.** A caller's connection is made before the pods it
  leads to have said what they have bound, and a list sent then is
  empty: the caller removed every file and bound them again, over 0.3
  to 1.0 s with 500 pods. So the relay sends a caller no list until
  every netshim it dialed at its start has reported, or 500 ms have
  passed. No file then went, and a connection through the caller was
  answered 62 to 94 ms after the relay's start (spike 45). It is one
  wait at the relay's start and no timer after.
- **A netshim with no control connection moves its socket into place
  again once it has taken what was waiting on it**, and read each one's
  header. That covers a dial that met a full queue and was refused,
  which the relay does not dial again, and a control connection that
  ended with both programs alive. The move is the relay's cue to dial,
  and it follows netshim's own work, not a clock. A netshim that holds
  a control connection never does it. The move comes only once the
  relay's end of the old connection has closed, and the relay puts its
  watch on the pod's directory before it closes that end, so no cue is
  made before the relay can see it: a relay made to look before it
  watched missed 110 of 500 (spike 45). Where netshim ends the
  connection itself, for framing that does not read, it closes its end
  for writing and waits for the relay's close. Not run.
- **A message that does not read is dropped where the next can be
  found, and the connection closed where it cannot.** Where the framing
  reads and a name in it does not, the reader drops that message and
  reads on, binding nothing for it. Where the framing itself does not
  read, the reader has lost its place, and closes the connection: the
  next begins with whole lists both ways. After such a close each side
  lets the connection be made once more, netshim by moving its socket
  into place again and the relay by dialing when it does. If that one
  ends the same way, netshim does not ask again and the relay stops
  watching that pod's directory, until the relay starts again or the
  pod's message changes, so a fault that every list sets off is no loop.
  Not run.
- **The relay watches a pod's directory only while it holds no control
  connection to that pod.** Otherwise a netshim renaming files without
  end kept the relay's thread nine tenths busy, from a gVisor pod, with
  the median round trip beside it unmoved and the 99th percentile at
  3.3 ms (spike 45). A netshim that also refuses the connection can
  still do it, as a pod can open connections without end, and is held
  as that is ("The relay caps what it carries"). Not run.

A netshim that has been dialed is sent each upstream's whole list again,
and removes any file the list no longer names. A connection to a file goes
to the relay naming that pod, and the relay delivers it when that pod
exists, has that listener and lists the caller, and closes it
otherwise: the list is netshim's convenience, and the relay's check is
the wall, so a netshim that names a pod off its list gains nothing.

The far socket's caller list is the check in both kinds, so the second
reaches nothing an upstream of the first kind to each pod would not. It is
for a pod whose spec only the admin socket changes and whose peers come
and go: which peers exist is then data Pamir keeps current, and which one
to use is data the pod reads, as everything that changes for an
operator pod is. yaac's router reaches every release through one such upstream,
each release a cluster whose endpoint is its file, and yaac's server
every workspace through another: each workspace declares a `stream`
listener as a path, with the server as its one caller, and the server
opens `/run/pod/stream/<pod>.sock`. The relay tells the caller's
netshim of a pod once the pod's socket is there: for a path, when the
pod's netshim reports it bound ("A path listener is ready when it is
bound"), and for a port, when the relay takes the pod. The
caller may watch its directory for the file: a watch reports it under
runc and under gVisor, where netshim makes the file inside the
caller's own sandbox (spike 14). So the server opens a workspace's
stream once, when its file appears, and the program is listening. Each
file is a socket netshim listens on, so such an upstream costs netshim
one descriptor for each pod it leads to, and the pod about 6 kB of its
memory under gVisor and 3.5 kB under runc. An upstream that leads to
10,000 pods is then about 61 MB of a gVisor pod's memory: 10,000
listening files were bound in 0.3 to 0.4 s, and a connection to one was
as quick as with ten. More than 10,000 has not been run.

**On the host, a socket is a published port.** Pamir's config maps a
loopback port on a node (for yaac's, the control node) to a pod's
listener (`127.0.0.1:8790` to the server's `api`), or to a namespace's
registry, and the relay carries each connection. A registry is reached
this way because docker, BuildKit and containerd's own pull speak its
protocol to an address and a port, and cannot open a socket file. No
port leads to a management API: a loopback port answers every process
on the host, and a program there has `host.sock`. The browser, the `yaac` CLI and
`tailscale serve` use these, so no program on the host is handed a path
under the socket root. Only a port whose socket authenticates every
request, such as the server's token listener, may be published on another
address, which is IPv4 for now, as a stamp's are. A published port is
1,024 or above: the relay binds it as its
own user, which the kernel lets bind no lower (spike 27). A node's
settings may allow lower ones, and install then grants the relay's unit
`CAP_NET_BIND_SERVICE` too, which binds a low port and does nothing
else.

The socket root is root's directory, with the relay's group
(`pamir-relay`) and mode `0750`, which the relay only passes through. A
pod's directory there is owned by the pod's mapped root and its group
(host root's for a pod that runs unmapped), mode `0770`, since netshim
runs in the pod's user namespace and could not open a directory host root
owns. The relay is admitted by an access-control list on the directory,
with a default list for what is made in it, so the relay binds there and
opens the sockets netshim binds without overriding permissions. The
relay's group on the directory would not do: under gVisor a netshim
cannot make a file in a directory whose group is not in its pod's
mapping, and a socket it binds does not take the directory's group
(spike 12). The directory is mounted in its netshim alone, so nothing
but root and the relay on the host, and that pod, reaches the relay's
end of its sockets.

**The relay trusts no name in a pod's directory.** netshim can write
there and is untrusted by position, so a name in it may be a link to
anything on the host. The relay therefore:

- opens what it reads or connects to beneath a pod's directory by
  descriptor, following no link;
- checks that what it opened is a socket, and connects through the
  descriptor, never the path;
- removes a pod's directory entry by entry, by descriptor.

A connect by path would follow a link to any socket the relay's user may
open, a namespace's management API among them, which trusts what arrives
there; a removal by path would follow one to any file.

A published port is
reachable by every process on the host, whose user TCP does not report;
that is the trust the server's loopback owner already rests on, so on a
host with users who are not trusted, a port is published only if its
socket authenticates.

**A connection's header has 15 seconds to arrive.** The relay cannot
place a connection before it has read netshim's header, and one that has
sent none by then holds descriptors for nothing. So the relay closes it
after 15 seconds, which is what Envoy gives a listener's filters by
default (`listener_filters_timeout`), and closes at once one whose header
does not parse. netshim gives the relay's header the same 15 seconds on
each connection into `ingress.sock`, a control connection among them.
Each is one deadline for one connection, and gone when its header is
read.

**The relay takes connections as netshim does.** Three things netshim's
build found apply to the relay's own listening sockets:

- **A TCP port bound again after a restart needs `SO_REUSEADDR`.**
  netshim started again could not bind its port for dialed connections
  while the last run's connections were still closing, until it set the
  option. The relay binds its published ports again at every start, so
  each takes the option before its bind.
- **A failed `accept` is one of three things.** A failure of one
  connection alone is passed over: `ECONNABORTED`, `EINTR`, and the
  pending network errors that `accept(2)` says Linux gives the `accept`
  of a new TCP connection (`ENETDOWN`, `EPROTO`, `ENOPROTOOPT`,
  `EHOSTDOWN`, `ENONET`, `EHOSTUNREACH`, `EOPNOTSUPP`, `ENETUNREACH`). A
  process or a kernel short of descriptors, memory, or room (`EMFILE`,
  `ENFILE`, `ENOBUFS`, `ENOMEM`, `ENOSPC`) is waited out on the
  listener's own backoff, 100 ms doubling to 10 s, started again once an
  `accept` succeeds: the connection stays in the queue, tokio keeps the
  socket readable, and a try at once would spin. `ENOSPC` is a full
  epoll allowance, since tokio registers the socket an `accept` takes
  inside the `accept`. Anything else is the socket failing for good. So
  a timer runs only while a shortage lasts.
- **tokio's `accept` can lag the kernel's queue.** It makes no call until
  its own record says the socket is readable, and that record comes from
  the loop's last look at the kernel. A program that must know that
  nothing is waiting, as netshim must before it moves `ingress.sock`,
  asks the kernel itself with one `accept` that does not wait.

**The relay caps what it carries.** A connection costs it up to six
descriptors ("Language and footprint"), and its unit gives it 1,048,576,
the kernel's default ceiling for one process (`fs.nr_open`), which is
room for about 174,000 connections. It refuses below that, so that it
never meets the limit itself and no pod uses up what the others need. A
connection counts against whoever opened it, so a sandbox's egress is
the sandbox's and not its egress proxy's. The caps are defaults that
Pamir's config may change:

| Cap | Default |
|---|---|
| Every connection | 150,000 |
| Tenant pods' connections together | 128,000, which leaves the rest to operator pods and loopback published ports, so sandboxes never crowd out their manager |
| One tenant pod's | 1,024, which its namespace's limits may raise: Envoy's default for one upstream, and what a program that has not raised its own descriptor limit can hold |
| One published port's, off loopback | 4,096 |
| Pipes holding bytes | a quarter of the cap on every connection, 37,500, which is HAProxy's default for its own (`maxpipes`) |

A connection past a cap is closed at once and counted against its pod in
the relay's metrics. The cap on pipes closes nothing and stops nothing:
with that many holding bytes for slow receivers, the relay carries any
further transfer through a 16 KiB buffer of its own in place of a pipe,
as HAProxy does at its `maxpipes`, with a buffer of its size. That is
about half as fast, 1.0 GB/s against 1.9, and waits on no other
connection's receiver: with every pipe held by a transfer stuck behind
its receiver, small round trips still took 0.5 ms (spike 20). Reading
from no further sender at the cap would instead stall every connection
on the relay behind those receivers, the manager's among them (spike
13). The choice is made for each run of bytes as it arrives, so a long
transfer may pass through a pipe at one moment and the buffer at
another; what has gone into a pipe leaves by it, and order holds. The
cap is what bounds the relay's memory, since the kernel's own limit on
pipes exempts it ("Performance"): 2.3 GiB with every pipe full, about
23 kB for each transfer waiting past that, and about 450 MB of its own
at its caps, at the 3 kB a connection that spikes 5 and 13 measured.

**No descriptor limit is met before a cap.** netshim pays up to six
descriptors a connection as the relay does, so Pamir gives its container
1,048,576, soft and hard, in every pod. Every other container gets a
soft limit of 1,024 and a hard one of 524,288 unless its spec says
otherwise, which is systemd's default for a service: a program that uses
`select` is safe below 1,024, and one that needs more raises its own. A
pod that receives many pods' connections, an egress proxy above all,
asks for more in its spec. pamird runs under the same default and raises
its own soft limit when it starts. Install checks that `fs.nr_open` and
`fs.file-max` have not been lowered beneath what these take, and that
`net.core.somaxconn` is at least 4,096, which bounds the relay's queue
of connections it has not yet accepted.

**Every listener of netshim's takes the longest queue it can have**:
`ingress.sock`, each file of an upstream, and the TCP listener every
dialed connection of the pod crosses. That is 1,024 under gVisor and
4,096 under the kernel, which is what each made of -1 and of any larger
length. Under gVisor a connect to a unix listener whose
queue is full fails at once, where the kernel has one that may wait do
so, so a short queue is a refusal any program there sees. Under gVisor
the longer queue is most of what a listener costs, 6.1 kB against
3.1 kB at 128, which for an upstream to tens of thousands of pods is a
cost the operator who made it pays.

**The relay counts what it carries**, for each pod: connections, and
bytes each way, served with its metrics, beside the pipes it has in use
and how often the kernel gave it a small one ("Performance"). No
connection is an event on the
watch stream, which carries pods and nothing that comes and goes a
thousand times in one package install.

## Images

**containerd's image store is the store**, one containerd namespace per
Pamir namespace, so installs keep separate image records over shared
layer data. Pamir keeps no record of images beside containerd's.

**What becomes of a removed namespace's images is not decided.** The
containerd namespace goes by the Pamir namespace's name, and Pamir takes
up any that carries its label and that name. So a namespace made with
the name of a removed one would have the old one's images, which is
wrong where the name now belongs to someone else. This is to be settled
before the registry is built. The proposal is that Pamir removes a
namespace's images with it, and that the label carries the namespace's
id beside its name, so that what a removal left behind is refused and
not taken up.

**An image may be put straight into the store**, by a program that holds
containerd's socket, which is root's: a build whose daemon writes into
containerd, as yaac's install builds its own images. Two things make
that part of Pamir's API and not a way round it:

- A namespace's containerd namespace is named in its record on the admin
  socket, so such a program asks where to build and assumes nothing.
- An image record that appears there is that namespace's image like any
  pushed one, since containerd's records are the only ones: the image
  API lists, checks and removes it, a pod starts from it, the registry
  serves it to a node whose pods name it, and its size is the store's.

What the registry holds a pusher to, it cannot hold this path to: the
reserve, the size cap and a tag that never moves are the builder's own
to keep. So it is for builds root trusts, and everything else comes
through the registry. An image BuildKit built into the store was listed
with every blob it names, served to a second containerd that pulled and
ran it, and collected once its record was removed, with no label missing
that a push would have written (spike 18). Two things come with it. Such
an image is unpacked only if its builder does that. BuildKit's image
output does when asked (`unpack=true`), under the keys Pamir's own
unpack makes and with the label that keeps them, and a pod then starts
from it as built (spike 30). Without it the image waits, as a pushed one
does, for the image API to be asked or for a pod's start ("An image is
unpacked when its caller asks"). And a builder that writes into the
namespace keeps its own snapshots and cache there, in the store and
outside Pamir's records, until it prunes them.

**Pamir serves a registry over that store.** It speaks the OCI
distribution protocol (blob uploads, manifests, tags) on top of
containerd's content and image APIs, so nothing is kept twice: a pushed
blob is written into the content store, the registry checking its digest
as it lands ("The registry hashes what it is sent"), and pushing a
manifest creates the image record, after which
the image is on the machine and runs with no pull. A pull reads straight
from the store. It is small enough to pass the distribution spec's
conformance tests, and it is what lets another machine pull a pod's image
(docs/plans/pamir-multi-node.md).

**The registry has a socket of its own** in each namespace, beside the
management socket ("The API"). A management socket is the credential for
everything its namespace's limits allow, while the
registry faces callers no one trusts, each held to its token's scopes;
one socket for both would let a build reach the management calls, or
put a second authorization scheme on every one of them. The registry
speaks HTTP, as its protocol has it, and is no part of the gRPC API. A caller with the
management socket has no need of the registry, since the image API
answers whether an image is there.

**Every request carries a signed token, and the registry checks it
itself.** It follows the registry token-authentication spec Docker and
OCI registries use: a signed token (a JWT) listing repositories and the
actions allowed on each, pull or push, checked against the public keys the
namespace's config names. They are a set, each with an id, and a token
names the one that signed it (`kid`), which picks among that namespace's
keys and no others. So an issuer replaces its key with no token dying:
it adds the new key, signs with it, and takes the old one off once the
tokens that one signed have ended. Its issuer sets how long it lasts, no longer
than the work it is for and no shorter: a client is given its token once
and pushes at the end, so a build's must outlast the build. The caller issues
the tokens (for yaac, its server, with the scopes its grants carry
today), and whoever carries a request, yaac's proxy for a build, only
forwards it, so taking the carrier grants no repository it does not
already have a token for. Only a worker node's pull carries none, known
by the relay's stamp for the node it came from
(docs/plans/pamir-multi-node.md). The socket also admits only the
callers the config names, as a second wall.

The registry always challenges with `Basic`, never `Bearer`: docker,
podman and BuildKit then send the credentials stored for it, and yaac
stores the token as the password, so no client is sent to a token endpoint
and none is needed. It never redirects, not even a blob download, since it
serves every blob from the store. What it answers when it refuses, with the
spec's error body (`{"errors":[{"code": …, "message": …}]}`) naming the
repository and the action:

| Request | Status | Code |
|---|---|---|
| no credentials, or a token that fails its signature, algorithm, issuer, audience or times | `401`, with `WWW-Authenticate: Basic realm="pamir"` | `UNAUTHORIZED` |
| a valid token whose scopes do not cover it | `403` | `DENIED` |
| a manifest pushed under a tag that names another one | `403` | `DENIED` |
| a blob read through a repository it is not in | `404` | `BLOB_UNKNOWN` |
| a manifest that names a blob its repository does not hold and its token could not have brought | `400` | `MANIFEST_BLOB_UNKNOWN` |
| an upload whose bytes are not the digest it was pushed under | `400` | `DIGEST_INVALID` |
| a delete | `405` | `UNSUPPORTED` |
| the catalog of every repository | `403` | `DENIED` |
| a push over its size cap, where the namespace sets one | `413`, or `400` for a declared size over it | `SIZE_INVALID` |
| a push while the store is below its reserve, or one that would pass a quota | `507` | `DENIED` |

A caller missing from the socket's caller list gets no answer at all: the
relay refuses its connection first.

**The registry reads what builds send, in a program that is root.** It
is a program of its own ("Three programs"), but it holds containerd's
socket. A
mistake there is root's, and the likeliest is a wrong decision, a token
taken that should not be or a check made on one repository's name and a
write on another's, which no separate process would contain. So the care
goes where those are made:

- tokens are checked by a library in wide use, with the one signature
  algorithm fixed in the registry and never read from the token;
- a token may be signed by a post-quantum scheme, ML-DSA (FIPS 204), or
  a hybrid of it with a classical one, and not SLH-DSA, whose signatures
  run to 50 KB. A namespace's key may be 8 KiB, which holds ML-DSA-87's
  public key as PEM, about 3.6 KB, or a hybrid's, and the registry takes
  a request's headers up to 32 KiB, since such a token is about 11 KB
  once it is the password of `Basic` credentials;
- a repository's name is parsed once, and the checked value is the one
  the store is given;
- a blob is in a repository by the registry's own hash of its bytes,
  never by containerd's answer ("The registry hashes what it is sent");
- every header, manifest and declared size has a hard limit, and a
  request that fails is that request's failure, not the program's;
- the request and manifest parsers are fuzzed, and the distribution
  spec's conformance tests run in the suite.

**A blob is served only through a repository it is in.** A token names
repositories, and containerd's content store has none: it is one pool of
blobs by digest. Left at that, a token for any repository would read any
blob of the namespace whose digest its holder had learned, another
project's layers among them. So the registry keeps which repositories a
blob is in. It is in one when:

- it was uploaded through that repository;
- a manifest there names it;
- it was mounted there from a repository it is in, by a caller whose
  token may pull from that one too.

**A pusher is told of a blob it could have brought itself.** A token
that may push to a repository, and may pull some repository of the
namespace that holds a blob, is answered 200 when it asks whether the
blob is there (`HEAD /v2/<repository>/blobs/<digest>`), so it sends
nothing. The token could have read the blob and uploaded it there
itself, and a 200 tells it of no blob it could not already read. The
question records nothing: a `HEAD` is a read, and what it answers
follows from the token and the store alone. The blob comes to be in the
repository when a manifest pushed there names it, which the registry
accepts by the same rule. A token without push on the repository gets
the plain answer for it.

Through any other repository the blob does not exist:

- a read of it is answered as a read of a blob the store does not hold,
  so nothing is learned of what other repositories hold;
- a manifest that names it is refused, unless its pusher's token could
  have brought the blob as above;
- a mount the token or the source does not allow falls back to an
  ordinary upload, as the protocol provides, and the caller sends the
  bytes. They are stored once, however many repositories hold them.

**The registry hashes what it is sent, and takes containerd's word for
no blob.** containerd's store answers by digest alone, and three of its
answers would each put a blob in a repository whose pusher never had
it:

- a writer opened with a digest its namespace already holds is refused
  as already there, with nothing written;
- a commit that names such a digest is answered the same way, before
  the bytes that came with it are checked against it;
- with containerd's usual setting (`content_sharing_policy =
  "shared"`), a writer opened with a digest that only another
  containerd namespace holds completes with no bytes sent, and the blob
  is then the asking namespace's too.

Taken as "the pusher brought this blob", any of them would give a
token that may push to one repository every blob on the machine whose
digest its holder had learned, and a digest is no secret: a manifest
and a build's log both print them. So:

- the registry computes the digest of an upload's bytes itself, as they
  arrive, and the upload is in its repository only where that digest is
  the one its pusher claimed. One that differs is refused
  (`DIGEST_INVALID`) and its bytes dropped;
- it opens every writer with no digest, so containerd makes a writer of
  its own for the bytes and has no blob to answer with in their place;
- it names the digest to containerd only at the commit, and only one it
  has computed. "Already there" then says that the bytes it hashed are
  stored, which is all it is taken for.

A pusher is still spared the bytes of a blob it could have brought, by
the rule above and by a mount, both of which the registry answers from
its own index and its token. Not run: spike 34's stand-in named the
digest at the commit and hashed nothing itself.

A build that pushes an image over its parent holds a pull scope for the
parent's repository, so the parent's layers are not sent again. BuildKit
asks for no mount from a fresh builder, and from a warm one names
whichever repository it last pushed a layer to, not the parent's (spike
1); what it always does is ask with `HEAD` first, which the rule above
answers. Docker, podman and crane send `mount=…&from=`, which the
registry honours on the same conditions. The link is no second store: a
manifest's references are the labels containerd's collector follows from
an image record, which the registry writes with every manifest it takes,
and an upload no manifest names yet is tied to its repository by the
lease that keeps it. That lease ends when the token the upload came with
does, so what a build uploaded and never named is containerd's to
collect, and no one has to remove it.

The registry answers whether a blob is in a repository from an index it
keeps in memory and nowhere else. It builds the index when it starts,
from the namespace's image records and the manifests they name, and
keeps it current from containerd's own events, since records change
behind it: pamird's image API removes them, and a build may write one
straight into the store. A blob uploaded or mounted that no manifest
names yet is in the index by its lease, which carries its repository as
a label. Nothing of the index is on disk to fall out of step with the
store, and a repository's quota is counted from it. At 2,000 records in
200 repositories it was built in 0.2 s and took 8 MB, a change another
program made reached it in 1 to 2 ms, and the check added nothing to a
download that could be measured. Three rules keep it right (spike 34):

- **It asks for events, proves the asking live, and then builds.**
  containerd answers a subscription only with its first event, so a
  registry that waited for the answer would sit with no index until
  something changed. Nor is asking first enough: containerd works on
  the calls it holds at the same time, and may read a listing before a
  subscription sent ahead of it is in place, so that a record made
  between the two is in neither. So the registry publishes an event of
  its own through containerd, a marker, and builds when an event has
  come back on its stream, the marker or any other, since an event on
  the stream was delivered to the subscription: what happens after is
  on the stream, and what happened before is in the build. A marker
  published before the subscription was in place is gone, so while no
  event has come back one is published again, after 100 ms and twice as
  long each time up to 5 seconds. Events that come during the build
  wait for it to end.
  containerd 2.4.1 carried such a marker, of a type it does not know,
  back to a subscriber. The gap itself, microseconds wide, has not
  been seen.
- **It builds again whenever its events' connection is made again.**
  containerd keeps no events for a subscriber that was away, and a
  record made in the gap came as none.
- **It drops a lease's blobs at the time it gave the lease to end.**
  containerd says nothing when a lease ends or when its collector takes
  what the lease held, so an index that waited to be told would count
  them for good. The registry wrote each lease's end itself.

An upload still being written has no digest, and is in no repository's
set: a quota counts it by the size it has reached, which containerd
lists for each upload.

**A tag never moves.** The registry refuses to point an existing tag at a
manifest with a different digest; removing the tag is the only way to
change it. Pushing the manifest a tag already points at succeeds, since it
changes nothing, so retries and pushes of an unchanged image work as with
any registry. A caller that would overwrite a tag (a build cache saved
under one name, say) saves each version under a tag of its own and
records which is current, as GitHub Actions' cache does with its
immutable entries.

The rule earns that cost three ways. A build finds its parent by tag, so
a parent's tag that could move would be a way to swap what is built on
it. An image's record is what keeps its digest in the store, so a tag
moved to a new digest would leave the old one to be collected while its
caller still starts pods from it. And whatever resolves a tag, now or
later, is safe without having to remember to use a digest. What the rule
does not stop is a build claiming a tag in its own repository before the
rightful push arrives, which goes no further than that repository.

**A pod names an image by digest**, so the image cannot change between
the caller's check and the start. Starting a pod never fetches
one. Pamir does not vet images; the caller chooses them, and containment
comes from the runtime and the mounts, not from which image runs.

**The API manages images**, so no pod needs containerd's socket. Within a
namespace: list images, check whether one is there, unpack one, and
remove one that no operator pod names.

**An image is unpacked when its caller asks.** An image arrives as
compressed archives, one a layer, and a container starts from
directories: unpacking writes each layer out as one, once for a machine,
and takes the longer the larger the image. yaac's server image, 412 MB
compressed and 1 GB unpacked, took 10 s, all of it one core of
containerd's writing files out a layer at a time, and a second build
that shared nine of its eleven layers 0.9 s (spike 30). Left to an
image's first pod, that is a start's wait. So the image API has a call for it, on a
management socket as on the admin socket, which returns when the image
can start a pod, and a caller makes it when a build is done and not when
a pod is wanted. It is refused while the store is below its reserve, as
a start's unpack is ("The store keeps a reserve of free space").

- A start that finds its image not unpacked unpacks it then, so the call
  only moves the wait and nothing depends on it.
- One unpack runs for an image at a time. A call or a start that arrives
  meanwhile waits for the one in flight, which pamird keeps count of
  itself: containerd either refuses the second or runs both, at twice
  the work.
- The compressed layers stay in the store beside what was unpacked from
  them, which took 2.4 times their room.
- A push unpacks nothing. A build also pushes what no pod will run, its
  cache above all, and only the caller knows which images it will start.
- How long it takes is mostly the image's files. The time is one core
  of containerd's making each file, about 38,000 of them for yaac's
  server image, and little of it is decompressing or syncing. An image
  whose layers are compressed with zstd unpacked in 7.9 to 8.7 s
  against 12.3 to 16.5 s for the same layers in gzip, since containerd
  decodes zstd on other cores beside the writing (spike 44). Which of
  the two a layer has is its builder's choice.

**Only the admin socket pulls from an outside registry.** A pull by
digest puts a stock image that nobody builds into a namespace's store,
Envoy for yaac's site router say. containerd makes the fetch, from the
host's own network and so past the netwall. A management socket that could
ask for one would have the host fetch from what the netwall keeps that
namespace's own `internet` pods from: the host's loopback, a cloud's
metadata address, a registry on an internal network. So the route is on
the admin socket and no other, as making an operator pod is. A
namespace's other images come through its registry, pushed by a build
that fetched what it needed through its egress proxy.

A pushed image is untrusted content when a sandboxed build made it. Pamir
checks only its digests and size; containerd's snapshotter unpacks it on
the host when its caller asks or a pod uses it, as a node unpacks an
untrusted image it pulls today.

Removing an image drops its record, and containerd reclaims any layer or
snapshot no record references, while its leases keep uploads in progress
and what a running pod uses. There is no separate registry storage to
collect.

**The store keeps a reserve of free space.** containerd's store is on
whatever filesystem the machine gives it, most often the host's own, and
Pamir counts on no other. So it holds back a reserve on that filesystem,
set in Pamir's config: 5 GB unless it says otherwise. Pamir asks
containerd where its content and its snapshots are kept, and assumes no
path. Where those are two filesystems (below), a push is checked against
the content's, an unpack against the snapshots' and a pull from outside
against both. Free is what a writer that is not root may still use, which
is what `df` shows an operator. While less than the
reserve is free:

- the registry refuses a push;
- the admin socket refuses a pull from an outside registry;
- no image is unpacked, so a pod whose image is not unpacked yet does not
  start. Pods already running are not touched.

The room comes back when images are removed, which is their caller's to
do through the image API. The reserve is checked as each of these begins
and as a push goes on, so the pushes of many builds cannot together take
the disk. It does not bound a layer that unpacks far larger than it
arrived, which is past the reserve before anything can stop it, as it is
for a node that unpacks an image no one vetted today. Pamir cannot stop
one part way: containerd writes a layer out whatever becomes of the call
that asked for it (spike 17).

**Whether the registry has to know where the snapshots are is to be
checked.** The registry API gives it the directory of containerd's
content and that of its snapshots. A push is checked against the
content's filesystem alone, and the registry does not unpack or pull
from outside, so it may have no use for the second. This is to be
settled when the registry is built: if nothing there reads the
snapshots' directory, the registry API drops it.

An operator who wants unpacking bounded gives containerd's snapshots a
filesystem of their own (the snapshotter's `root_path`, on ext4 or xfs),
and leaves containerd's own records and its content where they are. The
kernel is then the limit on every write there: a layer that does not fit
fails for lack of space and what it wrote is removed, a pod that fills
its writable layer is held by the same limit, and the host's own disk is
never the snapshots' to fill. With project quotas on, that filesystem
is also what holds each runc pod to its own root's size ("A pod's root
filesystem has a size"). A partition or a volume serves it best: as an
image file on the host's disk it carried reads and writes as fast, and
work that syncs every file at half the rate (spike 29). With containerd's records on the same
filesystem a full one is not clean: containerd cannot write the removal
down, the space stays taken and the next unpack fails until its
collector runs. A quota on the directory does not do instead, since
containerd is root and passes it (spike 17). After an unpack that fails
at a pod's start, Pamir removes the snapshot it was preparing and its
lease, which containerd leaves to the caller.

**A namespace's config may cap what its registry holds**, in three ways,
none of them set unless the config sets it, as a project's quota is
unlimited in Harbor until an administrator gives it one:

- **a size for one push**;
- **a quota for each repository**, which holds one project's builds to
  that project's room. It counts every blob the repository holds, an
  upload no manifest names yet among them, and a layer two repositories
  hold counts in each;
- **a total for the namespace**, which holds an install and a test run
  beside it to their own. A token's issuer may name as many repositories
  as it likes, so only this bounds a namespace as a whole.

A repository exists once something is pushed to it, and only a token can
name one, so a pusher no one trusts fills no more than the repositories
its token lists. The reserve stays the machine's own backstop under all
three.

## The pod runner

**containerd, through its own gRPC API.** It is the integration gVisor
documents and the one yaac's pods go through today. Pamir passes through
what the generic sandbox needs: the runtime handler, mounts
with propagation, cgroup limits, exec, each container's output, and exit
and OOM events. It creates
containers and tasks from an OCI spec it writes itself, so a pod's
containers join the network namespace Pamir pinned by its path; it pulls
an image from an outside registry through containerd's transfer service,
which fetches and unpacks on containerd's side; an image that is already
in the store, pushed or built, it unpacks itself (below), since the
transfer service does not unpack what the store holds; and its registry
streams pushed blobs into the
content store, each under a digest the registry computed. Pamir does not use
containerd's CRI service, which would call a CNI for every pod, put
everything in one containerd namespace and bring the kubelet's
conventions. A pod with no interface needs no CNI at all.

**One connection, a limit on a call, and three ways to fail.** pamird
and the registry each hold one connection to containerd's socket, made
at the first call and made again at the first call after it broke. The
client is generated in Pamir from containerd's own schema at the release
it is run on, and tests run against a fake that implements the services
the same schema generates ("Testing").

- **A call has two minutes**, where it reads or writes containerd's
  records or asks a shim for one step, which is what the kubelet gives
  the same calls. A call whose length is its work's has no limit:
  applying a layer, a pull, streaming a blob in or out, the stream of
  events. A small blob read whole, such as a manifest, is held to the
  limit. The limit is there to end a wait on a containerd that hangs
  without dying, which closes nothing.
- **A call that fails is one of three things**, and its caller decides
  what to do with each. containerd refused it, and the outcome is
  known. containerd was not there, and nothing was done. Or the
  connection broke, or the limit passed, with the call in flight: it
  may have been carried out, and its caller asks again by name, a
  thing made again that answers as already there having been made.
  Nothing between a caller and containerd retries a call.
- **Neither program waits for containerd to say it is ready.** pamird's
  admin socket, the netwall and the relay API need none of it. Calls
  that need containerd are answered as unavailable until it is there,
  and each program tries it again after 100 ms and twice as long each
  time up to 5 seconds, a timer that runs only while containerd is
  away.

Against containerd's API Pamir does nine things itself, the first three of
which containerd's Go client would have done for it:

- **A lease over what is being started.** A snapshot prepared for a
  container is held by a lease until the container that names it exists;
  otherwise containerd's collector can remove it in between. pamird keeps
  one lease in each containerd namespace for that, a lease being one
  namespace's, and takes a snapshot off it once its container
  exists: a lease made and deleted for each start cost the start 7.6 ms
  (spike 28).
- **An image is unpacked before its first pod.** An image has no
  snapshot a container can start from until something unpacks it,
  however it arrived: pushed, or built straight into the store, where
  BuildKit keeps what it built under keys of its own. So Pamir unpacks
  an image that has none, when the image API is asked to or at the first
  start that finds it so ("An image is unpacked when its caller asks"),
  layer by layer under a lease, and labels the image's config with the
  snapshot it made, which is what keeps the collector from removing the
  snapshot while the image is there (spike 18). Each unpack has snapshot
  keys and a lease of its own, and pamird deletes at its start every
  unpack lease it finds: one cut short by a restart then blocks none
  after it, and the collector removes the layer it left half made
  (spike 30).
- **A task goes before its container.** containerd's API deletes a
  container whose task still exists, and the task's state then outlives
  containerd's restarts, so Pamir deletes the container only once its
  task is gone.
- **A pod's memory limit is on a cgroup of the pod's**, and a pod past
  it is killed whole under either runtime. The limit is the pod's and
  not a container's: its spec names one, or its namespace's is filled
  in where the spec names none, an operator pod's as a tenant's, and
  a tenant pod may name none above its namespace's. A namespace sets
  none unless its config does.
  - Under gVisor the sandbox is one set of processes in one cgroup, the
    first container's, so the limit is on that container's spec, which
    is netshim's and Pamir's to write where a pod has one. runsc sets
    the cgroup from it. Nothing can hold one container of the pod to a
    share of its own.
  - Under runc each container has a cgroup of its own, so pamird makes
    one for the pod above them, puts the limit there, and has the kernel
    kill everything beneath it together when it is passed
    (`memory.oom.group`). Without that setting the kernel kills one
    process of the pod, the largest, and leaves the rest running with a
    part gone. What a spec asks to refuse a `fork` by is on the same
    cgroup ("A pod has no limit on its processes but its memory"). Not
    run: spike 23 put the limit on a container.
- **A pod's swap is bounded as its memory is**, on the same cgroup and
  by the same rule: its spec names how much swap it may use, or its
  namespace's is filled in where the spec names none, and a tenant pod
  may name none above its namespace's. The amount is of swap alone, and
  0 is no swap, where a root size of 0 is no limit. With neither a
  spec's nor a namespace's a pod may use all the machine has, and one
  pod can then crowd every other out of it. A caller that shares the
  machine's swap out among its pods names each pod's share, as yaac
  gives a workspace the share its memory request is of the machine's
  memory (docs/cluster-setup.md "Memory pressure"). A runtime's spec
  takes memory and swap as one sum, which Pamir writes from the two:
  runsc sets the cgroup from the spec's memory
  limit and swap, and a spec that gives swap equal to the limit gets
  `memory.swap.max` of zero. An OOM kill arrives as containerd's
  `/tasks/oom` event followed by the task's exit, for every container of
  a gVisor pod, whose sentry is its one process, and for the one
  container under runc where the limit was that container's (spike 23).
- **runsc's options** (`runtimeoptions.v1.Options`, its config file's
  path) go with every container on the runsc handler.
- **Container ids of its own.** runsc finds a container by any prefix of
  its id, so a pod `a` beside a pod `ab` would make `a` ambiguous. A
  container's id in containerd is a fixed-length hash of its namespace,
  pod, container name, the run's number, and how many times the
  container has been started in that run, and
  distinct ids of one length are never prefixes of one another. The
  caller's names go on the container as labels and in its spec's
  annotations, which is how Pamir maps containerd's events and lists back,
  and the hash appears in none of Pamir's API. A caller's names are then
  held to Pamir's rule alone ("Every name a caller chooses is a DNS
  label"), and not to containerd's for ids.
- **It reads containerd again whenever its events' connection is made
  again.** pamird learns that a container exited, or was killed for
  want of memory, from containerd's events, and containerd keeps none
  for a subscriber that was away: what happens while containerd
  restarts, or while the stream is broken, comes as no event (spike
  34). A pod's shim outlives containerd and still holds each
  container's state, so nothing is lost but the telling. So each time
  the stream is made, pamird asks for events, publishes an event of its
  own and lists its pods' tasks once that event has come back to it, so
  that the listing is read after the subscription is in place ("A blob
  is served only through a repository it is in"). It takes each one's
  state and exit status from the listing, as it does at its own start;
  events that come during the listing wait for it to end. An
  exit found that way is reported on the watch like any other. Whether
  it was a kill for want of memory the listing does not say, and pamird
  reads that from the pod's cgroup, which counts them. After the
  listing pamird removes what no record names, as it does at its own
  start ("What a start makes, something always unmakes"): a start that
  containerd's absence cut short could undo nothing there, and pamird
  does not start again when containerd does. It also asks containerd
  its version again, since the one that came back may be another
  ("What a host must have"). These are the rules the registry keeps
  for its index. Not run for pamird.
- **A runc pod's containers are held to a baseline that Pamir writes.**
  A runc pod's programs call the host's own kernel, and nothing between
  them narrows which of its calls they reach. A user mapping does not:
  it makes a pod's root nobody on the host, and that root can still
  make a user namespace of its own and hold every capability inside
  it, which is where a kernel exploit most often starts ("Each unit is
  confined to what its program does"). Kubernetes applies a filter
  where a pod asks for one, and Docker and podman always. So pamird
  writes into every runc container's spec, whatever the pod's own spec
  says:
  - **a system-call filter**, the default one Docker and containerd
    use: making a namespace, mounting, `bpf`, `io_uring` and loading a
    kernel module are refused to a container without the capability
    for each. The profile is Moby's `default.json`, kept in Pamir's
    repository as the data it is, with its conditions on a container's
    capabilities, the machine's architecture and the kernel's version.
    pamird works those out for the capabilities it gives the container
    and writes the result into the spec, and runc builds the filter, so
    Pamir links no filter library;
  - **no new privileges** (`no_new_privs`), so a setuid program in the
    image raises nothing;
  - **the usual masked and read-only paths**: `/proc/kcore`,
    `/proc/keys`, `/sys/firmware` and the rest of containerd's list
    hidden, and `/proc/sys` and its like read-only.

  An exec's process is held as its container is. Who may lift it:
  - **a tenant pod's spec cannot.** It has no field for any of the
    three, as it carries no annotations ("A namespace's pods are held
    to its limits"). A namespace whose pods need what the filter
    refuses, a CI pool's that run containers of their own say, runs
    them under gVisor;
  - **an operator pod's spec can**: it names the filter as
    off, or new privileges as allowed, and privilege lifts all three,
    as it does in Docker and under CRI. yaac's mountd is the one such
    pod.

  The profile is pinned to a release of Moby's, and Pamir's build fails
  where the copy differs from that release, so it changes only on
  purpose. An old one costs a program and not the wall: a call newer
  than the profile knows is answered as one the kernel does not have,
  which a newer C library may not expect. None of this is for a gVisor
  pod. Its programs call the sentry and never the host, runsc filters
  the sentry's own calls itself and ignores a spec's filter, and a
  workload there may use `sudo`, as yaac's workspaces do. Not run:
  spike 1's base spec had the second and third and no filter.

**A start overlaps what it can.** In a pod that carries connections two
things have an order: runsc creates no container in a sandbox before
netshim's task exists, and a caller's container starts only once netshim
is ready. Around those pamird does the rest at once (spike 28):

- it pins the pod's network namespace while netshim's snapshot is made;
- it makes the caller's containers' snapshots and container objects once
  netshim's are made. Beside netshim's they slowed it;
- it creates each caller's task as soon as netshim's task exists, before
  netshim has started, and the shim takes several at once;
- it starts each caller's container the moment netshim is ready, all of
  them at once. It learns that from the relay's status for the run,
  which says so once the relay has dialed the `ingress.sock` that
  netshim moved into place ("The relay makes the control connection"),
  so nothing is polled, and it reached pamird as soon as a watch on the
  socket itself had (spike 45).

A gVisor pod's workload was then running 189 ms after the start request
at the median, against 286 with the same steps one after another, and a
runc pod's 144 against 196. The runc figures leave out the host's setup
of the pod's route and rule, which the spike did by running programs,
in 35 ms, and which pamird does over netlink ("pamird runs `nft` for
what is rare"), not yet timed. What is left is a chain in which each step
needs the one before: the sandbox's creation, netshim's start and the
workload's own start, about 50 ms each, and netshim's setup, about 12.

**A start returns when the pod's containers are running, or with why
they are not, and its network has 30 seconds to be there.** Two things a
start waits on are another program's to do: the relay applying the pod,
and netshim being ready, and the relay's status for the run says each.
Both take milliseconds. A relay that is down takes as long as systemd
takes to start it again, which the 30 seconds are for, and a netshim
that hangs would otherwise hold a start for good. So the two share one
limit, counted from the start's first step. Past it the start fails,
saying which did not answer, with what it had made for the pod removed
("What a start makes, something always unmakes"). Where it is the relay,
the failure and a line in pamird's log say how far it came: it has not
dialed, it was built with another schema of the relay API, or it is
connected and has not ended its list. Nothing else would show the last,
since pamird sets no limit on the relay's answers. A pod with no netshim
waits only for the relay to say it is applied. A relay that came back 1,
5 and 20 seconds into a start, or was killed between the two answers,
wrote the status when it was back and the start went through about 0.1 s
after; one that stayed away 35 seconds failed the start at 30 (spike
45).

**A pod is tens of host threads, and one containerd shim.** An idle
gVisor pod of three containers holds about 57 host threads in 10
processes and 24 MB: the sentry and its stubs, a gofer for each
container, and one containerd shim for the pod, which runs in
containerd's own service (spike 23). So install sets `TasksMax=infinity`
on containerd's unit and pamird's, as Docker's does for its daemon. The
relay's and the registry's hold no pod's process, and are capped ("Each
unit is confined to what its program does"). A
hundred such pods is about 6,000 threads.

**A pod has no limit on its processes but its memory.** Under gVisor a
workload's processes are the sentry's own and each costs the pod's
memory, so a workload that makes them without end meets the pod's memory
limit, and the pod is killed for that. A pod with no memory limit, its
spec naming none and its namespace setting none, meets the machine's
memory in its place, and the kernel's killer then picks among everything
on the machine ("A pod's memory limit is on a cgroup of the pod's").

- **Memory stops a pod short of the host's count of threads.** That
  count is one for the machine (`kernel.threads-max`, one thread for
  each 128 KiB of RAM, about 8,200 for a GiB), root's programs meet it
  too, and
  with it reached nothing on the machine forks. A sleeping process in a
  gVisor pod costs two host threads and about 351 kB of the pod's
  memory, and a sleeping thread of a process costs none. So a pod has
  about 6,000 host threads for each GiB it may use, and one with the
  whole machine's memory, limited or not, reaches about 73% of the
  count: pods of 1 and 2 GiB were killed for memory at 5,038 and 12,038
  (spike 43). Swap is not in that. What a pod swaps out is no longer
  counted against its memory limit, and sleeping processes are what a
  kernel swaps first, so on a machine with much swap pods together may
  come nearer the count. Not run.
- **A limit on the host's count of the pod's processes does not do
  instead.** The sentry's own threads count against it, and a workload
  that passed one had its whole pod die, each container exiting 128,
  with no `fork` refused and no memory event to say why (spikes 26 and
  43). Set where no pod of 3 GiB or more would meet it before its
  memory limit, it would stop nothing that memory does not. So Pamir
  sets none on a gVisor pod.
- **A limit that refuses the `fork` is the spec's to ask for.** Under
  gVisor it is a container's limit on its user's processes
  (`RLIMIT_NPROC`, among the limits a spec gives a container): at it
  `fork` and a new thread fail with `EAGAIN`, for root too, and the pod
  carries on. It is counted for each user, so a root that changes user
  has a count for each, which makes it a stop for a program that runs
  away and not for one that means to. Under runc it is the pod's cgroup
  limit (`pids.max`), which refuses the same way. Pamir sets neither
  unless a spec does.
- **Under gVisor a process has at most 4,095 threads.** The sentry kills
  a process that makes one more, with status 137 and no memory event.
  The limit is its systrap platform's (spike 43).

A pod's containers share a shim by the annotation that puts them in one
sandbox (below). runc's shim shares on that alone. gVisor's shares only
where its own config for the machine says `grouping = true`, a file of
containerd's that every runsc shim on the machine reads and that the
config Pamir passes with each container does not reach, and safely only
from gVisor 20261123.2. An older gVisor does not ignore the setting.
Before 20261102.0 it shares the shim and then fails to delete a
container from it. From there to 20261123.1, in a shared shim, mounting
a container whose image has many layers can kill a running container's
wait and stop it: on 20261116.0 a container that should have been
running was found stopped in 5 of 12 checks, and on 20261123.2 in none
of 135 restarts (spike 38). The setting still decides it on that
release for containers made as Pamir makes them, one shim with it and
one a container without, whatever containerd now does for a pod of the
kubelet's. So Pamir's
install turns it on by default, and only where the machine's runsc is
that release or later; on an older one it leaves it off and says so. It
sets that one key in the file in effect, which is the one under `/run`
where there is one and the one under `/etc` otherwise, and keeps
whatever else the file holds. Every runsc shim on the machine reads the
file, so a pod some other program runs under gVisor through the same
containerd shares a shim too, as it would under runc; a container with
no sandbox annotation keeps a shim of its own. An operator may have
install leave it off. Without it a pod runs the same and costs a shim
for each container, about 4 MB and nine threads each (spike 23).

What CRI would give that Pamir does itself is grouping: gVisor's and
Kata's shims put a pod's containers in one sandbox or VM by reading
annotations CRI sets (`io.kubernetes.cri.container-type`,
`io.kubernetes.cri.sandbox-id`). Pamir sets them itself, on containers it
creates through containerd's plain API: the first is the sandbox, and
every other names it and starts in its sentry, sharing its loopback.
Stopping the first stops them all under gVisor, where the first
container is what keeps the sandbox alive, and runsc starts no container
in a sandbox whose first has not started. So in a pod that carries
connections the first is netshim ("netshim is a pod's first container"),
and the pod's own settings, its memory limit and its shared mounts, are
on netshim's spec, which is Pamir's to write. Two other ways of
putting netshim ahead of the workload were tried and not taken: holding
the first container's program until netshim is ready, which alters a
caller's container, and a container of Pamir's own that does nothing as
the first, which costs every pod about 5 MB (spike 24). Host sockets
stay netshim's alone with netshim first: the flag that grants them is
each container's own, held to by its gofer, and the first container's
does not become the sandbox's (spike 26). One thing does change with it:
the first container's `/proc` shows every process of the pod, so netshim
sees the caller's processes and they see neither it nor one another's.
Each spec's annotations also name its namespace, pod and container, which
is how a program reading the runtime's state finds a container ("Not
planned, for now": an exec that brings its own program). containerd's
sandbox API is no alternative, since gVisor's shim does not
implement it.

**Storage is host paths.** Pamir mounts directories of the machine into
pods, with the propagation a pod asks for, and runs no storage system of
its own: no classes, claims or volume drivers.

**A mount's propagation is none, from the host in, or both ways.** The
first two work under any runtime: a mount made on the host beneath the
directory afterwards appears in the pod, or does not. Both ways, where a
mount the pod makes appears on the host, takes a pod that makes its
mounts in the host's own kernel and is let to: under runc, with no user
mapping, and with privilege. A pod under gVisor or in a micro-VM mounts
in a kernel of its own, one without privilege cannot mount, and under a
user mapping the kernel turns every shared mount into one from the host
in. So Pamir accepts both ways only in a pod that is all three, which
only an operator pod can be, and refuses it in any other spec: a setting
taken and silently without effect is worse than one refused (spike 4).
yaac's mountd is the one such pod, for the directories it mounts
sandboxes' trees in.

**A pod may also ask for scratch**: a mount with a size and no host path,
which under gVisor is a tmpfs in the sentry, paged to a backing file on
disk so it can hold more than the pod's memory. Pamir writes the mount
hints for it, and keeps the backing file in a directory of its own for
the pod (`/var/lib/pamir/scratch/<namespace>/<pod>`), on a filesystem
that pages to disk, which no pod mounts and which goes with the pod. The
file holds the tmpfs's contents in clear, which is why it never lies
under a caller's host path, where another pod mounting the same directory
could read it. A namespace's limits may cap the size a tenant pod asks
for, and cap none unless its config says so. yaac's scratch and tmux
directories are scratch mounts.
For yaac on one machine every tier is a directory of the data dir on the
local disk, as on kind today: the server, an operator pod, gets its
server-local and global directories as host paths, mountd, another, binds
what each sandbox may see into its node-mounts directory, and a project
volume is a folder under `<dataDir>/volumes`, where a database is safe
because the disk is local.

**A pod's root filesystem has a size.** What a container writes outside
its mounts lands in its writable layer, on the disk containerd's
snapshots are on, which without a bound one pod can fill for the whole
machine. So a pod's spec may give each container's root a size, past
which a write fails and the pod carries on, where the kubelet's limit on
the same thing evicts the pod:

- The size is a container's, and each of a pod's containers is held to
  its own under both runtimes: three containers of 64 MB each wrote 64
  MB, and one full left the others as they were (spike 36). A total for
  a pod would be one project quota over all its snapshots, under either
  runtime, and is not offered: it takes the filesystem a runc pod's size
  takes, and a workload that filled it would leave netshim unable to
  write.
- A container has a size where its pod's spec names one, a tenant
  pod's or an operator pod's. Pamir sets no default. netshim, which is
  Pamir's and writes nothing to its root, is held to 16 MiB under gVisor
  whatever the pod's spec says.
- **A namespace's largest root is also what a container gets when its
  pod's spec names none**, an operator pod's as a tenant's. The limit
  caps what a tenant pod may name, and a cap that a spec passed by
  naming nothing would hold only the pods that asked. An operator pod's
  spec may name a larger size, as it may go past any limit, and
  one that names none is given the namespace's.
- **The limit is two: one for gVisor pods and one for runc pods.** What
  holds a size differs between them (below), and a node may be able to
  keep the one and not the other. Each is unset unless the namespace's
  config gives it, and may be given as 0, which says outright that such
  pods have none. With no size and no limit a container is bounded by
  the disk alone.
- **Under gVisor the sentry holds it.** runsc keeps a container's root
  writes in a file of the sentry's in that container's snapshot, and
  takes a size for it (`overlay2 = "root:self,size=…"`), which Pamir
  sets for the pod through an annotation it writes itself, as it writes
  netshim's `host-uds`. It needs nothing of the host, costs nothing
  measurable, and gives the space back when files are deleted inside
  (spike 29).
- **Under runc the host's filesystem holds it**, as it would for a
  micro-VM whose root is a directory of the host's: a project quota on
  the snapshot's upper and work directories, set before the container
  starts (0.1 to 0.25 ms) and cleared when it goes, under a project id
  from a counter pamird keeps in its worker database, so that an id is
  never given twice across a restart. The pod's own writes are held to it,
  whichever of its users makes them. That takes containerd's snapshots
  on a filesystem with project quotas on (the snapshotter's
  `root_path`, on xfs or ext4), which few hosts have by default: it is
  the filesystem an operator gives the snapshots to bound unpacking
  ("The store keeps a reserve of free space"), with quotas turned on.
  pamird finds out at its start by asking that filesystem for a
  project's quota, since xfs takes a project id with quotas off and
  enforces nothing.
- **Where a node cannot hold a pod to its size, the pod is refused.** On
  a node whose snapshots are on no such filesystem, that is every runc
  pod that names a size or is given one by its namespace: a limit taken
  and not kept is worse than a start refused. A runc pod with neither,
  and every gVisor pod, starts there as anywhere. So a namespace whose
  runc pods are to start on such a node gives their limit as 0 and keeps
  its gVisor pods', as yaac's does for its server, proxy and tunnels
  beside its workspaces. pamird says so when a namespace is made with a
  limit for runc pods that this node cannot keep.

Three things are outside it. A scratch mount and `/run/pod` have sizes
of their own. Under gVisor an image whose `/tmp` is empty gets one in
the sentry's memory, which the pod's memory limit bounds and its root's
size does not; a pod that wants `/tmp` on disk and bounded mounts
scratch there. And on ext4 the host's root passes a project quota, so
what containerd or pamird itself writes into a layer is not counted,
which xfs counts.

## Language and footprint

**Pamir is written in Rust**, pamird and netshim alike, with the names
every program reads in a crate of their own, and the wire protocol
between netshim and the relay, with the code that carries a connection,
in one crate both use. The footprint
matters on both sides of a node: netshim runs in every pod that carries a
connection, under gVisor, where each system call is trapped and costly,
and pamird runs on machines whose memory is for workspaces. A Go runtime
is never idle (a monitor thread, garbage collection, preemption by
signal) and keeps heap headroom for its collector; a single-threaded Rust
event loop makes no system call while nothing happens, and async tasks
cost far less than goroutines per connection. What Go would have given
most, the containerd client's pull and unpack helpers, containerd's
transfer service does on its own side, and the netwall is text loaded by
`nft`, so neither needs Go's libraries. yaac's own programs (mountd,
acpd) stay Go.

Spike 5 built the parts both ways. For pamird and the relay the
numbers favour Rust clearly:

| | Rust | Go |
|---|---|---|
| pamird, idle and subscribed to events | 5 MB, 1 thread | 17 MB, 5 threads |
| pamird binary | 3.5 MB | 17 MB |
| relay, idle | 1 MB | 2.8 MB |
| relay, carrying 1,000 connections | 3.8 MB | 27 MB, and 73 MB on a second round, kept after they close |
| one spliced stream through the relay and an egress proxy | 2.3 GB/s | 1.7 GB/s |

Kernel loopback carries the same stream at 2.8 GB/s, so with two extra
hops the relay is within a fifth of kernel routing. What the Rust relay
pays instead is descriptors: two sockets for a connection, and a pipe
each way while bytes wait in it ("Performance"), so its open-file limit
is six times the connections it may carry. With 1,000 idle connections
the pooled relay held 2,019 descriptors and one pipe, against 6,017 and
2,000 with a pipe each way held for a connection's life, at the same
3 kB of its own memory a connection (spike 13). What Rust
pays on pamird's side is code: talking to containerd without
its Go client takes about three times as much, the points under
"The pod runner" among it.

**One event loop, and a thread only where this plan names one.**
pamird, the relay and the registry each run tokio's
current-thread runtime, built by hand rather than by `#[tokio::main]`,
with the features `rt`, `net`, `time`, `io-util`, `sync`, `macros` and
`signal`, with `process` where pamird runs `nft`, and not `fs`. The
other threads are the relay's for what
containers print and one for each of pamird's two databases ("Pamir
keeps what each container prints", "Pods"). They talk to the loop over
channels and do their file work with `std::fs`. Under the lock a
thread's whole stack is resident from its start ("systemd's watchdog
ends a program that hangs"): 2 MiB at Rust's default. So each of these
threads is given 256 KiB, where the relay's file work used under
8 KiB and a database thread's commits, opens and rewrites on redb fit
in 96 KiB in a development build. tokio's blocking pool is capped at
two threads of 256 KiB (`max_blocking_threads`, `thread_stack_size`).
Without `fs`, only a host name looked up or a `spawn_blocking` reaches
it, and a stand-in that listened, ticked, took signals and wrote through
its thread under load never started one. Blocking work past the cap
waits its turn and completes. So the relay is at most four threads, the
registry three and pamird five, and spike 5's single thread for pamird
predates its databases'. A thread refused by `std::thread::spawn`, or
a `spawn_blocking` refused with no pool thread alive, panics and the
program aborts. So each thread is started with `Builder::spawn` at the
program's start, where a refusal fails the start (spike 46).

**glibc's malloc is held to a few arenas.** `pamir` runs on the host's
glibc, which gives each thread a heap of its own, an arena: 126 kB more
locked for each thread and 64 MiB counted against the memlock limit.
Under the lock an arena never gives back what it freed, since the kernel
refuses the call glibc gives it back with, so each arena's peak stays
locked for good. So each unit holds glibc to one arena for the event
loop and one for each job thread (`MALLOC_ARENA_MAX`, by
`Environment=`): four for pamird, whose two database threads take the
second and the third and whose worker role's thread that removes a
run's output takes the fourth, two for the relay, whose output thread
takes the second, and one for the registry, which has no job thread.
Past the limit glibc gives a thread the first arena it can lock,
beginning with the main heap, so with one too few a job thread would
share the loop's. A
thread of 256 KiB then locks 284 kB, against 400 kB, and the loop and
the relay's output thread never wait on each other's allocations, which
on one shared arena ran four to fourteen times slower when both
allocated at once (spike 46). Each database thread holds redb's cache
to 1 MiB a store, 2 MiB while a rewrite holds two, locked at the
largest it has been, and the state of every record is locked as well,
so pamird's figure grows with its records.

netshim is Rust as well. In Rust it measured 1.6 to 1.9 MB resident per
pod, about 2 MB less than yaac's Go netshim, which is 3 to 6.5% of what an
idle sandbox already holds, depending on the measure; neither wakes while
idle. That is the program's own memory. Its container adds more to an
idle gVisor pod than the program does: three host processes (two of the
sentry's stubs and a gofer), about 12 threads and 4.3 MB, with 4.7 MB
more counted in the pod's own memory, where the pod's containers share a
shim, and a shim's 4 MB and nine threads besides where they do not
(spikes 21 and 23). The saving alone would not decide it, but with pamird and
the relay in Rust it costs no second language, and netshim and the relay
then share the wire format's code. netshim runs its own loop, prints
its own lines, and watches its own directory, and links nothing of what
the three services share for their loop, systemd, and locked memory:
little of that is for netshim, and its size should not follow what the
services need.

## Where yaac's node programs live

netd's relay becomes Pamir's relay and yaac's netshim becomes Pamir's, so
both leave yaac, ported to Rust. The relay's core is
small and written for that: a package that imports nothing of yaac or
Kubernetes (`k8s/mountd/internal/sockets`; docs/workspace-egress.md "The
relay, and the rest of netd"). yaac's netshim already ships in an image of
its own rather than the workspace's.

The proxy stays yaac's: it is the egress proxy every sandbox names, an
operator pod with `internet`, and what it decides (allowlists,
credentials, git grants, the `yaac.internal` routes) is yaac's policy.

mountd, the arborist and the pressure kill stay yaac's,
as operator pods, so Pamir and yaac release separately. The server, the
site router and the tunnels are operator pods too, each with `restart:
always`, and the server starts only tenant pods.

## Performance

Carrying connections through sockets and an egress proxy does not by
itself keep TCP below what a kernel-routed container gets:

- **The relay splices every hop.** Once it has written or read a
  connection's header it moves the bytes between the two sockets with
  `splice`, never through its own memory: a pod's socket to its egress
  proxy's, the server to a workspace's stream socket, a published port
  to its pod, and an upstream's far end. That carries 2.3 GB/s where
  copying through small buffers carries under 1.
- **Pipes are pooled, in the relay and in netshim**, as HAProxy and Go's
  own socket copy pool theirs. A splice between two sockets passes
  through a pipe, and a connection holds one only while it has bytes in
  it: it takes an empty pipe from the pool when bytes arrive and returns
  it once they have passed through, keeping it longer only while a slow
  receiver leaves bytes waiting. So an idle connection holds two
  descriptors and no pipe, and opening one makes no pipe. A pool keeps
  one spare and closes any other that comes back; a connection that
  closes with bytes in its pipe has the pipe closed, not returned; and a
  netshim closes its spare when its last connection closes. A transfer
  whose sender has closed, and whose receiver then takes nothing for 60
  seconds, is closed, in the relay and in netshim: a receiver that
  neither reads nor closes would otherwise keep the pipe for good (spike
  13). The 60 seconds are one deadline, set when the sender closes and
  set again each time the receiver takes bytes, and nothing ticks
  meanwhile: the spike's netshim woke every second for each transfer
  that was held up, which is a poll for as long as one is (spike 45).
  The deadline is set on the kernel's notice that the sender has hung
  up, which arrives as an event of its own while the sender's bytes are
  still unread, under gVisor and under runc, for TCP, for a unix socket,
  and for a host's socket through the gofer.
  That is the wait Linux gives a connection half closed
  (`tcp_fin_timeout`). A connection with both ends open is never timed,
  however quiet. How a connection ends depends on what ended it, in the
  relay and in netshim alike. An end of file from one side closes the
  other side for writing and leaves the other direction carrying. A
  write that fails ends its own direction alone: the far end that would
  take no more may still have a reply on its way, and closing the whole
  connection then lost that reply in 107 of 1,000 (spike 19). A read
  that fails ends the whole connection at once: its far end is gone, a
  reset being what a unix socket gives when the other end closed with
  bytes unread, and a carrier that went on waiting for the other
  direction held its caller for good (spike 31). The two together lost
  no reply in 1,000 and left no call hanging in 59 restarts, where
  closing both on any error lost 31 to 144 replies in 1,000 (spike 41).
  They rest on a unix socket giving what was sent before its reset,
  which it did 4,000 times of 4,000. Loopback TCP gave it too, in the
  kernel and in gVisor's own stack, 1,000 times of 1,000 each way, read
  and spliced, and that is what netshim's own TCP sockets are: a
  program's dialed connection, and its dial of a port listener. TCP
  between machines may drop unread bytes at a reset, so the
  rule is to be checked again for connections between machines
  (docs/plans/pamir-multi-node.md). The relay caps the pipes it
  has holding bytes ("The relay caps what it carries"); a netshim's are
  its pod's memory, under gVisor and under runc alike (spike 16), and
  need no cap. Pooling costs no speed: one stream through the relay and
  an egress proxy carried 2.0 to 2.2 GB/s either way, and through
  netshim under gVisor 750 MB/s, where a netshim with 20 idle
  connections held one 1 MiB pipe in place of 40 (spike 13).
- **A bulk flow does not slow a small one on the same relay.** A stream
  of 16-byte round trips, as a terminal's keystrokes are, took 0.3 ms at
  the median and about 1 ms at the 99th percentile through the relay and
  an egress proxy while a bulk stream saturated the relay's one thread,
  as it did with the relay idle (spike 13).
- **netshim splices too.** After it writes a connection's header it
  moves the bytes both ways with `splice`, for egress, for
  `ingress.sock` and for upstreams. Under runc both of its sockets are
  kernel sockets, so with the relay and the egress proxy doing the same,
  a carried TCP connection never crosses user space after its header; a
  sockmap can drop even the pipe. Under gVisor the Sentry emulates
  `splice` over its own network stack, and what decides a stream's speed
  is how much moves per wakeup, since each is a trapped system call:
  netshim grows a pipe to 1 MiB when it makes it, which carries 730 MB/s
  where the default 64 KiB carries 450 (a copy through a buffer of the
  same size is 7 to 17% slower). A refusal to grow is no error, and the
  pipe is used as it is. Under runc netshim leaves a pipe at the
  kernel's size: a larger one moved no more there, 2.0 to 2.2 GB/s at
  64 KiB (spike 2), and a namespace's netshims share one allowance
  (below). Under a micro-VM it depends on vsock's splice support.
- **The kernel allows each user 64 MiB of pipes**, which is 1,024 of the
  default size, counts a pipe from when it is made whether or not it is
  in use, and past that gives a process without `CAP_SYS_RESOURCE` or
  `CAP_SYS_ADMIN` pipes of 8 KiB that it cannot grow and that splice a
  third slower (spike 10). Three things follow:
  - The relay's pipes are counted against `pamir-relay`, which no other
    program runs as, and `CAP_SYS_RESOURCE` exempts it (spike 10). With
    3,000 connections held by a relay that `CAP_SYS_ADMIN` exempted the
    same way, root with no capabilities was still given a full pipe
    (spike 12). Under root, with a
    pipe held for every connection, it would have used root's allowance
    up at about 512 connections, for every program of root's on the host
    that runs with its capabilities dropped.
  - Under gVisor a pod's pipes are the sentry's, netshim's and its
    workloads' alike, and the host counts none of them.
  - Under runc a pod's pipes are the kernel's, counted against the host
    user each program runs as, and a namespace's pods share one block.
    So all its netshims draw on one allowance and its workloads on
    another: about a thousand pipes each across the namespace, a pool's
    spare, a transfer in flight and a shell's pipeline all counting. A
    program inside a user mapping cannot be exempted. yaac's tenant
    pods are under gVisor; a namespace of many hundreds of runc pods
    needs a user range for each pod ("Not planned, for now").
- **UDP is not carried.** A pod that needs it and can be trusted with an
  interface uses `internet`, which is kernel forwarding behind the
  netwall.

The runtime's own cost (gVisor's network stack, vsock under a micro-VM) is
separate from all of this.

## What a host must have

Pamir runs on Linux alone, and asks more of a host than Linux. Every
spike ran on one machine: x86-64, Linux 7.0, Ubuntu 26.04, systemd 259,
containerd 2.4.1 and gVisor 20261005 to 20261123. Nothing older and
nothing else has been run, and a kernel's age cannot be tried in a
container, which shares its host's. Where a floor is given below it is
the release that first had the thing, from that project's own history,
and not a host Pamir has run on.

| A host has | Because | Which leaves out |
|---|---|---|
| Linux | namespaces, nftables, containerd and gVisor are Linux's | every other system. A Mac runs Pamir in a Linux VM (docs/plans/off-kubernetes.md) |
| systemd | it is the three programs' watchdog and starts each again when it dies ("Three programs"). A unit whose word stopped was ended and started again on every version tried, 239 to 259 (spike 39) | Alpine, Void, Devuan and a default Gentoo, which have none |
| A kernel of 5.19 or later, as far as is known | a host path bound by descriptor (`openat2`, 5.6; `open_tree` and `move_mount`, 5.2); an image's layers mounted id-mapped under overlayfs for a pod with a user mapping (5.19); the netwall's sets of an address, an address and a port (5.6); a runc pod's root size (`quotactl_fd`, 5.14) | the kernels Ubuntu 22.04 and RHEL 9 first shipped, 5.15 and 5.14, unless theirs carries the later work |
| cgroup v2 | a pod's memory limit with its swap, and the event when it is passed | a host still on the first hierarchy |
| containerd, run at 2.4 | its transfer service, the id-mapping of a snapshot by its labels, a lease's labels and its events. The schema Pamir's client is generated from is that release's | whatever older one a distribution packages, until it is tried. pamird asks containerd its version each time it finds it, and starts, unpacks and pulls nothing on one older than 2.4, saying which it found. A newer one it warns of and uses |
| runc, run at 1.5 | it joins a user namespace made for it, by its path, for a user-mapped runc pod | an older one, until it is tried |
| gVisor, 20261123.2 or later | one shim to a pod ("The pod runner"), and netshim setting its rules with `CAP_NET_ADMIN` alone ("netshim is untrusted by position") | a pod with an egress proxy, on an older one. An older one runs any other pod, with a shim to each container |
| `nft` on the host | pamird loads the netwall's tables and the host's by running it | the oldest `nft` that takes the tables as rendered, which is not known: the spikes ran 1.1.6 |
| containerd's snapshots on ext4, xfs or btrfs | overlayfs has to sit on it and id-map it. xfs or ext4 with project quotas on, for a runc pod's root size alone ("A pod's root filesystem has a size") | |
| Access-control lists on `/run` | the relay is let into each pod's socket directory by one | |
| A data directory on a mount with `nosuid` and `nodev` | "A namespace's pods are held to its limits". An install binds the directory onto itself to have one | |
| IPv4, and a private `/16` no route of the host's uses | an `internet` pod's addresses and the netwall's rules are IPv4's | `internet` on a host with IPv6 alone |
| Forwarding allowed for `pamir0` | an `internet` pod's way out. A firewall manager whose policy drops forwarded packets has to let it through, which install warns of where it can see it | |
| `fs.nr_open` and `fs.file-max` not lowered, `net.core.somaxconn` of 4,096 or more | the relay's and netshim's descriptors, and the relay's queue of connections | |
| `fs.inotify.max_user_instances` and `max_user_watches` not lowered beneath their defaults | pamird, the relay and the registry each learn of what changes by a watch. pamird holds one for each log followed, the relay and the registry one on `/run/pamir` for pamird's sockets, and the relay one for each pod it holds no control connection to. The instances are few: pamird holds one, the registry one and the relay two, the relay's counted against a user nothing else runs as. Install checks both | |
| root, for install and the admin socket | | |

What Pamir uses of systemd is its watchdog, its journal, which takes
what each program writes to standard error, and a unit's ordinary
things: a user, capabilities, limits on descriptors and locked memory,
starting a program again when it dies, and the settings that confine a
unit, which are not relied on. It binds no socket for Pamir and no
unit of Pamir's has to come early in a boot: pamird makes the
netwall's namespace and binds the resolver's sockets itself ("Three
programs"). A host without systemd would need a supervisor that
starts each program again, and a check of each program's liveness in
the watchdog's place. Neither is built.

Not looked at, and each may turn out to be a requirement. They stay
unknown until there is an e2e tier to run on such a host, which is what
answers each:

- **SELinux and AppArmor.** The spikes ran in a privileged container,
  where neither confines anything. What a host that enforces one makes
  of Pamir's sockets, its mounts under `/run/pamir` and a pod's own
  labels is not known. Until it is, a runc pod has no AppArmor profile
  of Pamir's, where CRI gives a container the runtime's own on a host
  that has AppArmor on. Most of what that profile refuses, the filter,
  the capabilities and the masked paths of Pamir's baseline already do
  ("The pod runner"), and having one means install loading a profile into
  the host's kernel.
- **arm64.** gVisor and containerd run there, and nothing of Pamir's
  has. A Mac's VM is one, under Lima or any other
  (docs/plans/off-kubernetes.md).
- **A kernel older than 7.0**, for the reason above: the floors in the
  table are read from history.
- **WSL 2**, whose kernel is Microsoft's build and whose systemd is a
  setting.

Several machines add the kernel's WireGuard (5.6) if the tunnel is what
they are joined by (docs/plans/pamir-multi-node.md).

## Testing

An in-memory fake of the API for unit tests, a fake of containerd served
inside the test's process for the tests of what calls containerd, and the
real programs on one machine for the e2e tier, pamird's control and
worker roles joined by the in-memory pipe and speaking the real
protocol. The relay and the registry are each faked for pamird's tests
by serving the API's generated service inside the test's process, and
their own tests are pamird, through the generated client. The fake of
containerd implements the services containerd's own schema generates, so
the compiler holds it to that schema, and each answer it imitates names
the file of containerd's source that gives it. The same tests run
against a real containerd when they are given its binary, and the system
tests, a tier of their own between these tests and the e2e tier, run
them against the pinned one, which is what holds the fake to the real
thing. The netwall's code that needs the kernel has system tests of its
own, each as root of a user namespace with network namespaces of its
own, made through `rootlesskit` as the containerd tests' are: `nft`
loads each rendered table, each netlink message has its effect, the
namespace is made and pinned, port 53 is bound, and each answer of the
kernel that a test without root reads from a recording is asked of the
kernel again and compared. No fake kernel stands beside them, since
nothing generates one to hold it to. How a program starts, reports
ready, answers the watchdog and stops has system tests under the user's
own systemd, which needs no root. What needs the limit on locked memory
lifted is the e2e tier's, since the root of a user namespace cannot lift
it. netshim's code that needs a kernel has system tests of the same
kind, and under gVisor too: runsc runs with no root under `rootlesskit`,
with network `none` and the capabilities its spec names, and a socket in
a host directory reaches into its sandbox and out of it. So netshim's
own route and rules, a dial redirected, a lookup answered, and a dial
handed to the relay's end in the test's process are shown under gVisor
as under the kernel. The system tests take the runsc release Pamir's
pods are for, fetched and checked as the pinned containerd is.

The e2e tier runs the three programs inside a privileged container of
their own that boots systemd, as kind's node does, since the three
run as its units under its watchdog, so a test run never loads or
wipes nftables tables on the developer's or CI machine. Almost
everything pamird touches is per network namespace (nftables tables,
interfaces, routes, `ip_forward`, the netwall's namespace beneath it), and
the rest (`/run/netns`, `/run/pamir`, the socket root, a containerd of
its own) is per mount namespace, so the container is a machine to it.
gVisor already runs inside kind's node containers. pamird therefore
always uses the namespaces it runs in, and never reaches for the
machine's by any other route. One case flushes the whole ruleset of the
namespace pamird runs in, and shows that a pod still reaches no
non-public address and none of the host's own, and gets the internet
back once the host's table is reloaded, and that pamird's own changes to
its sets, an `internet` pod started and stopped a hundred times, cause
no reload. One gives the host a public address after pamird has started
and a port it forwards elsewhere (a DNAT rule), and shows that a pod
reaches neither with the host's table in place, and that an opening for
a service the host answers itself lets in the pod it names and no other.
One sends the resolver an update, a zone transfer, a query that asks not
to recurse, one in another class and one for a `.local` name from an
`internet` pod, and shows that the host's resolver sees the third with
the bit set and none of the others, and that the pods of a namespace
that names its own resolvers, an operator pod among them, are answered
by those. One starts pamird with forwarding off and shows that a packet
routed between two other interfaces of the host is dropped, and that
with forwarding on beforehand, or the rule turned off, it passes. One
gives an `internet` pod an IPv6 address and a route by hand, turns IPv6
forwarding on in the netwall's namespace, and shows that nothing the pod
sends over IPv6 leaves the netwall. One brings a tunnel up on the host
that routes a public range, in the main table and in one of its own, and
shows that no pod reaches it but through an opening, with pamird running
and with a route added while it is stopped. One writes past a pod's root
size, under gVisor and under runc with its snapshots on a filesystem
with project quotas, and shows the write refused and the pod running on,
and a runc pod with a size refused where the snapshots are on none. One
pushes to a repository under the digest of a blob that only another
repository holds, and then of one that only another namespace holds,
with no bytes and with other bytes, and shows each refused and the blob
read through neither. One slows the disk the databases are on until a
sync takes seconds, and shows a watch's events delivered and pamird not
ended meanwhile, and fifty starts at once committed in fewer syncs than
there were starts. One restarts containerd while a pod's container
exits, and shows the exit on the watch once pamird has its events back.
One starts a pod with another's path listener as an upstream ahead of
that pod, and shows its upstream's file absent until the other has
bound, there once it has, and gone and back when the other is restarted.
One puts a link to a file of root's, and then a FIFO, where a
container's log file should be, as the relay's user, and shows that the
logs call returns neither the file nor a wait. One, in a tenant runc
pod, tries to make a user namespace and to mount, reads `/proc/kcore`
and runs a setuid program, and shows the first two refused, the third
hidden and the last raising nothing, and an operator pod made with the
filter off held to none of it. One, as a namespace's mapped root on the
host, tries another pod's directory under the socket root, its scratch
file and its writable layer, and is refused each. One prints to both
streams faster than the rate and shows each line whole, under its own
stream and with its time, and a burst under 4 MiB not held at all. One
passes a pod's memory limit under gVisor and under runc, with the limit
named in its spec and with the namespace's filled in, and shows every
container of the pod killed for it and no other pod touched. One kills
pamird between the control role's commit of a start and the worker
role's, and after the worker role's, and shows the pod run once each
time: started by its node where the worker role had not committed it,
and recorded as ended by pamird's stop where it had, with the start sent
again answered by the pod as it stands. One removes `/var/lib/pamir/control` under running pods
and shows every one stopped and removed when pamird next starts, and
with a `control.redb` it cannot read, pamird not started and no pod
stopped. One restarts the relay under 500 pods and shows every pod's
control connection back and no caller's file removed, and a netshim
whose relay is stopped making no system call until it is dialed. One
starts a pod again under its name and shows the earlier run's status never
taken as the new run's status. One restarts a pod whose `restart` is
`never`, running and then ended, and shows a new run each time under
the same name, with the earlier run's exit statuses and output still read,
and a restart with a new spec running the new one. One sets a
namespace's time for ended runs to a few seconds and shows an ended
run's record, spec and output gone after it, a pod with `restart: never`
gone with its last run and its name free, and a stopped pod with
`restart: always` still there with its latest run. One starts a tenant
pod with the name and the labels a listener's entry for an operator pod
names, and shows it refused that socket, and admitted by the same entry
written for tenant pods. One asks for a namespace, a pod, a container
and a socket whose names hold a `/`, are `..`, have a capital or are a
character too long, and shows each refused with nothing made. One tells
the relay of a pod whose netshim speaks a version of the format the relay
does not, and shows the start failed with that reason and no other
pod touched. One sends the relay and netshim each a header whose framing
does not read and a control message whose name does not, and shows the
first closed, the second dropped with its connection kept, and after two
such closes running no further dial. One starts pamird where a `pamir0`
it did not make exists, and shows pamird not started and saying why. One
removes the rule at priority 1,000 and the range's route under pamird,
and shows both back. One removes a table each time it appears, and shows
it loaded more slowly and reported as fought over. One removes an
`internet` pod with a connection open, starts another that is given its
address, and shows the server's late data and datagram reach neither.
One holds a few thousand idle connections open
through the relay and shows that a program of root's with no
capabilities is still given a pipe of the default size. One kills pamird
every few seconds under a caller that subscribes again at once, with no
ping set, and shows that no call is left open with nothing behind it.
Another restarts each program under load: an upstream's connection, an
`internet` pod's and a push outlive pamird's restart while new ones open
and DNS answers, and the relay and the registry, each restarted while
pamird runs, come back with what pamird tells them. Each restarted with
pamird stopped holds nothing, and carries or serves again once pamird
starts, with no restart of its own. One upgrades to a release whose
pamird does not start, and shows install stopped there, the relay still
carrying and nothing else restarted, and with a pamird that does start,
the relay restarted only after pamird is ready. One stops a pod while the
relay has no stream, and shows it gone from the relay when the stream is
back, with every other pod's connections untouched. One restarts pamird
under 500 pods, and again with containerd stopped, and shows no carried
connection closed and no pod removed from the relay. One, as the relay's
user, sends pamird a status for a run it was never told of, an answer for
a port the machine does not publish and a reason with a newline in it,
and shows each dropped, the stream kept, and none of the reason's text in
pamird's log. One freezes each of
the three and shows it ended and back within the watchdog's interval.
One asks a hung program to stop and shows it gone within 10 seconds.
One starts a unit with its limit on locked memory at the host's
default and shows the program refusing, and saying why. One logs at
each level and shows the journal file each line under its priority,
and a line with a newline in it as one entry.

## What is built

The three programs on one machine: start, stop, exec and watch a pod
under a caller's name; the control role's database and each node's;
namespaces and their sockets; the two network modes and the netwall;
netshim, the relay and egress proxies; listeners with their callers;
published ports and upstreams; the registry and the image API; logs;
operator and tenant pods, a pod's restarts and runs, and namespace
limits. The gRPC API and its schema, from which the driver's client and
the in-memory fake its unit tests use are made. This is what the `pamir`
driver needs for a single-machine install.

## Spikes

Spikes 1 to 9 ran on one 8-core machine (Linux 7.0, containerd 2.4.1,
runsc 20261005, BuildKit 0.33.1, Envoy 1.34), inside a privileged
container with a containerd of its own, as the e2e tier would run.
pamird, relay, netshim and a reference egress proxy were written in Rust
far enough to run them, and pamird and relay again in Go. A restart of
that container stood in for a reboot of the machine. Spike 10 ran
against that machine's own kernel, in containers under a user id nothing
else on it used, and spikes 11 to 26 in the privileged container again,
its network namespace standing for the host's. The spikes' reports, scripts and file
names call the netwall "the floor", the name it had when they ran.

1. **The worker role alone.** One Rust program, through containerd's gRPC
   API alone, starts a two-container gVisor pod in 0.3 to 0.4 s with the
   image present:
   - the runsc flags reach it through `runtimeoptions.v1.Options`;
   - a mount made on the host under a directory bound by its descriptor
     appears inside after the pod has started, and a read-only bind stays
     read-only against root inside (`EROFS`, and a remount refused), with
     links planted on the way refused by `RESOLVE_BENEATH`;
   - a second container joins the first's sentry through the grouping
     annotations ("The pod runner");
   - runsc's own `exec --exec-fd`, given the runtime's state directory
     and a container's id, runs a static helper handed in by descriptor
     with its arguments, environment, uid and capabilities as given. That
     is how a caller entering a sandbox itself runs its own program
     (Pamir's exec does not; "Not planned, for now"). A static glibc
     helper fails
     there, since its `/proc/self/exe` reads `host:[n]`; Go is fine;
   - cgroup limits hold, and OOM kills and exits are reported;
   - no CNI plugin is installed or needed;
   - an image pulls and unpacks through the transfer service, and a blob
     streams into the content store under a lease;
   - with the spec on disk, a restarted pamird adopts its running
     pods, a restarted containerd loses none, and after a restart of the
     machine the static pod starts again and the dynamic pod is
     reported as died with it.

   It also showed that a restarted container needs a fresh writable
   layer (static pods), and that BuildKit pushing over a parent never
   mounts the parent's layers from the parent's repository, cold or warm,
   but always asks with `HEAD` first ("A blob is served only through a
   repository it is in"), and that runsc resolves container ids by
   prefix ("The pod runner").
2. **Carrying a socket.** netshim in a gVisor pod takes the pod's
   connections with no proxy settings and hands each to the relay, and
   the egress proxy reads the pod's name and namespace (from where the
   connection arrived; a stamp carries no namespace, "The stamp's layout
   is part of Pamir's API") and the destination and looked-up name (from
   netshim), a name carried on port 22 as on 443. Each name gets an
   address of its own, kept in the pod's directory. A listener refuses a
   caller its list leaves out, and a pod of another namespace with the same name. A socket file bound in one container is opened from another
   over a tmpfs the sandbox shares and over a host directory with
   `host-uds`. An `internet` pod's DNS goes through the relay's resolver
   in the netwall's namespace over UDP, and an answer too large for a
   datagram comes back truncated and then whole over TCP. The netwall's
   two tables, as they were before `nodeaddrs` (spike 11), drop every
   non-public destination, the host's own address and a spoofed source,
   and a flush of the host's ruleset costs the internet and not the
   netwall. Envoy on a path listener reads the relay's stamp, its TLVs as
   connection metadata. The measurements are in "Language and footprint"
   and "Performance".

   Under runc netshim's loopback route needed a source address (now in
   "A pod can ask for transparent egress"), and a pod held 77 to 90 host
   threads ("The pod runner"). Envoy writes no PROXY header at all from a
   path listener, which is why an upstream to every socket of a name is a
   directory of files rather than a header the program writes.
3. **A pod whose root is not the host's.** It holds, with the image
   id-mapped rather than copied ("A namespace's pods are held to its
   limits"): files keep their owners, mounts made later still appear, a
   program entered with `CAP_DAC_OVERRIDE` and `CAP_CHOWN` makes and
   chowns a directory to the mapped uid, host root's files are out of
   reach, and the whole netshim-and-app pod runs in it, once its socket
   directory is the mapped root's. Not run on a Mac.
4. **What a listed annotation's value can do.** No value made a read-only
   mount writable or reached a path outside the prefixes or the spec's
   own mounts.

   But yaac's values did nothing useful off Kubernetes, a value could
   silently turn a bind into an overlay that never reaches the host, and a
   disk-backed tmpfs kept its pages in the host directory, where a second
   pod mounting it read the first's in clear. So a pod carries no
   annotations, and Pamir writes the scratch mount's itself.
5. **Go or Rust.** pamird and the relay are Rust on the
   numbers, and netshim with them ("Language and footprint").
6. **Narrowing `host-uds`, and `/run/pod` in memory.** With the handler
   giving none and `open` or `all` on netshim's container alone, netshim
   reached the relay (and with `all`, the relay reached the `ingress.sock`
   netshim bound), while the pod's other container reached no host socket
   in its mount and created none; a container whose own annotation said
   `all` got it back. `/run/pod` as a memory-backed sentry tmpfs carried a
   socket between two containers and left nothing on the host. 64 MB
   written into it is 64 MB of the pod's `shmem`, freed on removal; 256 MB
   past a 192 MB pod limit OOM-killed the pod, and a 16 MiB cap turned the
   same write into `ENOSPC`. The disk-backed form wrote the same 256 MB
   without a kill, its pages being reclaimable cache, which is why yaac's
   GiB-sized scratch stays disk-backed.
7. **Capping a container's output.** A gVisor pod printed numbered lines
   nonstop (about 3.5 MB/s) into the file Pamir created, through the
   shim, while its head was collapsed whenever it passed 1 MiB: 60 cuts
   removed 65 MB in 20 s, and the 1 MB left was one unbroken run of 20,118
   lines with no gap, no malformed line and no NUL byte, its first line
   cut mid-way. Emptying the file instead also left the writer carrying on
   at the new end, unsparse. ext4 and overlayfs over it collapse; tmpfs
   refuses.
8. **An upstream to every socket of a name, as a directory.** A stock
   Envoy router in a gVisor pod routed `Host` names to
   `/run/pod/site/<pod>.sock` files that netshim kept from the lists the
   relay pushed over its control connection: a pod added got its file in
   0.1 s and its traffic, stamped with the router as caller; one whose
   caller list left the router out never got a file; one removed lost its
   file in 0.07 s and the router answered 503; a relay restarted while
   targets changed was caught up with within 0.7 s of coming back. Twenty
   idle pods held their connections at no measurable CPU, where polling a
   list file every half second cost each 3.6 ms a second. Inside gVisor a
   watch saw no file the host created or renamed in; under runc it saw
   all. Naming pods straight at the relay, as a netshim might, carried the
   listed one and closed the rest. Nothing of `/run/pod` showed on the
   host.
9. **Noticing a change without a timer.** On the host, a full check of
   the table with `nft` took 4.2 ms of CPU, a read of the ruleset's
   generation over netlink 2 µs, and a subscription to its change events
   nothing while idle; events arrived within 8 ms of a change, and with
   the subscription's buffer made to overflow, the next read reported the
   loss (`ENOBUFS`). The relay, frozen while its directory took three
   times more changes than inotify queues, took the last of them the
   moment it ran again, with no rescan on a timer.
10. **The kernel's allowance of pipe memory for one user.** With the
    kernel's defaults (`fs.pipe-user-pages-soft` of 16,384 pages, 64 MiB,
    and no hard limit):
    - a user without `CAP_SYS_RESOURCE` got 1,024 pipes of the default
      64 KiB. The next was 8 KiB, two pages, and could not be grown
      (`EPERM`), in every process of that user, in any container, until
      pipes were closed. Another user was not affected;
    - grown to 1 MiB each, 64 pipes used the allowance up, which is 32
      connections;
    - a process with `CAP_SYS_RESOURCE` was exempt but still counted:
      while one held 3,000 pipes, a process of the same user without the
      capability, in another container, got 8 KiB pipes;
    - a splice from one unix socket to another carried 2.3 GB/s through
      an 8 KiB pipe, against 3.4 through 64 KiB and 3.5 through 1 MiB, in
      seven times the calls;
    - inside gVisor none of it applied: a user with no capabilities held
      3,000 default pipes and grew 500 to 1 MiB, and nothing was counted
      against any user of the host.
11. **The host's addresses in the netwall.** Two `internet` pods, a host
    with
    a public address, a service it answers itself and a port it forwards
    to a backend (a `dnat` rule, as Docker's `-p` makes), and a small
    program in pamird's place feeding `nodeaddrs` from netlink:
    - without `nodeaddrs`, and with the host's table in place, both pods
      reached the forwarded port, which never meets the host's `input`
      rule. That is why the set is in the netwall;
    - with the tables as written above, neither pod reached the host's
      own service or the forwarded port, with the host's table in place
      or deleted, nor either on an address the host gained afterwards,
      which the set held within a second;
    - an opening for one pod let that pod reach both and the other
      neither, and with the host's copy of `opened` emptied the forwarded
      port still answered but the host's own service did not;
    - with the socket's buffer made to overflow, a delete queued before
      the loss and read after the re-read took a live address out of the
      set, and a pod reached the host's own service there with no
      opening. Discarding what was queued before reading again left the
      set equal to the host's addresses.

    Not run: IPv6, a real Docker daemon, or pamird itself.
12. **The relay under a user of its own.** Each thing the relay does, run
    as `pamir-relay` under one set of capabilities at a time, and then
    the spike's relay as that user against a gVisor pod with a user
    mapping, whose netshim ran as the pod's mapped root:
    - `CAP_SYS_ADMIN` is what joining the netwall's namespace takes, and it
      also exempts the relay from the pipe allowance;
      `CAP_NET_BIND_SERVICE` is what port 53 there takes. Nothing else
      was needed: the relay binds only in pods' directories, and reaches
      those, a socket of root's with its group and mode `0660`, and
      netshim's sockets as its user;
    - the relay bound its sockets in the pod's directory, netshim
      connected to them, a dialed connection reached an egress proxy
      stamped with its pod and destination, and the resolver answered in
      the netwall's namespace;
    - a pod's directory with the relay's group failed under gVisor:
      netshim could make no file there, its names file among them, so
      lookups got no answer, and a socket it bound came out with the
      pod's group and refused the relay. The pod's own group with an
      access-control list and a default list for the relay worked for
      both ("On the host, a socket is a published port");
    - with 3,000 idle connections through the relay, two pipes each, the
      relay held 18,012 descriptors and 9.5 MB and no pipe it was given
      was small; root with every capability dropped was still given a
      64 KiB pipe and grew it to 1 MiB; a process of `pamir-relay`'s
      without capabilities was given 8 KiB ones. Without
      `CAP_SYS_ADMIN` the relay itself was given small pipes.

    Not run: a pod without a user mapping, or published ports. The
    relay under systemd is spike 27.
13. **Pooled pipes.** The spike's relay and netshim with pooling behind a
    switch, so both ways ran in one session, the relay as `pamir-relay`:
    - one stream through the relay and an egress proxy: 1.9 to 2.2 GB/s
      with a
      pipe each way held, 2.0 to 2.2 pooled. Through netshim under
      gVisor with 1 MiB pipes: 726 to 743 MB/s against 748 to 757;
    - 300 connections at once, each with its own pattern of up to 4 MB,
      every third read slowly and every fifth closed half way: every
      byte that arrived was the sender's, pooled or not;
    - 1,000 idle connections: 2,019 descriptors and 1 pipe pooled,
      against 6,017 and 2,000, with the relay's own memory the same,
      about 3 kB a connection, and a third of the kernel's;
    - 100 transfers stalled on a receiver that never reads held 100
      pipes pooled, one each, against 200;
    - a netshim under gVisor with 20 idle connections held 1 pipe pooled
      against 40, and none once they closed;
    - 16-byte round trips 5 ms apart through the relay and an egress
      proxy took
      0.44 ms at the median and 1.2 ms at the 99th percentile with the
      relay idle, and 0.29 and 1.0 ms beside a bulk stream saturating
      it. With the 100 stalled transfers holding their pipes the median
      held and the 99th percentile was 4 ms;
    - with reads stopped at a cap of 50 pipes and 50 stalled transfers
      holding them, the round trips got no answer in 20 s. That is why
      the relay copies through a buffer at its cap ("The relay caps what
      it carries"; spike 20);
    - a stalled transfer kept its pipe after its sender had gone, the
      relay still waiting on a receiver that neither reads nor closes.

    Not run: a relay of several threads, or a micro-VM's vsock.
14. **An upstream to every socket of a name, at 500 pods.** The relay
    sending an upstream's whole list once and then each change, 500 pods
    declaring `stream` with one pod as their caller, and that
    pod a real one with a watch on its directory in another
    container:
    - the watch reported every file netshim bound and removed, under
      gVisor and under runc, 20 of 20 each way;
    - from a pod's file being written to the caller's watch reporting
      its socket file took 25 ms at the median under gVisor and 22 ms
      under runc, about 10 ms of it the relay reading all 501 files
      (spike 15);
    - a pod replaced under its name in one rename left the caller's file
      in place, with connections going to the old pod until 6 ms after
      and to the new from then; removed and written again 0.3 s later,
      the file went and came back, and a connection opened between
      closed with no reply. The spike's relay did not tell one run from
      another, which is why a run has a directory of its own ("Three
      programs");
    - at 1,000 pods netshim stopped at about 1,016 files on the default
      1,024 descriptors, which the limit Pamir gives its container
      covers.

    Not run: a caller reconnecting while files change, or a relay's
    restart with 500 pods.
15. **The relay's files at scale.** The relay's one thread, away from
    carrying connections for each pod's start or stop:

    | Pod files | Reading every file | Reading the file the event names |
    |---|---|---|
    | 100 | 2.3 ms | 0.17 ms |
    | 500 | 10.7 ms | 0.38 ms |
    | 1,000 | 20.9 ms | 0.60 ms |

    With the relay frozen while its directory took three times the
    events the kernel queues, its next wake read every file, as
    `IN_Q_OVERFLOW` told it to, and a pod written last got its socket
    then. The read of 1,000 files at start took 50 to 65 ms, most of it
    binding two sockets a pod.
16. **Pipe memory under runc.** A runc pod with a 32 MiB memory limit
    and no swap, its one program without capabilities filling pipes: the
    bytes showed in the pod's `memory.current` as kernel memory, and
    passing the limit killed the pod (an OOM event, then exit 137), with
    no write refused first. 510 empty pipes cost it 4 MiB. Not run with
    a user mapping.
17. **Holding the reserve while a layer unpacks.** A second containerd
    with its root on a 1.5 GB filesystem of its own, two 9 MB layers
    that unpack to 2.1 GB (a thousand files, and one file), and a
    watcher that cancelled the unpack once free space fell under a
    scaled reserve:
    - containerd did not honour the cancel, between files or inside one,
      through the call that applies a layer or through the transfer
      service: every run wrote on until the filesystem was full, at any
      check interval, and a 1 GB layer cancelled 0.2 s in was written
      whole;
    - with no watcher, an unpack into the full filesystem failed with
      "no space left on device". Through the transfer service containerd
      removed what it had written; through the call that applies a layer
      the partial snapshot stayed for the caller to remove, and removing
      it gave the space back;
    - with containerd's records on that same full filesystem its cleanup
      could fail, the space stayed taken and the next unpack failed at
      once, until its collector ran. With only the snapshots there and
      its records and content elsewhere, every case failed cleanly and
      the next unpack worked;
    - a project quota on the snapshot directory was ignored: containerd
      is root and passes it.

    Not run: xfs, or a containerd without `CAP_SYS_RESOURCE`.
18. **An image put straight into the store.** BuildKit with only its
    containerd worker built an image into a namespace's containerd
    namespace, with nothing pushed, and stand-ins for Pamir's image API
    and registry read it back:
    - the image record was there like any other, with every blob its
      manifest names in the content store;
    - a pod did not start from it as BuildKit left it: BuildKit keeps
      what it built under snapshot keys of its own, and none existed
      under the image's own. Once pamird unpacked it and
      labelled its config, the pod started, in 1.7 s with the unpack;
    - a second containerd pulled it from a registry that answered from
      the content store alone, and ran it;
    - with BuildKit's cache pruned and its daemon stopped, removing the
      record collected the manifest, the config, the new layer and the
      snapshot the start had made, and left the layer another image
      still names.

    Not run: Pamir's own registry and image API, or a build for several
    platforms.
19. **A path listener is ready when it is bound.** netshim watching
    `/run/pod` and reporting a path listener's file to the relay,
    the relay naming a pod to callers only while its socket is bound,
    five real pods and 495 stand-ins, under gVisor and under runc:
    - before a program bound, the caller's directory was empty; once
      it bound, netshim in another container of its sandbox saw the
      file, the caller's file appeared, and the caller's one
      connection reached the program with the relay's stamp in front;
    - from the bind to the caller's watch reporting its file: 3 to
      5 ms under gVisor and 0.5 to 1 ms under runc with five pods, 5 to
      7 ms and 2 to 3 ms with 500;
    - a program that waited 10 ms or more between binding and listening
      was caught not listening, so the test sees the gap. Back to back
      it never was in 1,000 tries, nor when it bound under another name,
      listened and renamed, which netshim saw and which left the socket
      connectable under both runtimes;
    - the caller's own file was caught before netshim listened on it
      in 4 to 6 tries of 1,000 while netshim bound it in place, and in
      none of 1,000 once netshim renamed it into place;
    - a program that unlinked its file took the caller's with it; one
      killed with its file left stayed named, and a connection to it
      was closed with no reply;
    - a restarted relay had its callers' files back in under 2 s with
      no program doing anything, and a restarted netshim found the
      socket already bound and no caller's file went;
    - a connection closed whole on an error in one direction lost a
      reply in flight in 107 of 1,000; ending only that direction lost
      none.
20. **The buffer at the relay's pipe cap, and the 60-second rule.** The
    relay taking a 16 KiB buffer of the connection's own for bytes that
    arrive while its cap of pipes is lent:
    - with a cap of 50 and 50 transfers stuck behind receivers that
      never read, 16-byte round trips took 0.48 ms at the median and
      1.8 ms at the 99th percentile, where stopping reads had stalled
      them; with 250 stuck, the same;
    - one bulk stream carried 1.7 to 1.9 GB/s through a pipe and 1.0
      with every run of bytes through the buffer;
    - 300 connections at once with their own patterns, slow readers and
      early closes, at caps that put all, most and few through the
      buffer: every byte that arrived was the sender's, in order;
    - 200 transfers waiting past the cap cost the relay 4.7 MB, about
      23 kB each, with the pipes in use held at 50;
    - with the 60 seconds shortened to 5: transfers whose senders were
      killed were closed and their pipes back 5 s later, and 50
      connections with both ends open and nothing moving were all still
      open.

    Not run: a cap reached by many bulk flows moving at once, which the
    buffer would halve, or the buffer in netshim, which has no cap.
21. **What netshim's container costs.** Ten idle gVisor pods of one
    sleeping container, and ten with netshim beside it, for each pod:

    | | Without netshim | With netshim | Added |
    |---|---|---|---|
    | Host processes | 5 | 9 | 4: two of the sentry's stubs, a gofer, a containerd shim |
    | Host threads | 34 | 54 | 20 |
    | Host memory | 22.2 MB | 33.1 MB | 10.9 MB: the shim 5.3, the gofer 3.5, the sentry 2.2 |
    | The pod's own memory | 12.6 MB | 19.0 MB | 6.4 MB |

    netshim's own 1.6 to 1.9 MB is within the pod's 6.4 MB. The shim is
    one for each container, as spike 1 found; a pod whose containers
    shared one would save about 5 MB. Not run under runc.
22. **A push on pamird's one thread.** A stand-in answering a
    pod listing every 5 ms while it streamed a 2 GB blob into
    containerd's content store, 1 MiB at a time:

    | | Median | 90th | 99th |
    |---|---|---|---|
    | Nothing streaming | 1.2 ms | 2.5 ms | 5.2 ms |
    | The push on the same thread | 1.3 ms | 11.1 ms | 24.2 ms |
    | The push on a second thread | 1.2 ms | 3.8 ms | 8.2 ms |

    The push took 12 s either way. Not run: several pushes at once, or
    bytes arriving over HTTP, which a registry also has to parse.
23. **One containerd shim for a pod's containers.** Each container had a
    shim of its own because gVisor's shim shares one only where its
    machine-wide config says `grouping = true`, which the config passed
    with a container does not set; runc's shares by the sandbox
    annotation alone. With it set, on gVisor 20261116.0, since before
    20261102.0 a shared shim fails to delete a container:
    - a pod of a workspace, a tree, netshim and a fourth container had
      one shim and one sentry, under gVisor and under runc, with exec
      into each, each container's output in its own file, and an exit
      event for the one that exited;
    - past the pod's memory limit, every container of a gVisor pod got
      the OOM event and exited, the sentry being the pod's one process,
      and under runc the one container did;
    - netshim was killed and started again alone on a fresh layer, in
      the same sandbox and shim, with the workspace's process untouched;
    - a restarted pamird took the pod up again, and containerd
      restarted found the shim still running and the pod's tasks with
      it;
    - killing a gVisor pod's first container stopped every container in
      it, with or without a shared shim.

    For each idle gVisor pod:

    | | Processes | Host threads | Host memory |
    |---|---|---|---|
    | One container | 5 | 33 | 16.8 MB |
    | Two, a shim each | 9 | 54 | 25.1 MB |
    | Two, one shim | 8 | 46 | 21.1 MB |
    | Three, a shim each | 12 | 73 | 31.9 MB |
    | Three, one shim | 10 | 57 | 23.8 MB |

    Under runc a shim is most of an idle pod's cost: 4.4 MB for a pod
    of two containers against 7.7 MB with one each.
24. **What a gVisor pod's first container should be.** On gVisor
    20261116.0 with a shared shim:
    - runsc refused to start netshim in a sandbox whose first container
      was created and not started: "sandbox is not in started state";
    - with the caller's first container started and netshim at once
      after it, a workload that dialed in its first instruction failed
      20 times of 20;
    - a gate held the first container's program: a 34 KB static program
      of Pamir's, mounted read-only into that container and run in the
      program's place, waited for a file netshim wrote into `/run/pod`
      once ready and then became the caller's program. The first dial
      got through 100 times of 100, with no process, thread or memory
      added. The pod still ended with its first container;
    - a pause container, 13 KB that sleeps, as the first: netshim was
      started and waited for before the caller's containers, and the
      first dial got through 100 times of 100. Any container, the
      caller's first among them, was stopped and started again alone
      with the others untouched, and the sandbox outlived every one of
      the caller's. It added to each pod 2 host processes (one of the
      sentry's stubs and a gofer), 10 threads, 2.4 MB of host memory and
      2.5 MB of the pod's own. A read-only root saved it nothing, and
      runsc gave it a gofer regardless;
    - under runc neither is needed: a pod has no first container that
      holds it up, and netshim was started and waited for before the
      caller's, and later killed and started again alone.
25. **Names from `240.0.0.0/8`, a million to a pod.**
    - Under gVisor the route, the redirect and reading the dialed
      address all worked for these addresses. Under runc a default route
      on loopback with no source left connections coming from `0.0.0.0`,
      connected and never answered; with a source it worked, which is
      what the plan gives it. gVisor refuses a source on that route and
      needs none.
    - curl, Python, Node, Go with its own resolver, Java, ssh and git
      over ssh, from a musl image and a glibc one under both runtimes,
      all looked a name up, were given a `240.x` address and connected,
      and the name reached the egress proxy each time, on port 22 as on 80
      and 443.
    - a million names under gVisor:

      | | 16-character names | 253-character names |
      |---|---|---|
      | netshim's memory | 282 MB | 789 MB |
      | The names file | 29 MB | 255 MB |
      | A lookup, with the table full | 0.2 ms | 0.2 ms |
      | A restarted netshim reading the file back | 6.5 s | 20 s |

      A lookup took the same with the table empty or full. The memory
      is the spike's, which kept each name twice.
    - with the cap at five and the hour shortened: a name with a
      connection open kept its address though it was the oldest, the
      next idle one gave its address to a new name, a dial to that
      address then carried the new name, and with none idle the new
      name got no answer, logged and counted by the relay.
    - a restarted netshim does not know when a name was last used, and
      counts each as used at its start, so a pod at its cap gets no new
      name for an hour after one.

    The last two ran a netshim that gave an idle name's address to a
    new name after an hour. The plan leaves that out, and no address is
    given back ("A pod's names are capped").
26. **netshim as a pod's first container.** A user-mapped gVisor pod of
    netshim, a workspace and a tree, netshim created first:
    - with netshim holding the flag for host sockets, as `open` or as
      `all`, netshim reached a host socket and the workspace and the
      tree could neither connect to one in a host directory they
      mounted nor make one there;
    - the pod's memory limit, the cap on `/run/pod` and a scratch
      mount's size all held from netshim's spec as they had from the
      workspace's: past the memory limit every container got the OOM
      event and exited;
    - a workload's first dial got through 100 times of 100, and the
      workload was running 305 ms after the pod's start at the median,
      against 360 ms behind a pause container and 165 ms with no
      ordering, when the dial fails;
    - the workspace and the tree were each killed and started again
      alone with the others untouched, and with both gone netshim and
      the sandbox stayed and a workspace was started into it again;
    - netshim killed took every container: the caller's exits arrived
      8 ms before netshim's own, each with status 137;
    - netshim's `/proc` listed every process of the pod and the
      workspace's only its own. The runtime's state names netshim as
      the sandbox, and a container is found there by its own id or its
      annotations as before;
    - a host process limit of 128 on the pod did not refuse a workload's
      200th process: the sandbox died, every container exiting 128,
      whichever container was first.

    Under runc, with the route, its source and the redirect made from
    the host and netshim running as the pod's user with no capability:
    - the first dial got through 100 times of 100 by address and 100 by
      name with netshim started and waited for, and 0 times of 50 with
      the caller's container started before netshim. It fails refused,
      at once, and does not hang;
    - netshim killed and started again alone cost a workload dialing
      every 100 ms three dials over 0.3 s.

    Not run: checkpoint and restore.
27. **The relay with `CAP_SYS_RESOURCE` alone.** In a privileged
    container booting systemd 259 as its first process (Ubuntu 26.04,
    Linux 7.0): the relay as `pamir-relay` under a unit granting that
    one capability, its resolver's sockets bound by a socket unit that
    names the netwall's namespace, the namespace made by a oneshot unit, a
    network namespace with a veth as the `internet` pod, and stand-ins for
    pamird and the host's resolver:
    - the socket unit bound port 53 on the resolver's address inside the
      netwall's namespace, UDP and TCP, and the relay answered the pod on
      the sockets it was handed: over UDP, and a truncated answer whole
      over TCP;
    - the address has to be there first. Without it the socket unit
      failed; with `FreeBind=` it bound, and a pod's query got "network
      unreachable" until the address was added. On the namespace's
      loopback, put there by the unit that makes the namespace, it
      worked;
    - a process with the relay's user and capability could not join the
      netwall's namespace (`EPERM`), nor open a socket of root's with mode
      `0660` or `0600`;
    - with 3,000 idle connections and a pipe each way held for each, all
      6,000 of the relay's pipes were 1 MiB. Meanwhile a process of
      `pamir-relay`'s without the capability was given 8 KiB and could
      not grow it, and one with it 64 KiB, grown to 1 MiB;
    - a restarted relay was handed the same two sockets. Killed, and
      started again by systemd two seconds later, it answered queries
      sent half a second after the kill 1.8 s on, over UDP and TCP, none
      lost; stopped, a query started it and was answered in 18 ms;
    - the stand-in for pamird restarted, stopped and started touched
      neither the namespace, the sockets nor the relay. Restarting the
      namespace's unit kept the namespace but had systemd close and
      reopen the sockets and restart the relay and pamird, each of which
      requires it;
    - as an ordinary oneshot, the namespace's unit put the socket in an
      ordering cycle, which systemd reported nowhere and broke by
      starting the socket late. With `DefaultDependencies=no` and
      `Before=sockets.target`, a restart of the container brought up the
      namespace, the socket, the relay and pamird in that order, and the
      pod's queries were answered with no help;
    - the relay could not bind a host port below 1,024.

    Not run: the real pamird, its `netwall-init` or its table; a reboot of
    a real machine; a gVisor or runc pod behind the netwall; or the socket
    unit wanting the namespace's unit in place of requiring it.

    The two units are not what is built: pamird makes the namespace
    and binds the sockets ("Three programs"). What stands of this
    spike is the relay answering, as its user with its one capability,
    on sockets another process bound in the netwall, and that the
    address has to be there first.
28. **What a start can overlap with netshim's wait.** The pod of spike
    26 (user-mapped, netshim first, a workspace and a tree) on gVisor
    20261116.0 with its image unpacked: 100 starts in each order, the
    orders interleaved, timed from the start request to the workspace's
    first instruction.
    - One step after another took 286 ms at the median: netshim's
      snapshot and container object 31, its task's creation, which is
      the sandbox's, 52, its start 45 and 50 more until it was ready,
      then the workspace's snapshot and object 28, its task's creation
      26 and its start 40. The tree's came after.
    - The spike's own node program added 101 ms to every start: a user
      namespace for id-mapped mounts, made by a program it ran and slept
      100 ms for, which no mount of this pod used. The orders below were
      timed with it in, against 398 ms.
    - runsc refused to create a caller's task before netshim's task
      existed, and took it once that was created, before it was started.
      Two creates at once finished in 26 to 33 ms, against 26 each in
      turn: the shim takes them together, and they share its work.
    - netshim's setup in the sandbox was five programs run in turn, 51
      to 64 ms of its time to ready. With the route set over netlink in
      its own process and both rules given to one
      `iptables-legacy-restore`, it took 17 to 22.

    | Order | Median | 90th percentile |
    |---|---|---|
    | One after another | 398 ms | 441 ms |
    | The callers' snapshots and container objects made while netshim starts | 361 | 390 |
    | And their tasks created ahead, only the starts held | 363 | 398 |
    | And both callers at once | 342 | 375 |
    | One after another, netshim's readiness watched for and not read from its log every 5 ms | 398 | 434 |
    | One after another, netshim's setup the quick one | 357 | 398 |
    | One after another, without the unused user namespace | 286 | 334 |
    | All of those together | 226 | 257 |
    | And the namespace pinned during netshim's snapshot, the callers' tasks created once netshim's exists, one lease kept | 189 | 227 |

    - The workspace's first dial got through 100 times of 100 in every
      order. With the callers started behind netshim and no wait it did
      too, at 343 ms, only because a caller's own creation outlasts
      netshim's time to ready.
    - In the fastest order the pod's memory limit held from netshim's
      spec, the workspace was killed and started again alone with its
      first dial through, and netshim killed took the pod.
    - Under runc, 60 starts each: 196 ms one after another, 144 in the
      fastest order, the first dial through every time. The host's
      setup of the pod's route and rules, 35 ms as programs run, was
      outside the clock.

    Not run: pamird itself; netshim's rules set in its own process,
    which would spare the one program it still runs, about 11 ms; the
    host's setup for a runc pod without running programs; or a pod of
    more than two caller containers.
29. **A size for a pod's root filesystem.** User-mapped pods on gVisor
    20261116.0 and runc, containerd 2.4.1.
    - gVisor with `overlay2 = "root:self,size=256m"`: `df /` showed the
      size, a 400 MB write stopped at 256.0 MB with "no space left on
      device", and the sandbox carried on. The sentry's file in the
      container's snapshot was 256 MB on disk when full, none once the
      file inside was deleted, and went with the pod. A scratch mount
      and `/run/pod` did not count against it.
    - set for each pod by the `dev.gvisor.flag.overlay2` annotation,
      with no size in the handler's config: two pods at once at 128 and
      384 MB each stopped at its own.
    - without a size nothing in gVisor bounds the root: a 1 GB write
      went through.
    - the size cost nothing: starts, a 200 MB write and 2,000 small
      files took the same with and without it, over eight interleaved
      pairs.
    - an image's empty `/tmp` is a tmpfs in the sentry's memory: 400 MB
      went into it with the root's 256 MB untouched, charged to the
      pod's memory.
    - a project quota of 64 MiB on a runc pod's upper and work
      directories, containerd's snapshots on a loop-mounted xfs
      (`pquota`) and ext4 (`prjquota`): writes by the pod's mapped root
      and by its workload's user, and copies up of the image's own
      files, all stopped at the limit, with "no space left on device"
      on xfs and "quota exceeded" on ext4, and exec worked afterwards.
      A process of the host's root passed ext4's quota and not xfs's.
    - setting the project and its limit took 0.09 to 0.25 ms, clearing
      it 0.01 to 0.02. Cleared, a project left nothing behind; left
      uncleared, its limit stays for the next to use its id.
    - without project quotas: ext4 without the feature, btrfs, tmpfs
      and overlayfs refused the project id (`EOPNOTSUPP`). xfs mounted
      without `pquota` took the id and refused only the quota call
      (`ENOSYS`).
    - the same quota under a gVisor pod with no size of its own: the
      sentry's file met the quota, the write failed as under runc, and
      the sandbox carried on.
    - a runc pod on the loop-mounted filesystem against one on the
      host's own: a 512 MiB write and a cold read ran as fast (180 to
      275 MB/s and about 300), and 2,000 files each synced ran at 62 to
      78 a second against 151 to 159.
    - a user-mapped runc pod cannot mount `sysfs`, its network
      namespace being Pamir's and not its user namespace's. The spike
      bound the host's `/sys` read-only, as rootless runtimes do.

    Not run: a micro-VM; the snapshots on a real partition; a pod of
    several containers, where the size is taken to be each one's; a
    gVisor pod at its size and a quota both; or project ids from a
    counter.
30. **Unpacking.** BuildKit 0.33.1 with its containerd worker,
    containerd 2.4.1, gVisor 20261116.0.
    - Built straight into a namespace with `unpack=true`, an image
      started a user-mapped pod as built, under gVisor and under runc,
      where the same build without it failed for want of its parent
      snapshot. Its snapshots were under the keys Pamir's unpack looks
      for and its config carried the collector's label. With BuildKit's
      cache pruned and its daemon stopped, the image's snapshot stayed;
      removing its record collected its own layer and snapshot and left
      the base another image names. Pamir's unpack call on such an image
      returned in 2 to 3 ms with nothing to do, and the option added to
      the build what the unpack itself takes.
    - yaac's server image, eleven layers, 412 MB compressed and 999 MiB
      unpacked, mostly small files: 10.1 to 10.8 s over five runs, its
      212 MB layer 5.5 to 5.9 s of that. containerd spent as much CPU
      as the unpack took, on one core, a layer at a time. A parallel
      decompressor changed nothing, and it wrote at about 100 MB/s, far
      under the disk.
    - a second build sharing nine of the eleven layers: 0.86 to 0.95 s,
      for its two new ones.
    - two starts at once of an image not unpacked, with nothing joining
      them: under one name for the snapshot being made, the second
      failed in 31 ms ("already exists"); under a name for each, both
      unpacked the whole image, in 18 s of CPU and 2.1 GB written
      against 10.5 s and 1.1 GB, and both took 12.5 s.
    - an unpack killed part way left its finished layers, which count,
      and one snapshot half made under its lease. Under one name that
      blocked every later unpack and start of the image; under a name
      for each, the next unpack went through at once, and deleting the
      dead one's lease let the collector remove the rest.

    Not run: yaac's base and tools images; layers compressed with zstd;
    pamird's own joining of unpacks; or a machine restarted part way.
31. **The API as gRPC, from TypeScript through an upstream.** A stand-in
    for pamird (tonic 0.14) on a namespace's `api.sock`, reading the
    relay's stamp ahead of each connection, a second socket for the host
    knowing its caller from the kernel, and a TypeScript client (Node
    24) in a pod with the first as an upstream, under gVisor 20261116.0 and
    under runc. An exec was a real one through containerd, in a second
    pod.
    - a call, a watch and an exec with a terminal all worked from both
      pods, the stand-in naming the calling pod on each. The stamp is
      read before the connection is handed to tonic, and holds for every
      call on it;
    - `@grpc/grpc-js` dials the upstream's path as it is. Connect's node
      client, speaking gRPC, does given a connection it is handed, in a
      quarter of the generated code, and has a transport in memory for a
      fake. Either way the compiler held a fake to the schema;
    - a keystroke through the exec: 2.57 ms at the median and 7.92 at
      the 99th percentile from the gVisor pod, 1.58 and 4.06 from the
      runc one. Sixteen bytes over a plain connection the same way: 1.11
      and 0.60 ms at the median. A new size sent just ahead of input was
      in effect for it 20 times of 20, the exit status came last, an
      exec without a terminal refused a size, and a cancelled exec's
      command was killed 4 ms on;
    - a command's output moved at 16 to 19 MiB/s, and at 35 through
      containerd's exec alone. One gRPC stream with nothing behind it:
      26 and 66 MiB/s with 64 KiB windows, 47 and 130 with 4 MiB. A
      plain connection the same way: about 250 and 840 to 1,000;
    - a watch's events with an exec's output flooding the same
      connection: 1.2 ms at the median from the gVisor pod and 0.6 from
      the runc one, as without the flood;
    - the stand-in restarted, and the relay: the watch and the exec
      ended as unavailable, and the watch was delivering again 1.0 s
      later on a new connection, stamped. The exec's command ended with
      the stand-in;
    - idle with a watch open: no system call at the stand-in, the relay
      or netshim in ten minutes, and no ping from either end. With the
      stand-in frozen the client waited without end; with a keepalive
      of ten seconds it gave up after fifteen;
    - a pod of three containers encoded to 6.5 KB, and a listing of
      1,000 in one message, 6.5 MB, was refused by the client;
    - `grpcurl` against the host's socket listed the service, described
      its messages and made calls with no schema in hand.

    Then with Connect's client, and the stand-in and the relay as
    systemd units with a watchdog of 10 seconds:
    - the stand-in restarted, and the relay: the watch and the exec
      ended as cancelled, where grpc-js says unavailable, and a loop of
      the client's own had the watch delivering again 0.36 to 0.38 s
      later, on a new connection, stamped. Connect waits for nothing
      and backs off by nothing itself;
    - with the stand-in killed every 2.5 s and the client subscribing
      again at once, 12 of 19 calls made just after a restart hung for
      good from a runc pod, and 2 of 28 from a gVisor one. With
      Connect's ping at 3 s, none of 23 did. Traced, the relay had
      failed to reach the stand-in and closed netshim's connection with
      the client's first 172 bytes unread; netshim's read of it failed
      with a reset, and its copying ended that direction and went on
      waiting for the client, which was waiting for a reply. With any
      error made to close both sockets, and no ping, none hung in 59
      restarts from each kind of pod;
    - neither client pings unless set to, and Connect never closes a
      connection that has a call open. With the stand-in frozen a watch
      waited without end; with a ping of 10 s it ended 15 s on;
    - under the watchdog, a stand-in stopped or with its loop hung was
      killed 8.4 to 8.9 s after the freeze and back 0.25 s later, and
      the client's watch was delivering again 9.1 to 9.3 s after the
      freeze. With the notify sent from a thread of its own, a hung
      loop was never caught. systemd continues a stopped process to
      kill it;
    - a frozen relay was killed at 8.1 to 8.3 s and had its pods'
      sockets back 0.3 s later, and a pod started during the freeze got
      its first answer 8.4 to 8.6 s after the freeze;
    - over a quiet ten minutes each unit's notifies were 4,997 to 5,002
      ms apart;
    - the relay as `pamir-relay` with `CAP_SYS_RESOURCE` alone locked
      its memory with `LimitMEMLOCK=infinity`, 1.3 MB idle and 14.8 MB
      holding 3,000 connections. Under a limit of 8 MiB the lock was
      taken and the relay died later, of an allocation refused;
    - a keystroke through an exec took 2.67 and 1.57 ms at the median,
      as with grpc-js, and a stream was as fast or a little faster;
    - a listing of 5,000 pods as one message took the stand-in 130 MB
      at its peak, and 11 MB as a stream of a pod to a message.

    Not run: a hang of some of a runtime's threads and not all; the
    stand-in closing its connections in good order; an exec through
    containerd's API and not its command; or many callers at once.
32. **Freeing a log's head where it cannot be collapsed.** Spike 7's
    pod, printing nonstop through the shim, its file on btrfs and on
    tmpfs, the head freed with `FALLOC_FL_PUNCH_HOLE` whenever the file
    held more than 1 MiB:
    - over 64 punches in 20 s on each, the shim's appends carried on and
      the data after the hole was one unbroken run of 24,049 and 26,131
      lines, none malformed;
    - the blocks on disk stayed at about 1.2 MB while the length grew to
      69 MB, past the tmpfs's own size, and `cat` read zeros for all of
      the hole first;
    - a reader that sought the first data landed on a block's start,
      skipped to the first newline and read the run. Bytes read at an
      offset before a punch and after it were the same;
    - a range not on block boundaries was zeroed as asked, and only the
      whole blocks inside it were freed, on btrfs, tmpfs and ext4;
    - vfat refused both calls (`EOPNOTSUPP`);
    - on ext4 the most one file may have is 16 TiB less 4 KiB. With the
      file 64 KiB short of that, the shim's append failed ("file too
      large"), containerd logged "error copying stdout", and the
      container stayed running with its writer blocked for good. At
      this pod's 3.5 MB/s that is 58 days of printing.
    - the same hang when the file's filesystem was full, under gVisor
      and under runc, on ext4 and on tmpfs: the shim stopped, the
      container's writer blocked, and neither the cap freeing the head
      nor space freed elsewhere started it again. At an xfs project
      quota the shim's write failed the same way and the collapse and
      the punch were both refused. On ext4 the shim, as root, passed a
      project quota and wrote on until the filesystem was full.
    - with the path a FIFO that the node program read, held open for
      reading and writing, and copied to the file itself, dropping what
      it could not write: the writer never blocked, 17 MB and 134 MB
      were dropped while there was no room, and output resumed at once
      when there was.

    Not run: NFS, or the FIFO's reader restarted while the shim holds
    its end.
33. **An upstream's stamp at a stock proxy.** Envoy 1.34.0 and 1.38.9 with
    the proxy-protocol listener filter, and HAProxy 3.4.8 with
    `accept-proxy`, each on a unix listener, given a header with Pamir's
    field holding a pod's name:

    | Header | Envoy | HAProxy |
    |---|---|---|
    | The family that says no address | closes the connection | closes it |
    | IPv4, addresses and ports zero | closes it | reads the field |
    | IPv4, loopback at both ends, port 0 or any | reads the field | reads it |
    | IPv4, real addresses, as spike 2 sent | reads the field | reads it |
    | The LOCAL command | passes the connection, without the field | reads the field |

    Envoy gives the field to routing and its access log as metadata,
    the subtype's byte at its front. It also closes a connection whose
    sender has shut its own side before the header is read, which a
    relay carrying a live connection does not do.

    Then each stamp of the plan's table with `192.0.0.8:0` where it has
    no address: an upstream's, a pod's outbound connection with a real
    destination, and a loopback published port's. All three passed at
    both proxies, each reading the field and reporting the client as
    `192.0.0.8:0`. The last two with a zero source in its place were
    closed by Envoy and taken by HAProxy. A stamp with two fields of
    one type, the pod's name and the name it looked up, gave each proxy
    only whichever came first.

    Then the same stamps with a type for each field and no byte ahead
    of the value (`0xE1` the looked-up name, `0xE2` the pod's name, `0xE3` a
    published port, `0xE4` the calling node): both proxies read every
    field by its type, the pod's name and the looked-up name of one stamp
    among them, and neither treats any of the four as its own. The plan has
    since given the pod's name `0xE1` and the looked-up name `0xE2`, which is the
    order a stamp carries them in.

    Then a published port's stamp with `0xE3` empty, on loopback and
    off it, at HAProxy 3.4.8 and Envoy 1.34.0 and 1.38.9: each passed,
    each proxy told the field from none (HAProxy's `-m found`, and an
    empty string in Envoy's metadata where an upstream's stamp gave
    none), and a field after the empty one was still read.

    Not run: IPv6, a route chosen by the empty field's being there, or
    nginx, whose stock build reads no field of a sender's own.
34. **The registry's index of what each repository holds.** A stand-in
    for the registry over 2,000 image records in 200 repositories, each
    of 10 to 20 layers, most shared, on containerd 2.4.1:
    - the index built in 0.17 to 0.24 s with manifests read 32 at a
      time, 0.8 s one at a time, and took about 8 MB. Reading each
      manifest from the store is what bounds it; listing the records
      took 10 to 18 ms;
    - a record another client made or removed reached the index 0.7 to
      2.4 ms after containerd stamped the event, and one made during
      the build was applied when the build ended;
    - containerd's answer to a subscription came only with its first
      event. A stand-in that waited for it before building sat with no
      index after containerd restarted, until something changed;
    - with containerd killed and started again, a record made before
      the stand-in had its events back came as no event, and the build
      it made on finding containerd again had it;
    - a lease carried its repository as a label and was listed back
      with it, its end and its blob by a fresh process, for an upload
      and for a blob mounted from another repository. Past its end the
      lease and its blob stayed until the collector next ran, and no
      event came for the lease's making, its end, its removal or the
      blob's collection;
    - the check, two lookups, took 88 ns, against 7 to 8 ms for a 4 MiB
      download with it or without;
    - counted from the index, the repositories' sizes came to 80.7 GB
      over 22.6 GB of blobs, a shared layer counting in each. An upload
      part written was in no repository's set, having no digest yet,
      though containerd listed it with what it had reached.

    Not run: ten times the records, BuildKit writing a record during
    the watch, or the check behind the registry's own HTTP.
35. **A user-mapped runc pod's `/sys`, and its say over its own
    network.** runc 1.5.2 through containerd 2.4.1. Two ways of giving
    such a pod a `/sys` of its own were run.
    - **The pod's user namespace owning its network namespace.** A
      stand-in made the two together in one `clone`, pinned both, and
      every container joined both by path. runc joined them where the
      spec repeated the mapping, and refused where it gave none. The
      pod mounted its own sysfs, showing its own devices and none of
      the host's, and its own cgroup tree. The image's id-mapped
      snapshots worked as before. The stand-in still set the pod's
      route, rule and veth from outside, netshim ran with no capability,
      and a first dial got through 100 times of 100. A second container
      joined the pair, and the first was started again in it.
    - what such a pod's root can do to its network follows from its
      capabilities. With none it could change nothing. With containerd's
      default set it could bind port 80 and open a raw socket. With
      `CAP_NET_ADMIN` it changed its routes and addresses and flushed
      the rule Pamir had put there. In every case the netwall outside
      still dropped a non-public destination, the host's addresses,
      another pod and a spoofed source.
    - making and pinning the pair took 1.3 to 1.6 ms. A start took 150
      ms at the median against 151 for a mapped pod in a namespace of
      the host's, and 140 unmapped.
    - the stand-in killed part way left the cloned child alive, holding
      both namespaces, until the child was made to die with its parent.
    - runsc refused the pair ("error setting namespace of type user"),
      so a gVisor pod's namespaces stay as they are.
    - **The network namespace staying the host's, with a sysfs mounted
      from inside it on the host and bound read-only into the pod.** The
      pod saw its own devices and none of the host's, and its own cgroup
      tree over it. Its root could do nothing to its network whatever
      its capabilities: no raw socket, and a flush of the rules refused.
      A low port took the namespace's own
      `net.ipv4.ip_unprivileged_port_start` set from outside.
    - what spike 29's stopgap, the host's `/sys` bound read-only, showed
      the pod: the host's network devices, and the host's whole cgroup
      tree, every pod's usage readable there and writes refused only by
      the files' owner. On a real host its other mounts under `/sys`
      would come too, the security module's list of profiles among
      them.
    - a pod as yaac's server would be, mapped, `internet`, its program
      the
      user the mapping sends to the host user that owns a host path: the
      files it wrote there were that host user's and its root's the
      mapped range's, and it reached a public address and no other.

    Not run: a `none` pod granted `CAP_NET_ADMIN` as a pod, the second
    way with an `internet` pod, or either on a host that is no container.

36. **A root size in a pod of several containers, and what nftables'
    events name.**
    - a gVisor pod of netshim, a workspace and a tree, each given a
      root of 64 MB by its own spec's `dev.gvisor.flag.overlay2`: each
      wrote 64 MB and was refused past it, 192 MB in the pod, and one
      full changed nothing for the others. A size on one container's
      spec held that container alone, and netshim at 16 MB beside the
      others at 64 held each to its own. gVisor's own annotation for a
      container's root takes no size.
    - the same pod under runc with a project quota on each snapshot:
      each container stopped at its own 64 MB.
    - one project over the pod's three snapshots, 96 MB: the workspace
      wrote 96 MB, and the tree and netshim could then not make a file,
      under runc and under gVisor alike.
    - nftables' events, read as `nft monitor` reads them, while other
      tables changed through `nft` and through iptables' own commands,
      Pamir's set changed, its table was replaced in one transaction
      and deleted, and the whole ruleset was flushed: every message for
      a table, chain, rule, set, element or object named its table and
      family, a flush's and a deletion's among them, and one message
      naming neither ended each transaction.
    - nothing was sent when an element timed out of a set, or when a
      rule added one as a packet passed.
    - 300 transactions on another table, with one change to Pamir's set
      among them: 602 messages read and one `nft` run where only
      transactions naming Pamir's table were acted on, against 301 runs
      and about 1.2 s of CPU acting on each.

    Not run: a lost event (`ENOBUFS`) on that socket, a pod-wide quota
    that leaves netshim out, or ext4's quota with several containers.

37. **A container's output through a FIFO the relay reads.** The spike's
    relay as `pamir-relay` with `CAP_SYS_RESOURCE` alone, copying each
    container's FIFO to its file, on gVisor 20261123.2 and runc 1.5.2:

    | Also copying | Round trips, a thread of its own | On the relay's one thread |
    |---|---|---|
    | Nothing | 496 µs | 526 µs |
    | One printer at full speed | 497 µs | 1,724 µs |
    | A hundred printers at a line a second | 519 µs | 520 µs |
    | A log on a slow disk | 512 µs | about 1 s |
    | A log on a full disk | 454 µs | 833 µs |

    The figures are the median of 2,000 16-byte round trips through the
    relay and an egress proxy. The 99th percentile with a thread of its
    own was 1.9 to 2.7 ms throughout.
    - both shims open each FIFO for reading as well as writing and never
      read it. With the relay killed, a printer got no error: it blocked
      once the FIFO was full and went on when the relay read again.
    - the relay killed and started again 5 s later, under a pod of each
      runtime with a nonstop printer and one at a line a second: no gap
      and no repeat in any of the four logs, at 64 KiB and at 1 MiB.
      The nonstop printers blocked 0.1 and 0.3 s after the kill at 64
      KiB, and 1.7 and 4.4 s at 1 MiB.
    - a FIFO's buffer counts against the user who opened it first, the
      relay here. A thousand grown to 1 MiB left no other user with
      small pipes, the relay being exempt.
    - the relay's open for reading and writing was refused with the
      FIFO's mode at `0640`, and taken at `0660`.
    - a printer at full speed cost the copying thread a core, writing
      1.1 GB/s or dropping 3.6. Dropping what passed 1 MiB/s cost the
      same core; not reading past it cost 0.08 s of CPU in 15 s, the
      printer blocked.
    - the cap as two files of half its size each, numbered: a follower
      woken by a watch on the directory read 1,139,000 lines under runc
      and 537,000 under gVisor with no gap, across 15 and 6 switches. A
      follower three seconds a file behind missed whole files.
    - a pod removed while it printed: the relay read what was queued,
      closed the FIFO and left the files.
    - output and errors written turn about came out of order about one
      line in ten, through the FIFO as into a file.
    - containerd restarted under a printing pod left no gap, and an
      exec's output appeared in no container's log.

    Not run: a FIFO each for output and errors, or the shim's own speed
    of copying.
38. **The plan's gVisor pod on a newer gVisor.** gVisor 20261123.2
    against containerd 2.4.1, after 20261123.1 moved the runsc shim to a
    newer way of starting that puts every container of a kubelet's pod
    in one shim whatever the grouping setting.
    - spike 28's pod, made through containerd's plain API with the
      sandbox annotations, still had one shim with `grouping = true` and
      three with it unset, on the new release as on 20261116.0, and one
      sandbox and a working pod either way.
    - on the new release, as on the old: exec into each container, each
      one's output in its own file, an exit event for one killed, that
      one started again alone, the memory limit from netshim's spec,
      host sockets held to netshim alone, and a root size on each
      container.
    - the fastest start order took 220 ms at the median against 209 on
      the old release the same day, within the run's spread, and the
      first dial got through 15 times of 15.
    - containerd restarted under a running pod found its containers,
      and a restarted node program took the pod up again.
    - a pod started under 20261116.0 went on working with the binaries
      replaced under it: its old shim drove the new `runsc`, exec
      worked, and a container was killed and started again into the old
      sentry.
    - a pod of four containers, three of them from an image of 70
      layers, each killed and started again: on 20261116.0 a container
      that should have been running was stopped in 5 of 12 checks, and
      on 20261123.2 in none of 135 restarts. gVisor's own fix for it is
      20261123.2's one change.
    - runsc already takes a sandbox with no first container
      (`--no-root-container`), and its shim does not yet ask for one
      through containerd.

    Not run: 20261123.1 itself, a checkpoint across the upgrade, or
    netshim's own image with many layers.

39. **Which systemd the relay's units work on.** Spike 27's units,
    unchanged, in a container booting each distribution's own systemd:
    239 (AlmaLinux 8), 243 (Fedora 31), 245 (Ubuntu 20.04), 247 (Debian
    11), 249 (Ubuntu 22.04), 252 (Debian 12 and AlmaLinux 9) and 255
    (Ubuntu 24.04).
    - from 243 up, on every one: the socket bound in the netwall's
      namespace and nowhere else, the relay answered a pod's query over
      UDP and TCP on the sockets it was handed, and the early unit came
      up ahead of `sockets.target` with no ordering cycle. systemd's
      notes give socket units a namespace from 242, which was not to
      hand.
    - 239 logged `Unknown lvalue 'NetworkNamespacePath'` and bound in
      the host's namespace. With the resolver's address on the netwall's
      loopback alone the bind failed and the relay never started; with
      it on the host's loopback too, the socket came up active in the
      host's namespace.
    - a unit with a watchdog of 10 seconds whose notify stopped was
      killed and started again on every one, 239 among them.

    Not run: 242 itself, or a host with no systemd.

    The socket unit is not what is built, so of this spike only the
    watchdog bears on a host now.

40. **What the netwall is still to learn of a host.** Spike 11's rig, in
    network namespaces, with the plan's listing as the netwall.
    - packets with IP options: a record-route ping was dropped by the
      options rule, and source-routed ones by the kernel ahead of it,
      or by the rule where the kernel was set to take them. None
      reached a far end. A pod's throughput was the same with the rule
      and without, 16 to 17 Gbit/s.
    - `denied` holding an address and a prefix: both pods were dropped
      at both, and an opening gave one pod one address and port there
      and nothing else.
    - TCP, UDP and ping passed to a public address, with their replies.
      GRE, IP in IP, protocol 41 and ESP were dropped, five of each,
      and all twenty reached the far end with the last rule as it had
      been.
    - a new namespace had `accept_source_route` off, `accept_redirects`
      off for `all` and on for `default`, and `send_redirects` on for
      both. A veth made with only `all` set to 0 still sent redirects
      by the kernel's rule.
    - the host's subnet in `nodeaddrs` in place of its address alone:
      a neighbour and the gateway's own service, both reached before,
      were dropped; an opening passed one pod to the neighbour; the
      internet still left by the gateway. A broadcast to the subnet,
      which only the host's own table had stopped, was dropped at the
      netwall.
    - a set of every route the host sends out of a device that carries
      no default route, read from every routing table and followed over
      netlink: without it both pods reached services behind a tunnel in
      the main table and one in another table; with it neither did, an
      opening passed one pod to one of them, and everything public
      still passed. It stayed in force with its follower stopped. A
      route added meanwhile got through, and a rule in the host's
      `forward` chain against what leaves by no uplink caught it.
    - that follower applying each message as it came took 4 s for 300
      routes; taking all that was queued first, 57 ms. The kernel's
      usual buffer overflowed at 300 routes at once, and a read of
      every table again left the set right each time.
    - a default route in a tunnel's own table sent the host's replies
      to the pods into the tunnel, and every pod's connections stopped,
      until a rule sent the pods' range to the main table first.

    Not run: a real WireGuard or Tailscale device, a network manager's
    own changes, or a cloud host's public address that is on none of
    its interfaces.
41. **How a carried connection ends.** The spike's netshim and relay
    with three rules for an error in their copying, each run against
    spike 19's reply in flight and against spike 31's restarts with no
    ping, under runc and under gVisor:

    | Rule | Replies lost in 1,000 | Calls left hanging |
    |---|---|---|
    | A failed write ends its direction, a failed read ends both | 0 and 0 | 0 of 59 and 0 of 59 |
    | Any error ends both | 31 and 144 | 0 of 59 and 0 of 59 |
    | An error ends its direction alone | 0 under runc | 12 of 19 and 2 of 28 |

    On a unix stream socket whose far end wrote a reply and closed with
    bytes unread, the whole reply was read before the reset 4,000 times
    of 4,000, by `read` and by `splice`, the reply written ahead of
    those bytes or racing them.

    Not run: the same over TCP.
42. **IPv6 at the netwall.** A pod, the netwall and a host as three network
    namespaces, spike 40's table loaded in the netwall, and what the real
    netwall has none of given by hand: IPv6 addresses, routes and every
    neighbour, since the netwall's `input` chain drops neighbour
    discovery. One IPv6 TCP connection from the pod to the host under
    each setting:

    | In the netwall | The pod's connection |
    |---|---|
    | IPv6 forwarding off, a new namespace's default | dropped |
    | Forwarding on | crossed the netwall, and the host answered it |
    | Forwarding on, `meta nfproto ipv6 drop` first in the chain | dropped |
    | Forwarding on, no such rule, `disable_ipv6` set | dropped, the netwall holding no IPv6 address |

    Not run: pamird's own table, or a pod sending from a link-local
    address.
43. **A gVisor pod's host threads.** The plan's pod under gVisor
    20261123.2 (systrap), its workload making sleeping processes or
    threads until something stopped it, the sandbox's cgroup read as it
    went:

    | | Host tasks | Pod memory |
    |---|---|---|
    | A sleeping guest process | 2 | about 351 KB |
    | A sleeping thread of one process | 0 | about 33 KB |
    | A 1 GiB pod, at the OOM kill | 5,038 | |
    | A 2 GiB pod, at the OOM kill | 12,038 | |

    So a pod reaches about 6,000 host tasks per GiB of its limit before
    the OOM killer stops it, against `threads-max`'s RAM / 128 KiB
    (about 8,200 per GiB of RAM). A pod crossing a host `pids.max` of
    8,000 had its whole sandbox die, every container exiting 128 with no
    OOM event. A parallel test run peaked at 184 host tasks.
    `RLIMIT_NPROC` from the spec refused `fork` and `pthread_create` with
    `EAGAIN` inside the sandbox, uid 0 included, the pod carrying on.
    gVisor's own cgroupfs did too, given `CAP_SYS_ADMIN` in the guest.
    runsc puts the spec's `pids.limit` on the host cgroup only. systrap
    kills a guest process at its 4,096th thread. Under runc, `pids.max`
    refused `fork` with `EAGAIN`, the pod carrying on.

    Not run: pods above 2 GiB, worked out from the slopes; `RLIMIT_NPROC`
    spread over several uids by a root holding `CAP_SETUID`; a pod with
    swap, every run having had none.

44. **Where an unpack's time goes, parallel layers, and EROFS.**
    yaac's server image (11 layers, 412 MB gzip) on containerd 2.4.1.
    Pamir's own unpack spends one core creating files: about 38,000
    entries, each a stat, unlink, create, write, chown, chmod and
    utimes. It spends 12% feeding `unpigz` and 10% on SHA-256, and makes
    138 `fdatasync`s. With zstd layers it takes 7.9–8.7 s against gzip's
    12.3–16.5 s, because containerd decodes zstd on other cores.

    Parallel unpack is the transfer service's `max_concurrent_unpacks`
    (default 1), where the snapshotter declares `rebase`. overlayfs
    does, unless containerd runs in a user namespace. Layers are applied
    at once, then committed in order with `Commit`'s `parent`. At 11 it
    took 8.9–10.1 s against 12.4–13.7 s sequential; 4 gave nothing. The
    largest layer bounds it. The chain-id keys, the collector's label,
    the tree, user-mapped pods under gVisor and runc, a joined pull and
    a killed one all held. Pamir's own unpack could do the same through
    the snapshots API, handing Diff.Apply overlay-shaped mounts so
    whiteouts survive.

    The EROFS snapshotter and differ need erofs-utils 1.7 or later and
    the module loaded before containerd starts. They unpacked in
    11.3–11.6 s, or 7.5 s parallel, with half the CPU, twice the writes
    and the same disk. A gVisor pod fails on it (an empty root), and so
    does BuildKit with `unpack=true`. A user-mapped root can't write the
    snapshotter's fixed-size layer. runc pods and collection work. Cold
    reads of the image's small files took 4.1–4.5 s against overlayfs's
    29–30 s; warm reads were the same.

    Not run: zstd with parallel unpack; Pamir's own unpack in parallel;
    gVisor's own EROFS root; verity.

45. **The control connection with no retry timer.** Two ways tried in
    the spike's relay and netshim. A: each end dials once at its own
    start. B: only the relay dials, through `ingress.sock`, learning of a
    later netshim from a watch on the pod's directory. There were 5 and
    500 pods, under gVisor and runc.

    | | Today's retry | A | B |
    |---|---|---|---|
    | Every control connection back after a 2 / 6.5 / 9 s outage | 0.95 / 4.65 / 2.15 s | 1–10 ms (5 pods), 58–91 (500) | 1–5 ms, 67–115 |
    | netshim with no relay for ten minutes | 949 system calls | none | none |
    | The relay's first wake, 1,000 pods | 56–63 ms | 58–84 | 39–58 |

    No order of the two starts left a pod without a connection: 1,000
    trials each way and 2,000 with the gap swept through zero, 800 in real
    pods, netshim restarted alone 100 times each, the relay killed every 1.5 s while 40
    pods started. Broken on purpose by 3 ms, A missed 158 of 500 and B 110.
    Under A both dials got through 12 times in 2,000, and netshim kept the
    newer connection.

    A hung netshim or one that never accepts held nothing up. Its dial
    queued and a resumed pod took it, while a dial into a full backlog was
    refused and nothing redialed it.

    After a restart, under A and B a caller was sent its list before
    the targets had reported. It removed every file and bound them again:
    0.3 s under runc, up to 1.0 s under gVisor with 500. The relay holding
    upstreams' lists until the netshims it dialed had reported, at most
    500 ms, left every file in place.

    netshim's timers, besides today's retry: the 15 s header read on each
    connection into `ingress.sock`, and a 1 s tick on every stalled
    transfer, which counts toward the 60 s only once the sender has
    closed.

    Each lets a pod keep the relay busy: B with renames its watch reports,
    A (and today) with connections to `control.sock`. From a gVisor pod,
    renames kept the relay 90% busy against 19% for connects, with round
    trips' median unmoved. At host speed, as a runc pod could, connects
    took the whole thread and raised the median tenfold, while renames did
    not move it.

    A status file per pod from the relay, carrying the start's token,
    "applied" or "failed" with why, and under B "netshim ready", made no
    start slower: 209–217 ms against 217 under gVisor, 158–162 under
    runc, acknowledged 0.3 ms after the pod's file. A failed apply failed
    the start with the relay's reason. A relay back within the 30 s let
    the start through, as did one killed between "applied" and "netshim
    ready". An earlier start's status was never taken, where
    the socket watch took an earlier `egress.sock`. pamird read it beneath
    the directory, refusing a link, a FIFO, a large file and a second
    link.

    The spike would build B, with the status file.

    Not run: netshim redialing once when its connection drops; a bound
    on B's flood; more than 1,000 pods.

46. **What a thread costs under the lock, and what bounds tokio's
    blocking pool.** A stand-in on tokio 1.54.1's current-thread
    runtime with the plan's features, built against glibc 2.28 as
    `pamir` is and for musl as netshim is, run on glibc 2.43 and 2.28,
    as units of systemd 259 and 239 with `TasksMax=16` and
    `LimitMEMLOCK=infinity`:

    | Each thread beyond the loop, locked | Rust's default, 2 MiB | 1 MiB | 256 KiB | 64 KiB |
    |---|---|---|---|---|
    | glibc, `MCL_CURRENT \| MCL_FUTURE`, glibc's arenas | 2,192 kB | 1,168 | 400 | 208 |
    | glibc, `MALLOC_ARENA_MAX=2` | | | 284 | |
    | glibc, `MALLOC_ARENA_MAX=1` | | | 268 | |
    | glibc, with `MCL_ONFAULT` | 14 to 22 kB | | | |
    | musl, `MCL_CURRENT \| MCL_FUTURE` | 2,066 kB | 1,042 | 274 | 82 |

    A thread of tokio's blocking pool costs what a `std::thread` of
    its stack does. The whole stack is locked when the thread starts,
    used or not. glibc keeps an ended thread's stack, locked, for the
    next, and with its arenas at the default each thread's arena, which
    counts 64 MiB against the memlock limit. Under the lock no arena
    gave back what was freed in it (`madvise` refused, and
    `malloc_trim` with it), and the main heap only by `brk` from its
    top: four threads taking turns at 16 MiB left 70 MB locked with an
    arena each, 21 MB with two, and 4 to 6 MB with one. Two threads
    allocating at once on one arena ran 4 to 14 times slower; on two,
    the main thread and one other ran as fast as with an arena each.
    `MALLOC_ARENA_MAX` and `GLIBC_TUNABLES` in the unit did what
    `mallopt` did, for the relay's user and capability too. Under a
    memlock limit of 64 MiB, a thread other than the main one
    allocated 300 times slower, glibc retrying an arena on every call.

    In a cgroup of 48 or 64 MiB that a hog kept at its limit, nothing
    touched once was read in again under the lock, either way. Unlocked,
    a stand-in's file-backed pages were dropped and read back at up to
    16 ms a fault, and its stack pages swapped out and read back at up
    to 23 ms. Under `MCL_ONFAULT`, a stack page's first touch took 1 to
    3 µs, and once 8 ms. A 4 MiB file mapped the way code is took a read
    of up to 11 ms for each 128 KiB when first touched, and 18 to 49 ms
    for all of it. Without `MCL_ONFAULT` the cost moves to the start:
    mapping the file took 16 to 68 ms, and starting a 2 MiB thread 16 to
    21 ms.

    At 16 tasks, a refused thread is `EAGAIN`: `Builder::spawn`
    returns it and `std::thread::spawn` panics. `spawn_blocking` past
    the limit queues on the pool's threads and completes, as it does
    past `max_blocking_threads`, and panics only when no pool thread
    is alive to take it. Nothing hung.

    Idle and busy (200 connections, file writes through its thread,
    500 signals, a child process), the stand-in held its loop and its
    one thread. Only a host name looked up started a pool thread, one
    for each lookup at once up to the cap, and each was gone 10 s
    later. File work like the relay's used under 8 KiB of stack, and
    SQLite statements like pamird's 16 KiB.

    Not run: a machine short of memory as a whole; Pamir's own
    programs.

47. **The netwall's table loads, its follower, and a dead pod's
    connection records.** The plan's two tables, `nft` 1.1.6 on Linux
    7.0, in network namespaces under `rootlesskit`, with `opened`
    holding up to 90,000 entries.
    - A whole load took 10 ms empty, 27 ms at 1,000 entries, 126 ms at
      10,000 and 1.2 s at 90,000. An entry added in place took 4 to
      12 ms at any size, and one removed from an interval set as long
      as a whole load or longer: 100 removed in one run took 1 to 15 s.
    - A replacement in one transaction let packets through at every
      size, an empty table among them: for a moment the new rules were
      in force while the new interval sets matched nothing, and a
      pod's packet to a non-public address met the last rule and
      passed. With a listener subscribed the moment lasted about
      1.5 µs an entry, 17 ms at 10,000. Changes in place let nothing
      through and dropped nothing.
    - A successful `nft -f` was one transaction and one step of the
      generation, and a refused one none. Over a million transactions
      the generation never went back, and every gap came with
      `ENOBUFS`. A follower that counted its own loads, or went by the
      generation, loaded without end once a load's own events passed
      the kernel's usual buffer of 213 KB, about 900 entries; with the
      buffer forced to hold a whole load, the one that went by the
      generation was right in every case and stopped when the foreign
      changes did. A table owned by its socket (`flags owner,
      persist`) shut out every other change but needs Linux 6.9, and
      made other tools' restores of the whole ruleset fail.
    - A pod removed with a connection open left its records, five days
      for an established one, and the server's late data and a late
      datagram reached the next pod given its address. Deleting the
      records in the netwall's namespace stopped every late reply, and
      in the host's freed its table. Records deleted while the veth
      stood came back within 2 s, and none after it was gone. A dump
      filtered by the kernel to the address, and a delete for each
      record by its tuple and id, took 4 ms in a namespace with 1,000
      other records and 73 ms with 262,144, on kernels from 5.8.

    - A table in force brought to what was rendered, with packets
      flowing and changes back to back: loaded whole under a second
      name and the old one deleted in a second transaction, nothing was
      let through at any size, and 0.03% to 0.45% of the allowed
      packets were dropped while the swaps ran with an interval
      `opened`, none with a hash one. The deletion took 7 to 30 ms. On
      the host, two `nat` chains at once masqueraded a new connection
      once, and every connection record and flow outlived the old
      table. Kept and rewritten in one transaction, every chain and set
      flushed and filled again, nothing passed and nothing dropped, but
      a set's type or a chain's hook cannot change that way. A follower
      of the generation that counted its own two transactions and
      watched both names passed every case.

    Not run: a buffer above 8 MiB, which a user namespace cannot set.

## Not planned, for now

- **An exec that brings its own program.** Pamir's exec runs a path in
  the container. A caller that must run something the image does not hold
  enters the sandbox itself, as yaac's mountd does today: from an operator
  pod with the host's process namespace and the runtime's own exec. For
  runsc that is the namespace's state directory
  (`/run/containerd/runsc/<namespace>`), where each container's state
  holds its spec, whose annotations name its pod and container.
- **Changing a running pod's connections.** An API call that adds an
  upstream or an egress proxy to a pod already running: the relay would
  bind the new socket from its file, and netshim would have to notice
  the change and bind its end, or be added to the sandbox late, which
  gVisor allows. Until then a pod's connections are what it started
  with.
- **Upstreams by label.** An upstream that leads only to the pods of a label,
  narrowing which pod a caller may name on each connection. Choosing
  among those pods for the caller is a Service, and is refused.
- **Health and metrics.** They are to be on socket files under
  `/run/pamir` and on no port ("Networking"). Their format, their paths
  and the group that reads them are not designed. The relay's counts
  wait on them ("The relay counts what it carries"), and the
  registry's unit lets it bind nothing under `/run/pamir` outside
  `/run/pamir/ns`.
- **Changing a program's log level while it runs.** The level is read
  at a start, so changing it is a restart, which for the relay ends
  the connections a person would turn the detail on to watch. The
  logging library can swap a filter in a running program. What would
  set it, a call of pamird's API or a file pamird writes for the other
  two, is not designed.
- **Replacing the relay** without dropping the connections it carries.
  It is a follow-up of its own, docs/plans/pamir-relay-handover.md: the
  relay becomes the newer one in place and hands it every connection.
- **A user range for each pod**, as Kubernetes gives a pod in a user
  namespace, in place of one block for a namespace. The kernel's limits
  for one user, the pipe allowance among them, would then be each pod's
  own, and a pod's workload would run as a host user nothing else is.
  The files a pod mounts keep one owner only if each host path is mounted
  id-mapped, which NFS does not support, and a program that binds into a
  pod after it starts, yaac's mountd, would have to map its binds the
  same way.
- **Taking a message of another release's schema.**
  pamird and the relay compare the hash of the relay API's schema, and
  work together only where it is the same: a release that changes it
  restarts both ("What a restart costs"). A netshim is older than either
  for as long as its pod
  runs, and the relay speaks its version until then ("The hop between
  netshim and the relay is a format of Pamir's own"). Replacing the
  netshims of running pods when that format changes, so that the relay
  need keep only the version before, is not planned either.
- **An egress proxy handing a connection back.** Once it has decided,
  the egress proxy could return the socket it has connected onward to
  the relay, which would move the bytes inside the kernel and leave the
  egress proxy out of them. It needs a second protocol between egress
  proxy and relay, cannot work for an egress proxy under gVisor, and
  waits for a measurement that shows the need.
- **A registry kept from containerd's socket**, under a user of its own,
  speaking the protocol and asking pamird to read and write the
  store. It would keep a parser's fault from being root's, at the price
  of every pushed byte passing through pamird, and so of a
  slower push and the API's callers waiting on it again (spike 22), and
  would not contain a wrong decision about a token.
- **Carrying UDP for a `none` pod.** The format between netshim and the
  relay would take a kind for one, and a stamp has a datagram form, so a
  flow, the datagrams between one port in the pod and one destination,
  could ride a stream of its own with each datagram behind a two-byte
  length, closed when idle as a NAT forgets a mapping. PROXY protocol
  says nothing of carrying datagrams over a stream, so that framing
  would be Pamir's and a stock proxy could not be its egress proxy.
  Every datagram would cross user space.
- **The memory rules.** Working out each pod's swap from its request and
  the machine's, and killing the pod furthest over its request under
  pressure, are yaac's today (docs/cluster-setup.md "Memory pressure").
  They are general enough to move into Pamir once they have run there
  as pods.
- **Unpacking an image's layers at once.** containerd's transfer service
  does it when asked (`max_concurrent_unpacks`), and with all eleven
  layers of yaac's server image at once the unpack took 8.9 to 10.1 s
  against 12.4 to 13.7, the largest layer bounding the rest (spike 44).
  Pamir's own unpack makes the snapshot calls itself and would have to
  copy a step containerd's source marks as temporary, without which a
  layer's deletions are lost. A quarter off a wait that is no pod's
  start does not earn that. It is worth another look once containerd
  has settled it (its issue 13053).
- **containerd's EROFS snapshotter**, which makes a layer one image file
  and mounts it. It does not run the plan's pod (spike 44): a gVisor pod
  on it sees an empty root, BuildKit cannot build into it with
  `unpack=true`, and a user-mapped pod's root cannot write its writable
  layer. It unpacked no faster a layer at a time. What it had was cold
  reads: an image's 28,570 small files in 4.1 to 4.5 s against 29 to 30
  on overlayfs.
- **Name allowlists for `internet` pods**, much later and only for a
  user who needs them. The netwall could take a per-pod set of allowed
  addresses filled from the pod's DNS answers, as Cilium's FQDN policy
  does, giving kernel-speed UDP under a name allowlist. It binds
  addresses, not names, so a name sharing an address with an allowed one
  gets through; yaac's pods do not need it, since its `internet` pods
  reach any public address and its sandboxes go through an egress proxy.
- **Memory requests, or a limit on a namespace's pods together.** A pod
  has a memory limit, its spec's or its namespace's ("A pod's memory
  limit is on a cgroup of the pod's"). Pamir has no requests, and no
  cgroup above a namespace's pods to hold their sum: what a machine's
  pods may ask for together is their caller's to count.
- **A system-call filter of a caller's own.** A runc pod has Pamir's
  default or, as an operator pod whose spec says so, none ("The pod runner"). A profile for each
  pod is a second language of policy, for a pod that could run under
  gVisor in its place.
- **Roles, read-only access or quotas** within a namespace.
- **Upstreams for a program on the host.** A pod's socket is reached by a
  pod, or from the host through a port Pamir's config publishes. A
  namespace's manager that runs on the host, a test's runner say, reaches
  its pods by exec and their logs, and anything more through a pod it
  starts.
- **Management from another machine.** Every socket is local, so install
  and anything else that uses one runs on the control node. If that is ever
  not enough, the standard addition is forwarding the sockets over ssh, as
  Docker contexts and `podman --remote` do, which needs no authentication
  of Pamir's own since ssh is it; an HTTPS listener with client
  certificates or pinned keys, as Incus and Kubernetes have, is the
  heavier one.
- **The host's table owned by pamird**, which a newer kernel offers, so
  that another program's flush skips it. It would spare `internet` pods
  the loss of the internet between a flush and the reload.
- **A token helper for operators.** `sudo pamir token --namespace <name>
  --scope <repo>:pull,push --ttl 1h`, with Pamir generating and keeping a
  namespace's private key root-only and minting tokens for whatever scopes
  the operator names. The operator still chooses the scopes, so Pamir
  decides nothing, and a user with no token service of its own, or a test,
  gets tokens without one. yaac does not need it, since its server issues
  its own.
- **Per-repository anonymous reads** in a namespace's config: repositories
  any caller the registry's socket admits may pull without a token, for
  content that is not confidential, such as shared base images. yaac does
  not need it, since its builds pull their parents with their tokens.

## What it changes elsewhere

- The `pamir` driver is built on this plan, and its stage 7 on
  docs/plans/pamir-multi-node.md (docs/plans/off-kubernetes.md).
- Under the `pamir` driver the proxy is the egress proxy its sandboxes
  name and the server reaches their `stream` sockets through an
  upstream, where under `k8s` both go through netd. netshim and the
  relay move into Pamir.
