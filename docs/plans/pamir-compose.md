# Compose projects on Pamir

A proposal, not built, and nothing in it has been run. It builds on
docs/plans/pamir.md, starts once Pamir runs one node, and asks of Pamir
a root that outlives a restart and more of a restart rule than its plan
has ("What it asks of Pamir").

`pamir-compose` runs a Compose project as Pamir pods. It reads the file
with `compose-go`, the Compose specification's own Go library, and turns
each service into pods a controller starts and watches, and Pamir
restarts. A user types what they would with Docker: `pamir-compose up`,
`logs`, `exec`, `down`.

The Compose files worth running on Pamir rather than on Docker are the
ones nobody vetted: a pull request's preview stack, or the Postgres and
Redis an agent's workspace needs beside it. Docker runs those with a
shared kernel, a bridge network that reaches the internet and the host,
and a daemon that is root. Pamir runs each service in gVisor with no
network interface, and its outbound connections go to an egress proxy
that knows which service made each one.

**It translates; it does not imitate Docker.** Answering Docker's API, so
that stock `docker compose` drives Pamir, would mean container networks,
DNS for them and addresses to dial, which is what Pamir chose not to
have ("Networking"). The Compose file is the stable thing users bring.
kompose turns one into Kubernetes objects and podman-compose into Podman
calls; this turns one into pods.

## The parts

| Part | What it is | Why it exists |
|---|---|---|
| The CLI | `pamir-compose` on the host, a client of the controller | Users type Compose commands |
| The controller | An operator pod with `restart: always`, one for each namespace, under gVisor with `internet` | Compose's start order, healthchecks and service names need something that stays up |
| The shim | A small container added to every service pod | Services reach each other on ports nobody declared |

The controller is several jobs in one program, each forced by a Compose
feature:

- **It manages the project's pods** through the namespace's management
  socket, which it names as an upstream ("The API"), and keeps each project's state
  in SQLite on a host path.
- **It is the egress proxy** every service pod names, so it carries
  service-to-service traffic and outbound traffic ("Service names").
- **It copies images** into the namespace's registry, which is
  another of its upstreams ("Images").
