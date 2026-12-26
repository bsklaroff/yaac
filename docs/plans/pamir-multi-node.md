# Pamir on several machines

A proposal, not built, and a follow-up to docs/plans/pamir.md, which it
builds on. Its first spike has run, between containers on one machine
("Spikes"). It adds nodes to Pamir behind the same API, so the
`pamir` driver gains machines without changing how it starts, watches or
reaches a pod.

## What it adds

| Job | Today |
|---|---|
| Machines join and leave, and their capacity is known | kubelet registration, the Node object |
| A machine is chosen for a sandbox | the scheduler: memory request, the workspace pool's taint, a release's node pin |
| The server and the proxy reach a sandbox on another machine | the pod network, then netd's relay |
| A machine has the image a sandbox needs | the in-cluster registry and containerd's pull |
| Machines are added when a sandbox does not fit and removed when empty | cluster-autoscaler with its Hetzner provider |
| A disk follows the sandbox that mounts it | CSI, for a volume's claim |

## The control role

**One control node, and no consensus.** yaac already has one server, one
database and one proxy on one machine. Pamir's control role sits there,
in the pamird that also runs that machine's pods, and may be a single
point too, as long as its being down stops no pod. A node keeps its
own pods' records and runs them with the control node out of reach (docs/plans/pamir.md "A node is the record of its
pods, and the control role of what was asked").

**The control role's database is what several machines add most to.**
On one machine it holds Pamir's config and each pod's spec and
placement. Here it also holds the node list and every join token, spent
or not, and a placement names a node.

- **A placement is committed before its node is asked to start the
  pod.** A pod's name runs in at most one place, and a node that cannot be
  reached cannot be asked what it runs. A control role that restarted
  while a node was cut off, and knew its pods only from the nodes, would
  let one of that node's pods start elsewhere under its name. With the
  placement in its own database it holds the name until the node is
  fenced or declared dead ("A pod's name runs in at most one place").