- **It holds the one published port**, which the CLI reaches it by and
  through which `ports:` are forwarded ("Reaching services from the
  host").

It is a pod rather than a program on the host because a host
program reaches no pod's socket except through a published port, and
both published ports and upstreams for a host program are root's to set up
or "not planned" ("On the host, a socket is a published port"). As an
operator pod with `restart: always` it names what it needs as upstreams,
is restarted by Pamir when it fails, and comes back with the machine, by
which time Pamir has started again the service pods whose `restart` says
so.

## What it asks of Pamir

Two rules decide whether a Compose user loses data or a service stays
down. docs/plans/pamir.md has part of the first and none of the second.
Both are general: neither knows of Compose, and a CI pool or a notebook
host would use them the same way.

**More of the restart rule.** Every pod is given a `restart`, `always`
or `never`, a tenant pod as much as an operator pod ("Either kind is
restarted or not, as its `restart` says"). One with `always` is
restarted when any of its containers exits, after a wait that doubles
from a second to a minute while it keeps failing, and is started again
after a reboot. Each restart is a new run under the same id, with the
same spec, mounts and listeners and new containers, and is an event on
the watch ("An id names one pod, and a number each run of it"). One
with `never` is left to its caller. Compose needs three things more:

- **`on-failure`, with an optional number of attempts**, beside `never`
  and `always`: the pod is restarted only when the container whose exit
  ended its run exited with a status other than 0.
- **A run that ends when any of its caller's containers exits**,
  whatever the pod's `restart`. Pamir ends one that way under `always`,
  and under `never` waits for every container ("A pod is over when every
  container of its caller's has exited"). So a helper beside the
  workload, such as this plan's shim, would hold a `never` pod up after
  its workload has gone. A spec asks for it, so a pod that does not,
  such as a yaac workspace, is unchanged.
- **A caller's stop that lasts through a reboot.** A stopped pod with
  `restart: always` stays stopped until it is restarted or removed, and
  a reboot starts again the pods whose `restart` is `always`;
  docs/plans/pamir.md does not say which holds for a pod stopped before
  the reboot. Compose needs the stop to hold, which is Docker's
  `unless-stopped`.

docs/plans/pamir.md already has the rest this plan relies on. A pod is
restarted on its own node and nowhere else, since Pamir moves no pod:
one whose node is lost is reported as died with it
(docs/plans/pamir-multi-node.md "A pod id runs in at most one place"),
and its host-path data is on that node anyway. A start sent twice still
makes one pod and runs it once.

This is systemd's `Restart=` and Docker's `--restart` for one pod on one
machine, not the replicas, rollouts and probes the plan refuses as
growing into Kubernetes, and the plan already keeps a pod with
`restart: always` as desired state, a tenant's as an operator's. It
spares this plan a restart loop and reboot recovery of its own, and
services go on being restarted while the controller is down or being
upgraded.

**A root that outlives a restart.** A restart puts each of a pod's
containers on a fresh writable layer, "since runsc refuses to start a
container again on a layer it has run on". Docker's restart keeps a
container's layer, and Compose users rely on it for whatever a service
writes outside its volumes. A pod's spec gets `root: persistent`:

- **Its containers' snapshots are kept with the pod's record**, through
  its restarts and the machine's, until the pod goes. pamird's
  start, which removes whatever no record names ("What a start makes,
  something always unmakes"), counts them as named. A restart prepares
  each new container on its kept snapshot.
- **Under runc that is all**: the snapshot's upper directory holds the
  container's writes, and runc starts on it again, as Docker does.
- **Under gVisor the root's overlay is in the way.** With `overlay2 =
  "root:self"` runsc keeps a container's writes in a file of the
  sentry's inside the snapshot (spike 29), which only that sandbox can
  read, and that is why a used layer is refused. So a persistent root
  runs with the overlay off (`overlay2 = "none"`), set for the pod by the
  annotation Pamir already writes for `size=`. Writes then go through
  the gofer to the snapshot's upper directory on the host, which a new
  sandbox mounts as it would any other. They cost more, since keeping
  file writes inside the sentry is what the overlay is for; spike 5
  measures how much.
- **Its size is then the project quota runc pods use**, since `size=`
  belongs to the overlay ("A pod's root filesystem has a size"). A
  gVisor pod with a persistent root and a size is refused on a node
  without the quota filesystem, as a runc pod with a size is.
- **`/tmp` is the gap.** gVisor mounts a tmpfs in memory at `/tmp` when
  the image's `/tmp` is empty (spike 29), and no root keeps that. Docker
  keeps `/tmp` in the layer. Whether runsc can be told not to is spike
  5's too.

The plan's spec also lacks fields this plan maps Compose keys onto, which
are smaller asks: a container's command and entrypoint override, user,
working directory and hostname; single-file mounts; a CPU limit; a stop
signal and grace period; a read-only root; the size of `/dev/shm`. Each
is in an OCI spec, so each is a field to expose, not a mechanism to
build.

## Install

An operator runs `sudo pamir-compose install --namespace <name> --group
<group> --root <dir>` once. Through the admin socket it:

- makes the namespace, with limits ("A namespace's pods are held to its
  limits"): the `gvisor` runtime alone, host paths beneath `<dir>` and
  any project roots the operator names, the `none` network mode alone
  (the controller's `internet` mode is its own as an operator pod, not
  the namespace's leave), a builder's capabilities, and room for each
  pod's connections above the relay's default of 1,024, which a busy
  database or the controller's own load could pass ("The relay caps what
  it carries");
- makes the controller an operator pod in that namespace, with
  `restart: always` and its state directory under `<dir>`;
- adds a public key to the namespace's registry config, whose private
  half only the controller holds ("Every request carries a signed token,
  and the registry checks it itself");
- names the controller, as an operator pod by its id, in the caller
  lists of `api.sock` and `registry.sock`, and builder pods, as tenant
  pods by label, in `registry.sock`'s;
- publishes one loopback port to the controller's `api` socket;
- writes a token file readable by `<group>`, which the CLI sends on
  every request, since any local user can reach a loopback port.

Joining `<group>` is then the whole of a user's access, as with
Docker's group. A namespace is no wall between the users it admits
(docs/plans/pamir.md "A namespace is a boundary against collisions"), so
each user who needs privacy from the others gets a namespace of their
own.

## One pod for each service

**Each replica of each service is a tenant pod.** Compose's semantics
are per service: each service restarts on its own, has its own memory
limit, and may share its ports with another. Pamir holds a memory limit
for a pod and not for a container ("A pod's memory limit is on a cgroup
of the pod's"), and restarts a pod and not one of its containers, so
only a pod per service keeps those semantics. A
project's services in one shared pod would share one limit, restart
together and collide on ports.

What a shared pod would have given is reach on any port: services there
share loopback, and Compose services reach each other on ports no file
declares. The shim gives that back to a pod per service ("Service
names"). The `awesome-compose` corpus ("Testing") is what confirms the
choice: count the projects that come up unmodified either way.

The one shared pod is the one Compose asks for: services with
`network_mode: service:<other>` join `<other>`'s pod, start and stop
with it, and share its limit.

- **A pod's id names its project, service and replica.** A restart
  keeps it, and what each run's containers printed is kept for as long
  as the namespace keeps a run that has ended ("Each run is kept for a
  while, and then all of it goes"), where Docker keeps all of it until
  the container is removed. Recreating a service, as `up` does when its
  image or config has changed, removes the pod and starts one under the
  same id with a fresh root, as Docker's recreate makes a new
  container. Ids are kept short, long names hashed, since each becomes a
  socket file's name under `/run/pod/compose-in/` and a socket's path
  has 107 bytes.
- **Every service pod is given its `restart`, asks that any container's
  exit end its run, and names a persistent root** ("What it asks of
  Pamir"). Its `restart` is the service's `restart:`, and the service
  container's exit ends the pod's run whatever the shim is doing. The
  root is persistent unless the file opts out with
  `x-pamir: {root: ephemeral}`, which gives the service gVisor's faster
  root and Docker's recreate behaviour on every restart. Spike 5 may
  move the default.
- **Its labels name the project, the service and the replica**, by which
  caller lists admit it and the controller finds it on the watch.
- **Its spec comes from the service:** image by digest, command and
  entrypoint, environment and `env_file`, working directory, user,
  memory limit, mounts and descriptor limits.

## Service names

A service reaches `db:5432` as on Docker, through what Pamir already
carries:

1. Every service pod asks for transparent egress delivered to the
   controller ("A pod can ask for transparent egress, delivered to an
   egress proxy"). netshim answers the lookup of `db` with an address of
   its own and hands the connection to the relay.
2. The relay delivers it to the controller, stamped with the calling
   pod's id, the name looked up and the port dialed ("A stamp's name is
   what the pod looked up, not what the connection says").
3. The controller finds the calling pod's project, resolves `db` among
   that project's services and aliases, and picks a running replica of
   it.
4. It opens that pod's `compose-in` socket, through an upstream to every
   socket of that name ("An upstream leads to one socket, or to every
   socket of a name"), and writes a PROXY v2 header naming the port,
   5432.
5. The shim in the `db` pod serves `compose-in` as a path listener, so
   each connection opens with the relay's stamp. It accepts only those
   the relay says come from the controller ("A listener names
   its callers"), reads the controller's header, and connects to
   `127.0.0.1:5432` inside its pod. `/run/pod` is mounted in the
   shim's container alone, so nothing else in the pod can open
   `compose-in` and write a header of its own ("A stamp holds between
   pods, not within one").

Every name a pod looks up that is not its project's goes the same way,
and the controller dials it from its own `internet` pod under the
project's egress policy. That is "public internet" unless the file
narrows it with an extension (`x-pamir: {egress: [...]}`) or the
namespace's default does. The netwall drops the host's own addresses and
private ones for the controller as for any `internet` pod (docs/plans/
pamir.md "`internet` is the kernel's forwarding").

- **One upstream, fixed at the controller's start.** `compose-in` is one
  name, so the controller's upstream to every socket of it is in its
  spec and needs no change as projects come and go: netshim
  keeps one file for each service pod, `/run/pod/compose-in/<pod>.sock`.
- **Replicas are load-balanced** by the controller, across the files of
  that service's running pods.
- **Compose networks become policy.** A service reaches another only
  where they share a network, as Compose has it. The controller checks
  that from the stamp's pod id, and no kernel network is made.
- **The shim is this plan's own small program**, in an image the
  install pushes to the namespace's registry. It reads one header, from
  one caller, and dials only loopback.

Each connection between services crosses two netshims, the relay twice,
the controller and the shim, where Docker's crosses a bridge. That cost
is spike 1.

## Images

Pamir lets only the admin socket pull from an outside registry, and a
pod names its image by digest ("Only the admin socket pulls from an
outside registry"). So the controller copies:

- **`image: node:22`** is resolved upstream to a digest for the
  machine's platform. If the namespace's registry lacks it, the
  controller streams its blobs from upstream, through its own interface,
  and pushes them under a token it signs. The pod then starts by that
  digest. The copy uses `go-containerregistry`, which reads manifests
  and passes layers through without unpacking them.
- **Which upstreams may be copied from** is the namespace's config (for
  example `docker.io/library/*` and `ghcr.io/<org>/*`), written at
  install, so a group member cannot widen it.
- **Images are stored by their upstream digest**, since a tag in
  Pamir's registry never moves and `node:22` does upstream. A project's
  lock file (`.pamir-compose.lock`) records each reference's digest, so
  `up` runs what it ran last time and `pull` moves it on.
- **The controller asks for each image's unpack** as soon as it is
  copied, so a start does not wait on it ("An image is unpacked when its
  caller asks").

The fetch leaves through the netwall, which is what the admin-only rule
protects. Doing the copy in the controller, and not in a pod of its own,
keeps the parts few. It is the one place the controller reads bytes from
the internet, and a mirror pod is the way out if that turns out to
matter.

**`build:` runs BuildKit in a pod of its own**, rootless under gVisor,
as yaac's untrusted builds do (docs/image-builds.md). The CLI sends the
build context through the controller, as `docker build` sends its
context to the daemon, so the context need not be under a namespace
prefix. The builder's base images come through its egress proxy, the
controller, under the same allowlist. It pushes the result to the
registry under a token for that one repository.

## Storage

- **A named volume is a directory** under the controller's root:
  `<root>/projects/<project>/volumes/<name>`, mounted into each pod
  that names it.
- **A path the image declares as a volume gets a directory too**, where
  no volume in the file covers it. Docker makes an anonymous volume
  there and Compose reuses it when it recreates the container. The
  official Postgres, MySQL, Redis and Mongo images keep their data
  that way, so a file that runs one without naming a volume still keeps
  its data on Docker. The controller reads the volumes in the image's
  config when it copies the image, and mounts
  `<root>/projects/<project>/anon/<service>/<replica>/<n>` at each. They
  outlive restarts and recreates, and only `down -v` removes them.
- **A bind mount resolves beneath the project's directory** ("What it
  refuses"), which must itself be beneath one of the namespace's
  prefixes, or `up` refuses and says which prefix it needs. Pamir opens
  it by descriptor ("A host path is resolved beneath its prefix by
  descriptor").
- **`tmpfs` is a scratch mount** ("A pod may also ask for scratch").
- **`configs` and `secrets`** are files the controller writes under the
  project's directory and mounts read-only. Compose mounts each at a
  file path of its own, which needs single-file mounts from Pamir's
  spec ("What it asks of Pamir").

A file a service writes into a volume is owned on the host by the
namespace's user mapping: the workload uid the namespace maps to the
install's user, or else a uid of the mapped range that no host user is.
So a Postgres volume is not readable by the user on the host as it is
under rootful Docker. Rootless Podman has the same trait.

## Lifecycle

- **`up` starts pods in `depends_on` order.** `service_started` waits
  for the start to return; `service_healthy` for the healthcheck to
  pass; `service_completed_successfully` for the dependency's exit
  status 0 on the watch.
- **A healthcheck is an exec** of its `CMD` or `CMD-SHELL` at its
  interval, as Docker runs it inside the container, so it needs what
  Docker's needs: the command, or `sh`, in the image.
- **`restart:` is Pamir's**, through the pod's `restart`: `no` is `never`,
  `on-failure[:n]` is `on-failure` with `n` attempts, and `always` and
  `unless-stopped` are both `always`. Docker's one difference between the
  last two, that `always` comes back after a reboot even when stopped by
  hand, is dropped: a stop is final. The controller does not restart
  anything; it reads restarts off the watch for `ps`.
- **A service with `restart: no`** still ends when its container does,
  since its pod asks that any exit end the run, and
  `service_completed_successfully` reads that exit's status.
- **`down` stops and removes a project's pods**, and its volumes only
  with `-v`.
- **`ps`, `logs` and `exec`** are the watch, the logs call and an exec.
- **`deploy.replicas` and `scale`** start or stop replicas' pods.

## Reaching services from the host

Pamir publishes ports only through the admin socket, so a project's
`ports:` cannot each become a published port. Both kinds go through the
controller's one published port instead:

- **`pamir-compose forward`**, or `up` in the foreground, binds each
  `ports:` mapping's host port in the CLI itself and carries each
  connection over the controller's published port to that service's
  `compose-in`. The client holds the listener, as yaac's port forwards
  do (docs/port-forward-tunnel.md), so `8080:80` means what it says on
  the user's machine and no root is needed per port.
- **HTTP services** are also served by the controller at
  `http://<service>.<project>.localhost:<port>`, which browsers resolve
  to loopback, with no command left running.

A service reached this way sees every connection from `127.0.0.1`,
because the shim dials loopback. So does every connection from another
service.

## Where it differs from Docker

What a user meets that Docker does not do:

- **`/tmp` may not survive a restart.** A persistent root keeps what a
  service wrote outside its volumes, as Docker's restart does, except in
  a `/tmp` that gVisor holds in memory ("What it asks of Pamir"). A
  service opted out with `x-pamir: {root: ephemeral}` loses all of it.
- **Every peer is loopback.** A program that trusts loopback more than
  the network, such as Redis's protected mode, extends that trust to
  every service of its project and to forwarded connections. Within a
  Docker project those peers reach it all the same, but as other
  addresses.
- **Service addresses are made up.** `db` resolves to an address from
  netshim's reserved block, not to the `db` pod, so a program that
  compares addresses, connects to a service by address, or reads its
  own with `hostname -i` gets a placeholder.
- **No UDP between services or outward.** A `none` pod carries TCP
  alone (docs/plans/pamir.md "Not planned, for now"). `up` refuses a
  service that publishes a UDP port.
- **The memory limit is the pod's**, so with `network_mode: service:`
  services share one.
- **The controller carries every connection.** While it restarts, is
  upgraded or has its spec changed, every project's connections between
  services and outward are cut, and new ones are refused, where Docker's
  bridge carries on without its daemon. Splitting the egress proxy into
  an operator pod of its own, which changes far less often than the
  controller, is the way out if that matters.

## What it refuses

**The file is untrusted on the host too.** Containers are not the only
way a file reaches the host: `env_file`, `configs` and `secrets` with
`file:`, `include`, `extends` and build contexts all name paths the CLI
reads as the user who runs it, and hands to pods that can reach the
internet. So every path a file names must resolve beneath the project's
directory, opened by descriptor with no link followed out of it, or the
CLI refuses the file before it reads anything else.

`up` also refuses, naming the service and the key, rather than starting
a project that would fail later:

- `privileged`, `cap_add` beyond the namespace's list, `devices`, GPUs,
  `sysctls`, `security_opt`, `runtime`, `userns_mode`;
- `network_mode: host`, `pid: host`, `ipc: host`, static
  `ipv4_address` and `ipv6_address`, and `external` networks;
- a bind mount of the Docker socket, which Traefik, Portainer and
  Watchtower files carry, with a line saying why;
- UDP ports.

`config` prints the translation and every refusal without starting
anything, for a file someone is deciding whether to run.

## Stages

Each is worth having if the next never comes.

1. **Image-only projects.** Install, the controller with its egress
   proxy and image copy, the shim, and `up`, `down`, `ps`, `logs`,
   `exec`, `forward` and `config`. Named volumes, the volumes images
   declare, bind mounts, environment, and `depends_on` at
   `service_started`. Spike 2 says how many of the corpus's projects
   that covers.
2. **Lifecycle**, once Pamir has what this plan asks of its restart
   rule, and the persistent root. Restart policies, starts after a
   reboot, a root kept across restarts, healthchecks, the other
   `depends_on` conditions, `configs` and `secrets`.
3. **Builds.** `build:` through a BuildKit pod.
4. **The rest of Compose's surface.** Replicas and `scale`, networks as
   policy, `network_mode: service:`, the `.localhost` HTTP routes, the
   `x-pamir` egress lists.

## Testing

- **A corpus.** `docker/awesome-compose`, about 47k stars and some 40
  example projects, run as an e2e tier against a real Pamir node: each
  project is brought up, its healthchecks or a request to its published
  port must pass, and the number that run unmodified is the measure of
  each stage. Before any of this is built, `compose-go` alone run over
  the corpus says which keys the files use, and so what each stage
  must cover (spike 2). Each project's stateful services are then
  killed, and the machine restarted, and what they wrote to their
  volumes, their images' volumes and their roots must still be there.
- **The egress proxy and the shim** against the fake Pamir API that
  pamird's generated client allows (docs/plans/pamir.md "A published
  schema"), with real sockets: a name, a port and a stamp in, the right
  upstream and header out, and every refusal.
- **The translation** as tables in unit tests: a Compose fragment in, a
  pod spec or a named refusal out.

## Spikes

None has run.

1. **The hop between services.** Two gVisor pods, `pgbench` from one to
   Postgres in the other through netshim, the relay, the egress proxy
   and the shim, against the same run on Docker. Latency per round trip
   and throughput, and whether an egress proxy under gVisor holds up or
   wants to run under runc, which would take a namespace whose runtimes
   include both.
2. **What the corpus asks for.** `compose-go` over `awesome-compose`
   and a sample of public files: which keys appear, how many files
   carry a refused one, and how many reach services on ports no key
   declares, which is what decides between a pod per service and one
   per project.
3. **A project's cost in pods.** Memory and threads of a six-service
   project as six pods against one, idle and under load.
4. **The copy.** `go-containerregistry` copying a multi-arch image into
   Pamir's registry by digest, under a scoped token, and the unpack
   after it.
5. **A persistent root under gVisor.** Whether runsc starts a new
   sandbox on a snapshot an earlier one wrote to with `overlay2 =
   "none"`, and whether it then keeps the image's `/tmp` on the root
   rather than in memory. What the overlay's absence costs, against
   `root:self`, for a package install, a `git clone`, `pgbench` with its
   data on the root, and many small fsynced files. That decides whether
   a persistent root is the default.

## Open questions

- **Loopback inside a pod.** The shim dials `127.0.0.1`, which works
  only if netshim's transparent egress leaves loopback alone for every
  container. A port-form socket's delivery, netshim dialing loopback,
  implies it, but docs/plans/pamir.md does not say it.
- **Order among a pod's containers.** Pamir starts netshim first and
  says nothing of the rest, which matters only for `network_mode:
  service:` groups.
- **Where it lives.** Pamir's repository, as a reference tool beside its
  reference egress proxy, or a repository of its own. It knows nothing
  of yaac either way.
- **yaac's workspaces.** A workspace that brings up its repository's
  Compose services would be yaac's server doing the controller's job in
  yaac's namespace. Whether the translation is a library both use, and
  in which language, waits for that need.

## Not planned, for now

- **Docker's API**, for the reason at the top.
- **UDP between services**, until Pamir carries UDP for a `none` pod.
- **Several machines.** Volumes are host paths, so a project lives on
  one node; docs/plans/pamir-multi-node.md's shared filesystem and
  placement are what a second would build on.
- **`develop` and `watch`**, Compose's file sync into running
  containers.
- **Swarm's `deploy` keys** beyond replicas, resources and restart.