- **A node's connection made again is a comparison**, the one a single
  machine makes when pamird starts (docs/plans/pamir.md "The two roles
  agree by comparing, at each full sync"), and it covers one case more
  with no rule of its own: a pod the node has, which the control role
  has since placed elsewhere, is not asked of that node, and is stopped
  there before anything of it is carried.
- **The keys are not in it.** The control role's private keys are files
  of root's, so a copy of the database is not a copy of them. The
  database still holds every pod's spec, and a copy of it is kept as
  one of a secret.
- **It is the one thing here to keep a copy of.** Nothing in it is taken
  again from the nodes: a pod the control role has no record of is
  stopped (docs/plans/pamir.md "An empty control database is nothing
  asked for"). So a control node that starts on an empty database
  stops every pod on every node that reaches it, and one put back from
  an older copy stops every pod started since that copy. Without the
  node list every worker also joins again.

**The same programs, and pamird's two roles.** Every machine runs the
same pamird and relay (docs/plans/pamir.md "Three programs"), and its
config says which of its roles pamird runs, as `k3s server` and `k3s
agent` or Nomad's server and client do. The control node's runs both: the
worker role for its own pods, among them the operator pods placed on it
(yaac's server, proxy, router and tunnels), and the control role, and it
alone runs the registry. A worker is a machine whose pamird runs only
the worker role: it dials the control node with its join token and
identity, and runs its relay, its netwall and the pods placed on it. The
control role reaches its own node through the in-process link
docs/plans/pamir.md describes and a worker through that worker's
connection, behind one interface, so the control node's pods are pods on
a node like any other.

The API and its sockets stay on the control node, and so does the control
role's private key.
Workers hold no control credentials and get no API socket, so a worker,
compromised or not, can start, stop or list nothing.

## Nodes

**Nodes dial out, into a tunnel.** A node joins once with a join token
and gets an identity of its own. From then on it holds a WireGuard tunnel
to the control node, which the kernel keeps: the node sends to the
control node's address, and a keepalive every 25 seconds holds the way
back open through a NAT, whose mapping is otherwise gone in a minute or
two (spike 1). So the
control node never needs a node's address, and a node behind NAT, an
autoscaled server and the VM on a Mac all join the same way. Everything
between the machines runs inside the tunnel: pamird's
connection to the control role, over which the control role makes its
calls (docs/plans/pamir.md "One path for one machine and for many"), and
every connection the relays carry ("Connections between machines").
A node's connection to the control role carries one sync stream, as the
relay's to pamird does, and the node dials again once it ends. On one
machine the pipe carries one stream after another, since both its ends
are pamird's own, but a node may be taken over, and what it did not read
of a stream would stay in the control node's memory.

**Identities are pinned keys, with no certificate authority**, which is
WireGuard's own model: each machine has a key pair and accepts only the
peers whose public keys it holds, each tied to the tunnel addresses that
peer may use. Every tunnel runs to the control node, the only party that
checks a node's identity, so a list of keys does what a CA would without
its root secret, its expiry dates or its dependence on clocks:

| Credential | What it is | Who holds it | What it grants |
|---|---|---|---|
| Join material | the control role's address, a join token (a random secret good for one join), and the fingerprint of the certificate its join listener shows | the first-boot user data of the one machine the token was made for | becoming that worker node, nothing else |
| A node's key | a WireGuard key pair made on the node, whose private key never leaves it | each node, root only | being that node's end of the tunnel, its address there, and so speaking for the pods placed on it |
| The control role's keys | its WireGuard key pair, and the key of its join listener | the control node, root only | being the control role to every node |
| The node list | each node's id, name, public key and tunnel address | the control role, in its database | the one record of which nodes may connect |
| The cloud's token | what the cloud's API takes to create and delete servers and disks | the provider, a program of its own ("Providers"), and nothing else | growing, shrinking and fencing the fleet |

At join the node makes its key pair and sends the token and its public
key in one request to the control role's join listener, over HTTPS whose
certificate it checks against the fingerprint, so no impostor can enroll
it. The control role adds the key to the node list with a tunnel address
of its own, and answers with that address and its own tunnel key. That
request is the only thing Pamir ever sends outside the tunnel. The
shared filesystem's own traffic is another matter, and not settled
("Not planned, for now").

- **Removing a node** removes its key, and the kernel then takes nothing
  from it, so it can open nothing more. The kernel ends nothing that was
  open, though: a connection from a removed node would stand, silent,
  for good. So the control node's relay closes every connection from a
  node's tunnel address when the node is removed, and the relays set a
  keepalive and a send timeout on connections between machines, which
  closes what the far end can no longer answer within seconds (spike
  1).
- **Each node has an id**, a UUID the control role makes when the node
  joins, as each pod and each namespace has. A record that refers to a
  node names it by the id, so a node that joins under a removed node's
  name is never taken for the earlier one.
- **The keys in use change by themselves.** WireGuard agrees new session
  keys every few minutes, so what was recorded is not opened by a key
  stolen later.
- **A node replaces its own key periodically**, sending the next one
  through the tunnel, which bounds how long a stolen key works, as expiry
  would.
- **The control role replaces its key** by announcing the next one to
  every node through the tunnel before switching to it.

**The tunnel has a network namespace of its own**, as the netwall has. Its
interface is made in the host's namespace, so its encrypted packets leave
by the host's network, and is then moved into one where only pamird and
the relay open sockets, which WireGuard provides for. Nothing else on the
machine reaches the tunnel's addresses, and no pod has an interface that
could.

On one machine the relay holds no capability that lets it enter a
namespace (docs/plans/pamir.md "Three programs"). Its listener in the
tunnel's namespace pamird can bind for it and hand over, as it does
the resolver's sockets in the netwall's. A dial there has to be made from inside: by a thread
that entered the namespace before the relay gave the capability up, or
with the capability kept. Neither is chosen. TLS between the relays
needs neither, which counts for it beside its speed ("Connections
between machines").

Join tokens and nodes are made, replaced and removed through the admin
socket. Tailscale works the same way and on the same tunnel: its devices
and its coordination server identify by keys the coordinator distributes,
and a CA appears only in the HTTPS fetch of the coordinator's own key,
the part the fingerprint plays here. A CA would earn its place only with
parties that must check identities without asking the control role.

**A join token is one machine's, and not enough on its own.** A provider
has a token made for each node it creates, bound to that server's id and
spent at its join, so a node template holds none and a token read later
joins nothing. An operator has one made the same way for a machine
joined by hand. An autoscaled worker's token still sits in its
first-boot user data until then, which a cloud's metadata service
serves. So a provider also checks at join that the machine is the one it
created, by matching its server id and address through the cloud's API.
A stolen token then adds no rogue worker. Sandboxes have no interface to
read metadata with, and the netwall drops it for `internet` pods.

**A node speaks only for its own pods.** Every connection a node holds
comes from its tunnel address, which the kernel takes only from the
holder of that node's key, and the control role knows where each pod
runs because it placed it. A carried connection's header names its pod,
and it is delivered only if that pod is placed on the node whose address
it came from, which the control node's relay checks against the
placements it is told; a status report or an exec is accepted only for
that node's own pods. A compromised node can lie to Pamir about its own
pods and no one else's. What it can reach on its own is more: it mounts
the shared filesystem ("Storage and images"), so its root reads and
writes every project's files there, as a node of the cluster can today.
Workers connect only to the control node, so none reaches another
directly.

**A pod's name runs in at most one place.** A node whose pamird has
been away longer than a restart takes is reported as unknown, never
rescheduled from. Its pods may be running still, with the shared tier
mounted, so their names stay held: a start of one of them elsewhere is
refused, naming the node, until that node is one of two things. A removal
asked of one waits as long, and the pod is listed as being removed on a
node that is unknown.

- **Fenced.** The provider has powered it off. A start that meets a held
  name asks for this itself where Pamir's config lets it for that node, the
  operator's choice, since powering a machine off stops every namespace's
  pods on it. It is how a disk is moved off such a node ("Storage and
  images").
- **Declared dead**, by the operator through the admin socket, for a
  machine no provider can power off. It is the operator's word that
  nothing runs there.

Either way the node's pods are reported as lost with it and their names
are free. A node that comes back after that stops any pod the control role
has since started elsewhere, before it does anything else. Its relay may
reconnect before its pamird does, and carries nothing of such a pod
meanwhile: the control node's relay holds the placement that moved, and
refuses what the old one sends.

## Connections between machines

**What carries them is not settled.** This plan is written around a
WireGuard tunnel, which gives it its identities, its way through NAT and
its plain sockets, and which its first spike found too slow for what it
has to carry: everything between a worker and the control node shares
one tunnel, and that carried a tenth of a 10 Gbit private network
("Performance").
TLS between the relays is the other candidate. What follows describes
the tunnel, and holds for either wherever it says only that a worker is
known by where its connections come from.

Every carried connection between machines is an ordinary TCP connection
between the two machines' relays, inside the tunnel. The kernel encrypts
each packet beneath it, so a connection costs no handshake of its own
beyond TCP's, each end splices it as it would a local one, and one flow's
bulk holds up no other. Either relay dials: once a worker's tunnel is up
the control node reaches it there, so a flow that starts at the control
node's end, the server opening a workspace's stream say, is dialed from
that end.

Each opens with a header in the format netshim and the relay use
(docs/plans/pamir.md "The hop between netshim and the relay is a format
of Pamir's own"), in kinds of its own that carry what arrival says on
one machine and not between two: the namespace and the calling pod. It
is not a stamp. A relay writes stamps and parses none, and the spike
sent one here. Which stamps carry the calling node's field, and what a
node's name is held to, are settled with those kinds. Not designed.

A relay decides a connection from what pamird told it
(docs/plans/pamir.md "pamird is the only writer"), so a relay that
carries for a namespace's pods on other nodes needs something of those
pods. It needs only what others
match against and reach: whether a pod is an operator pod or a tenant
pod, its labels, its listeners with who may open each, and its node. Its
egress proxy, its upstreams and its containers are its own node's alone.
So a pod's message comes apart here into the part every such node is told
and the rest, and a caller list by label stays a rule and not a list of
pods, across nodes as on one: ten thousand pods are a few megabytes of
that part on each node that holds it. Not designed.

The connection between pamirds carries control messages only, as the pipe
does on one machine. So a restart of either pamird stops no flow
between machines and no new one, as it stops none on one.

It takes two open ports on the control node, a UDP one for the tunnel and
a TCP one for joining, and works through NAT, and all traffic passing
through the control node costs yaac little, since its proxy, server and
site router are there already.

Each node renders its own netwall from Pamir's config and its own
settings. It keeps the last of that config it was sent in its
`worker.redb`, so a node that boots with the control node out of reach still
has its netwall and starts again the pods whose `restart` is `always`,
whose records it holds (docs/plans/pamir.md "Pods are of two kinds").
Its `nodeaddrs` set, which on one machine holds the host's own
addresses (docs/plans/pamir.md "The netwall has a network namespace of its
own"), gains every other node's, public ones included, which no host's
`input` rule covers. The control role sends them to each node and
rewrites them as nodes join and leave.

## Placement

A function, not a service: given a request, pick the node with room that
matches its labels. A caller may use it or name a node itself. Two callers
placing at once can both pick the last free node; one is refused and tries
again. The control node's own operator pods are placed there because
their request names that node (yaac's server, proxy, router and
tunnels).

**One request may ask for a pod on every node**, as yaac's mountd and
memory pod are wanted: a pod on each node, handed to each as it joins.
That is for an operator pod and for a tenant pod alike, with whatever
`restart` it was given. docs/plans/pamir.md has every pod as one record
under one name of its namespace ("Every pod is one kind of record"), and
what such a request is there is not designed: what each node's pod is
called, how a restart, a new spec or a removal reaches all of them, what
a caller list by name makes of them, and what a node that joins later is
handed.

## Providers

Growing and shrinking is a provider's work: create a node from a
template, delete a node, power one off, and create, grow, attach and
detach a disk. Pamir asks for a node when a pod fits nowhere, and removes
one only when it holds no pod marked as not to be disturbed. Hetzner is
the first provider.

**A provider is a program of its own**, on the control node, under a user
of its own, as Kubernetes' autoscaler, cloud controller and disk drivers
are programs apart from its nodes. It holds the cloud's token, which can
create and delete servers, so that the token is not in pamird,
which is root and reads what builds send its registry. A fleet joined by
hand runs none, and a single machine is as it was.

The provider dials a socket pamird serves for it,
`/run/pamir/provider.sock`, not the admin socket, which is root on the
machine. Over it:

- **pamird asks**, and the provider answers: a node of this
  shape; this node deleted; this node powered off; this disk created,
  grown, attached to that node or detached; and whether a server joining
  with this id and address is one the provider created.
- **The provider asks for one thing**: a join token for the server it is
  about to create, bound to that server's id ("A join token is one
  machine's").

Every decision stays pamird's: that a pod fits nowhere, that a
node is empty, where a disk may attach, that a node is to be fenced. The
provider carries them out and decides none. While it is down nothing
grows, is fenced or has a disk moved, and what waits on those waits: a
start that needs a node, or a held name's node fenced, is answered as still
waiting, not as failed.

## Storage and images

Pamir still mounts only host paths. What is new is where they come from:

- **A shared filesystem is the operator's**, mounted once on every node at
  the same path, which Pamir passes into pods. yaac's global tier is one:
  on Hetzner the control node's NFS export, mounted by each worker's
  first-boot setup with today's options (NFSv4.2, `hard`, `actimeo=1`,
  delegations off) and with `nosuid` and `nodev`, which Pamir requires of
  every mount a namespace's pods reach (docs/plans/pamir.md "A
  namespace's pods are held to its limits"), in place of a volume driver
  mounting it per pod.
- **What lives on one machine stays a local path.** yaac's server-local
  tier is the control node's disk, or a cloud volume its infrastructure
  attaches and mounts at a fixed path, since the server never moves. A
  node-local tier is each node's own disk.
- **A disk that must follow a pod** is declared in the pod's spec, a disk
  and the path it appears at. Pamir places the pod only on a node the disk
  can attach to (a Hetzner volume attaches only within its location),
  has the provider attach it there, makes its filesystem on first use,
  mounts it, and passes the path in; at stop it unmounts and detaches it.
  The provider also creates, grows and deletes disks. yaac's project
  volumes are these, and yaac keeps which disk is whose in its database.
- **A disk is never attached to two nodes.** A node that goes unknown
  while holding one may still be writing to it, so Pamir has the provider
  power that node off before detaching the disk and attaching it
  elsewhere, and a node that comes back finds the disk gone with its pods.
  It takes about as long as Kubernetes takes to release such a disk from
  a node that stopped answering.

The NFS server trusts whatever uid a client claims, so a worker's root
is root on the export, and a worker is trusted with the whole shared
tier. Nothing in a pod is: sandboxes have no interface to reach it with,
`internet` pods' netwall drops every node's address that no opening names
for them, and a sandbox sees only the paths mountd binds in.

Images live in each node's containerd store, so a pod's image must be on
the node it is placed on. The control node's registry, served from its
containerd store (docs/plans/pamir.md "Images"), is what workers pull
from: each reaches it at a loopback port Pamir publishes on the worker
(`127.0.0.1:5000`), which the relays carry to the registry's socket as
they carry any flow. The worker's containerd pulls from localhost, so the
registry has no port on any network and the worker holds no token: the
node's identity authenticates the pull. It is not a pull of anything,
though. The control node's relay stamps each such connection with the
node it came from, and the registry serves that node only the manifests
and blobs of images that pods placed on it name, so a node pulls for its
own pods as it speaks for them. A pod is placed before its image is
pulled, so the first pull finds the placement there.

**The control node's store is the namespace's images; a worker's is a cache
Pamir keeps.** Install builds yaac's images there and builds push project
images there, so the image API addresses that store on several machines as
on one: listing, checking, unpacking, pulling from an outside registry
and removing all act on it. A worker's store is never the caller's to manage. Before
starting a pod on a worker, Pamir has that worker pull the pod's image by
digest when it lacks it, a `system` pod's included, which unpacks it
there as it lands, and it prunes each
worker's store of images no pod there uses that are gone from the control
node's store or long unused. A caller's view of its images is then the same
on one machine and on many, as today the main registry is the record and
each node's containerd a cache the image GC prunes.

## Performance

A flow between machines is spliced at both ends, as on one machine: its
sockets are plain ones, and the encryption is the tunnel's, beneath them.

**The tunnel is the limit, and it is low.** Between two containers of
one loaded machine a stream through both relays inside the tunnel
carried about 170 MB/s, where the same stream on one machine carries 2
GB/s and plain TCP between the containers 3.4 GB/s. The relays cost
nothing there: plain TCP inside the tunnel carried the same. Nor do more
streams add: a tunnel is one flow to the kernel, encrypted on one core,
which was full. Opening a connection took 1.5 ms at the median against
0.44 ms on one machine, most of it the tunnel's round trip on that
machine (spike 1). Each worker has a tunnel of its own, so the limit is
a worker's and not the fleet's, and two real machines may do better than
two containers sharing one machine's cores. It is the limit on all a
worker carries at once, though, and not on one flow: every sandbox's
connections to its egress proxy, every stream the server holds to a
workspace there and an image being pulled share it, since more streams
added nothing. TLS between the same two containers carried 630 to 800
MB/s through a tool that copies.

Which to build on waits for two measurements: the tunnel between two
real machines, and TLS in the kernel with the relays splicing. The mark
to meet is a 10 Gbit private network between a worker and the control
node, which a worker's flows together should be able to fill, an image
pull among them. A tunnel for each
worker cannot, as measured, and several tunnels to one worker raise the
total across streams but not one stream's. TLS gives each carried
connection a flow and a core of its own; it costs a handshake for each,
which a few connections a worker keeps ready to the control node would
spare, and those would also be how the control node reaches a worker
behind NAT.

A flow between two workers crosses the control node's relay. Two choices
stay open beyond that:

- **A pod's egress proxy may run on its own node**, so its egress leaves
  there rather than through the control node.
- **Workers may dial each other for a flow.** The control role then hands
  each node the peers its tunnel may accept, with the placements it
  already sends, as Tailscale's network map does, and each receiving relay
  makes the same placement check the control node's does.

## Testing

Several nodes on one machine for the e2e tier, as `--nodes N` gives today:
each the single-machine tier's privileged container (docs/plans/pamir.md
"Testing"), with its own network and mount namespaces and containerd, and
all of them on a test bridge, so each has an address of its own. It adds
to the single-machine tier exactly what this plan adds: the transport,
joining, the nodes' netwall set, the placement check, and a node's
connection dropping and coming back, by pausing or disconnecting its
container. Machine-wide kernel settings and the kernel itself stay shared,
the WireGuard module among them, so no test may depend on nodes differing
there.

## Milestones

1. **Several nodes.** Joining, node identities and the tunnel, the
   connection between pamirds, connections carried between machines inside the
   tunnel with the placement check, the
   placement function over capacity and labels, the rule for a node that
   comes back, and several nodes on one machine for tests.
2. **Providers.** The provider's program and its socket; creating and
   deleting nodes, and creating, growing, attaching and detaching disks,
   with Hetzner first; disks declared in a
   pod's spec, with placement by where they attach and fencing by power-off;
   the provider's check at join; and the rule for when a node may be
   removed.

## Spikes

1. **Carrying a socket between machines, in a WireGuard tunnel.** A
   pod's socket on one machine reached from a program on another over a
   connection between the relays inside the tunnel, in both directions,
   with the pod's name attached, and a connection stamped with a pod placed
   on another node refused by the address it came from. The worker
   behind NAT: the control node dials it once its tunnel is up, and again
   after an idle hour. The tunnel's interface in a namespace of its own,
   with nothing else on the machine reaching it. A removed peer's
   connections ending. Measure one stream spliced through both relays
   against the same on one machine, and the time to open a connection.
   Stop pamird at each end while a flow runs and while a new
   one opens.

   It ran between four privileged containers of one machine: a control
   node, a worker beside it, and a worker behind a router that
   masquerades.
   - The tunnel's interface, made in the container's namespace and
     moved to one of its own, carried everything, and nothing outside
     that namespace reached its addresses: not the machine's own
     namespace, a pod's, or the router. The relay ran there as
     `pamir-relay` with `CAP_SYS_ADMIN` and `CAP_NET_BIND_SERVICE`.
   - A pod on each worker reached an egress proxy on the control node,
     and a
     program on the control node reached a pod's socket on each worker,
     the one behind NAT included, each with the stamp in front.
   - Behind NAT with the keepalive at 25 s, the control node dialed the
     worker after 180 s idle; with the keepalive off, the mapping was
     gone and it could not.
   - A connection stamped with a pod placed on another node was refused
     by the address it came from. A worker that took another's tunnel
     address had its packets dropped by the control node's kernel. One
     worker could not reach another.
   - A removed peer could open nothing more, but its open connection
     stood after 90 s until the relays set a keepalive and a send
     timeout, with which both ends closed within 15 s.
   - One 2 GB stream, in MB/s: 2,000 through a relay and egress proxy on
     one
     machine; 3,450 plain TCP between the containers; 160 to 180 plain
     TCP inside the tunnel; 165 to 185 through both relays inside it,
     either way; 135 to 145 through the NAT; 170 to 180 in all for two
     or four streams at once. TLS 1.3 between the containers through a
     copying tool: 780 to 800 with AES, 630 with ChaCha20.
   - Opening a connection and getting the first byte back: 0.44 ms at
     the median and 1.3 to 1.7 ms at the 99th percentile on one machine,
     1.5 to 1.7 ms and 5 to 7 ms between machines, where a ping inside
     the tunnel took 1.1 ms and 0.06 ms outside it.
   - A relay restarted at either end ended the flows it carried and
     refused new ones only while it was down. The tunnel is the
     kernel's, and needs no program of Pamir's once it is set.

   Not run: two real machines; TLS in the kernel with the relays
   splicing; pamird's own connection through the tunnel.
2. **Rejoining.** Cut a node off and start a pod under its pod's name elsewhere: the
   start is refused while the node is only unknown, and goes through once
   the node is fenced. Then declare a cut-off node dead without powering
   it off, start a pod under its pod's name elsewhere, reconnect it, and confirm the
   first copy is stopped before anything of it is reachable again.
3. **Moving a disk.** A pod holding a disk on a node that goes unknown: the
   node powered off through the provider, the disk detached and attached
   to another node, its filesystem intact, and the first node coming back
   without it. Time it against Kubernetes releasing a disk from a node
   that stopped answering.

## Not planned, for now

- **Carrying images between nodes** rather than pulling from a registry.
- **What becomes of a pod with `restart: always` whose node is fenced
  or declared dead.** "A pod's name runs in at most one place" has that
  node's pods reported as lost and their names free, and
  docs/plans/pamir.md has a pod with `restart: always` stay until it is
  removed. Whether its record survives its node, and where it is then
  started, is deferred.
- **TLS between the relays in place of the tunnel** is not ruled out but
  undecided ("Connections between machines"): a connection of its own
  for each carried one, between keys pinned the same way, encrypted in
  the kernel so that it can still be spliced. It would also serve a
  network that passes no UDP.
- **A second control node.** One control node with one database is the
  plan. Control nodes cannot share one store: no embedded store is safe
  on a network filesystem, and a shared disk is one point of failure.
  A second needs a replicated log of the control role's commits, with
  the leader deciding each change and replicating what it decided, as
  ZooKeeper and Kafka's KRaft controller do, and a rule that only the
  leader acts. pamird's database thread already builds each commit as
  one value, stored in one step, which is where replication would go.
  It is not designed. It is worth less than it looks while yaac's
  server, database and proxy are one each on that same machine.
- **What carries the shared filesystem.** A worker mounts the control
  node's export, and the tunnel's namespace is one only pamird and the
  relay open sockets in. Whether that mount is made inside the tunnel's
  namespace, crosses the private network under `AUTH_SYS` as it does
  today, or is encrypted itself (RPC with TLS) is to be decided here,
  and with it whether a worker's root is trusted with the export by
  where it sits or by a key.
- **What tells one pamird that the other is gone.** On one machine a
  caller sets no ping, since every end of a connection is a process on
  one kernel and a process that dies closes its sockets
  (docs/plans/pamir.md "What the connection costs, and what a caller
  sets"). Between machines a far end can go without a word, as a
  removed node's connections showed (spike 1). The link between pamirds
  needs a keepalive of its own, and its interval is how soon a node is
  reported as unknown. Neither is set.
- **What drives the two things this plan does "periodically".** A node
  replaces its own key, and a worker's store is pruned of images "long
  unused". Neither says how often, or whether a timer or an event
  starts it.
- **How far apart the control role's and a node's versions may be.** On
  one machine the two roles are one program, and they exchange only where
  their builds have the same schema for the worker API, by its hash. Each
  machine has a program of its own, and they cannot all be replaced at
  one moment. Under that rule a node of another release is not synced
  until it is upgraded too: its pods run on and its connections are
  carried, and no pod there is started, stopped or reported. If that is
  not enough, the worker API is to take protobuf's own rules for a
  change, held by `buf`, as the public API has.
- **How long a start waits for a provider that is down.** It is answered
  as still waiting ("Providers"), with no limit set.

## What it changes elsewhere

- The `pamir` driver's stage 7 is built on these milestones
  (docs/plans/off-kubernetes.md).
- `infra/hetzner-k3s` becomes a stack that installs containerd and
  pamird, with its autoscaler replaced by Pamir's Hetzner provider.
