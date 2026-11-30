# Pamir spikes — results log

Environment: privileged rootful-podman container `pamir-spike` (ubuntu:26.04,
--memory=5g --cpus=3, cgroupns private, /var/lib on volume pamir-spike-var)
on the shared 8-core host, running its own containerd v2.4.1 and runsc
release-20261005.0 (the host's binaries), runsc flags = the rig's
runsc-nonet.toml. Not a bare machine: "machine reboot" below means
restarting this container.

## Spike 1 — the node side alone

### Grouping a second container into the first's gVisor sandbox — PASS (annotations); sandbox API — FAIL
- `ctr run` (plain containerd API, no CRI) with `io.kubernetes.cri.container-type=sandbox|container`
  and `io.kubernetes.cri.sandbox-id=<first>` on each container: both tasks report the
  sentry's pid, one `runsc-sandbox`, `ps` in the second shows only its own process, and the
  second reaches a listener on the first's loopback (`nc 127.0.0.1:8080` -> "hello-from-a").
- containerd's sandbox API: `ctr sandboxes run --runtime io.containerd.runsc.v1` ->
  "failed to create sandbox ... not implemented" (the runsc shim implements no Sandbox
  service). So Pamir sets the CRI grouping annotations itself.
- Each container gets its own `containerd-shim-runsc-v1` process (and gofer) under plain
  ctr, even with `--sandbox <first>`. Whether CRI shares one shim per pod with runsc was not
  established (no runsc pod was running on a rig to compare), so the ~5 MB per extra
  container is unverified as a Pamir-only cost.
- runsc resolves container ids by PREFIX: with containers `p4` and `p4b`,
  `runsc exec p4` fails "id \"p4\" is ambiguous". Pamir's containerd ids must be
  prefix-free (fixed-length ids, e.g. a hash).

### runsc flags and dev.gvisor.spec.mount.* annotations — PASS, with a rewrite
- `--runtime-config-path /etc/containerd/runsc-nonet.toml` (ConfigPath in the runc
  options) reaches runsc: gofer/sandbox argv carry `--network=none --overlay2=root:self
  --dcache=200000 --host-uds=all ...`.
- The annotations apply when set on the sandbox container's spec, but in the form gVisor's
  shim would have rewritten them to under kubelet, not yaac's form. yaac's
  `type=bind, share=container, options=rw,size=N` gives an *overlay* backed by a
  `.gvisor.filestore.*` file with NO size cap (100 MB written into a 64 MB "size").
  `type=tmpfs, share=container, source=<host dir>, options=rw,size=N` (container mount
  left as `bind`) gives a sentry tmpfs capped at N (`df` 65536k, dd stops at 64 MB),
  paged to a filestore in the host dir: the k8s behaviour. The shim's
  `UpdateVolumeAnnotations` does that rewrite only for kubelet emptyDir paths with a
  pod UID, so off Kubernetes Pamir must write `source` and `type=tmpfs` itself.
- A second container mounting the same source as a plain bind fails:
  "mount source already has a filestore file ... repeated submounts are not supported with
  overlay optimizations".

### Exec of a program handed in by descriptor — PASS via runsc, not via containerd
- containerd's `ExecProcessRequest` (vendored `api/services/tasks/v1/tasks.proto` in the
  containerd-client crate) carries stdio paths, a terminal flag and a process spec; no
  descriptor. So Pamir calls runsc itself:
  `runsc --root=/run/containerd/runsc/<ns> exec --process proc.json --exec-fd 3 <ctr> 3<helper`.
- A static Go helper ran inside with argv/env/uid 1234/empty capability sets exactly as
  given in proc.json (runsc adds only `HOME=/`), exit status 7 returned. The image's files
  are still its root filesystem (it saw /bin/busybox); only the binary bypasses the image.
- `/proc/self/exe` reads `host:[N]` (not absolute). A static *glibc* binary aborts at
  start: "Fatal glibc error: dl-origin.c:42 (_dl_get_origin): assertion failed:
  linkval[0] == '/'". Go (CGO_ENABLED=0) is fine; musl presumably. Helpers must not be
  static glibc.

### cgroup limits, exits, OOM — PASS, with a swap caveat
- `--memory-limit 64M --cgroup /pamir/p2`: the sandbox's cgroup gets memory.max 67108864
  and holds the sentry/gofer processes.
- `ctr --memory-limit` sets no swap in the spec, so on a host with swap the pod swapped
  239 MB and was never killed. With `memory.swap.max=0` written by hand: containerd emitted
  `/tasks/oom {"container_id":"p2"}` then `/tasks/exit ... exit_status 128`. Setting
  `linux.resources.memory.swap` equal to the limit in the spec gives swap.max = 0 (see the
  Rust node program below), so this is the spec's job, not runsc's.

### No CNI for a sandbox with no interface — PASS
- No CNI plugin installed; netns made with `ip netns add` (lo only) and joined via the
  spec's network namespace path. runsc's own network=none on top.

### Host mount by descriptor, propagation, read-only — PASS
- `pamir-bind` (bind/pamir-bind.c): openat2(RESOLVE_BENEATH|NO_MAGICLINKS) -> open_tree(CLONE|RECURSIVE)
  -> mount_setattr(nosuid,nodev[,rdonly], propagation=slave) -> move_mount to
  /run/pamir/mounts/ns1/p3/N. A symlink to /etc, a `../../` symlink and `../` all fail
  EXDEV.
- With the source on a shared mount, a tmpfs mounted on the host under the bound dir after
  the pod started was visible inside the sandbox (`late-mount-content`).
- The read-only bind: root inside gets EROFS on write and "permission denied" on
  `mount -o remount,rw`; the host-side bind itself is read-only, so the gofer can't write
  either. Files written through the rw bind land root-owned on the host.

## Spike 4 — what a listed annotation's value can do

Script: spike4/run.sh (grouped pod; spec holds a read-only bind at /mnt/ro and a rw bind at
/mnt/ws, both beneath prefix /data/tier1; hostile `dev.gvisor.spec.mount.v.*` on the sandbox
container). `RAW=1` makes the spec name the host dir directly, read-only only by the spec's
option, instead of Pamir's read-only descriptor bind.

| Case | Annotation | Result |
|---|---|---|
| 4a | source=<ro bind>, type=bind, share=shared, options=rw | mount stays `ro`, EROFS, host file unchanged |
| 4b/4c | source=<ro bind>, type=tmpfs or bind(share=container), options=rw | pod refuses to start: can't create `.gvisor.filestore.*` in the read-only bind |
| 4d (RAW) | as 4a on spec-only ro | stays ro |
| 4e (RAW) | type=tmpfs, share=container, options=rw on spec-only ro | inside: an empty `tmpfs ro` hides the files; on the host runsc **creates `.gvisor.filestore.<id>` in the directory the spec made read-only** |
| 4f (RAW) | type=bind, share=container on spec-only ro | start fails creating the overlay whiteout (read-only fs) |
| 4g/4h/4i | source=/outside (outside prefixes, in no spec mount), any type/share | nothing mounted anywhere, nothing written to /outside |
| 4j | type=overlay (unknown) | silently ignored, plain 9p bind |
| 4k | type=tmpfs, options=rw,suid,dev,exec,size=1 TiB on the rw bind | 1 TiB sentry tmpfs paged to a filestore in the host dir; mknod works but only inside the sentry's tmpfs |
| 4l | type=bind, share=pod on the rw bind | the bind silently becomes an in-sandbox `overlay`: the pod's writes stop reaching the host |

**Second pod**: pod A with a `type=tmpfs, share=container` hint on /data/tier1/shared4 wrote
`SECRET-MARKER-7f3a9` into its sentry tmpfs; pod B, a separate sandbox, bound the same host
dir read-only and read the marker in plain text out of `.gvisor.filestore.s4xa-sbx` (offset 0;
`dd` of that block from inside B). So a disk-backed sentry tmpfs is not private to its pod:
any pod (or host user) that can mount or read the host dir reads the tmpfs's pages. Both
pods need that dir within their limits, so it is "what both could already mount", but a
tmpfs the pod thinks is its own is on disk in clear, readable by its neighbours.

Verdict: no value made a read-only mount writable or reached a path outside the prefixes or
outside the spec's own mounts. A second pod can read a first pod's disk-backed tmpfs pages
whenever both can mount the directory backing it. Hints only modify a spec mount whose `source` they match.
What a value *can* do: write a sparse filestore file into a dir the spec made read-only
(only when the spec names that dir itself; Pamir's read-only descriptor bind turns it into
a refused start), make a rw bind stop reaching the host (4l), and size a disk-backed tmpfs
past anything (4k; bounded by the disk, which the rw bind already exposes).
Recommendation, also forced by spike 1 (yaac's `type=bind` form does nothing useful off
CRI): Pamir writes the hints itself from a field of the pod's mount (a memory-backed
directory and its size), and yaac's namespace lists no annotation.

### The Rust node program (node-rs/) — one program, containerd's gRPC API only
`pamir-node run pods/web.json`: two-container busybox pod in ns `ns1` — pulled through
the transfer service (935 ms, cold), netns pinned, host paths bound by descriptor, grouping
annotations written by the program, runsc options passed as `runtimeoptions.v1.Options
{type_url, config_path}`, pod up in ~300-430 ms with the image present. One sentry; `side`
reached `main`'s loopback; output in /var/log/pamir/ns1/web-1/<ctr>.log.

What it found that `ctr` hid:
- **Output files.** The runsc shim takes neither `file://` nor `binary://` stdio URIs
  ("opening file:///... failed"); it opens a plain path itself, without O_CREAT. Passing a
  pre-created regular file works: the shim holds it `O_WRONLY|O_APPEND`, so Pamir can cap it
  by truncating (writes continue at the new end). No logger process, nothing of the node
  program's in the path, output survives its restart.
- **Swap.** `linux.resources.memory {limit: L, swap: L}` in the spec gives memory.max = L,
  memory.swap.max = 0 under runsc (ctr's `--memory-limit` sets no swap, hence spike 1's
  swapping pod).
- **Leases.** Preparing a snapshot and then creating the container that names it races
  containerd's GC: after a `remove`, a freshly prepared snapshot was collected before the
  container referenced it ("failed to mount rootfs ... no such file or directory").
  containerd's Go client does this under an implicit lease; with the Rust bindings the
  program creates one (`containerd-lease` metadata) around prepare + create. Counts against
  Rust in spike 5 (small, but the kind of thing the Go client gives for free).
- **Restarting on an old snapshot fails**, after a reboot and also without one (pod `rip-1`:
  both tasks killed and deleted, `ctr t start` on the same container + snapshot refused the
  same way): overlay2=root:self left
  `.gvisor.filestore.<id>` in the rootfs upper dir and runsc refuses it ("mount source already
  has a filestore file"). A declared pod's restart must use a fresh snapshot (a new
  container, as the kubelet does), not "restart in place" on the same writable layer.

### Image pull and blob streaming — PASS
- Pull+unpack through the transfer service (`TransferClient.transfer`, OCIRegistry ->
  ImageStore with an unpack for overlayfs): image recorded and unpacked containerd-side.
- `push-blob`: 5 MB streamed into the content store with Write/Commit under a lease,
  digest checked by containerd at commit (`expected`). The lease keeps the blob until a
  manifest/image references it.

### Restart: spec on disk, program, containerd, machine — PASS
- Node program restart (`adopt` reading /var/lib/pamir/pods): both pods' tasks found
  running, adopted, nothing touched.
- containerd killed and restarted: pods kept running (shims are independent); `adopt` found
  all four tasks; `side` still reached `main`.
- "Machine reboot" = `podman restart` of the spike container (/run is tmpfs, /var/lib a
  volume): `adopt` reports the namespace pod `job-1` "died with the machine" and starts the
  declared `web-1` again on fresh snapshots in ~0.9 s total (netns re-pinned, binds re-made,
  same deterministic ids). Done twice. Not a real reboot: the kernel and host mounts survive.

### BuildKit mounting a parent's layers — see below
### BuildKit pushing over a parent it may pull — FAIL as the plan assumes (client half only)
BuildKit v0.33.1 (oci worker) against a stock `registry:2` with access logs; parent pushed to
`proj-a/parent:1`, child `FROM localhost:5000/proj-a/parent:1` + one RUN layer pushed to other
repositories (buildkit/):
- **Cold builder** (fresh buildkitd root, as a new builder pod): GETs the parent's blobs from
  proj-a/parent, then `HEAD /v2/proj-d/child/blobs/<parent layer>` 404 and a plain
  `POST .../uploads/` + `PUT` for every parent layer. No `mount=` attempt at all.
- **Warm builder** (same buildkitd, after pushing a child to proj-b): parent layers go as
  `POST /v2/proj-c/child/blobs/uploads/?mount=<digest>&from=proj-b/child` — the repository it
  last pushed them to, not the parent's. A token scoped to the parent's repository would not
  cover that `from`, so under Pamir's rule this falls back to an upload too.
So "the parent's layers are mounted and not sent again" does not hold with BuildKit as it is.
What it always does first is `HEAD /v2/<target>/blobs/<digest>`. A registry that answers
that HEAD with 200 when the token may pull some repository holding the blob (and links the
blob into the target repository then) gets the effect without BuildKit's cooperation and
keeps the scope rule. Not tried against a token-checking registry (there is no Pamir
registry yet).

## Spike 3 — a pod whose root is not the host's

Pod spec pods/userns-idmap.json via the Rust node program: OCI user namespace with
`0->200000 (1000)`, `1000->1000 (1)`, `1001->201001 (64535)`, so the workload's uid 1000 is the
install uid on the host. runsc honours it: its gofer and sandbox run as host uid 200000 in a
user namespace with that map; inside, the sentry shows its own full map.

| Check | Result |
|---|---|
| Image files keep their owners inside | **PASS with no copy**: the overlay snapshotter's remap labels at prepare (`containerd.io/snapshot/uidmapping`/`gidmapping`) make it chown the writable layer to the mapped root and return the lowerdirs with `uidmap=`/`gidmap=` options, which containerd mounts id-mapped. `/bin/busybox` and `/etc/passwd` show `0 0` inside. Start time ~340 ms, same as unmapped; no extra disk. Without it the sandbox fails: the gofer gets EACCES making a mountpoint in the root-owned rootfs. Adding `uidmap=` options to the mounts by hand is not enough (the upper dir stays root's). |
| Files keep one owner on both sides | dir/file owned 1000 on the host show 1000 inside; a file root touched inside lands as **200000** on the host ("nobody's") |
| A file host root owns is out of reach | shows as 65534 inside; root inside gets EACCES appending to it; a program entered with DAC_OVERRIDE+CHOWN gets EACCES making a dir inside a root-owned 0700 dir |
| A host mount under a bound dir still appears inside | PASS (tmpfs mounted on the host under the bound dir after start, read inside) |
| Entered from the host with CAP_DAC_OVERRIDE+CAP_CHOWN, mkdir + chown to the mapped uid | PASS via `runsc exec --process` (caps given in the process JSON): dir made and chowned to 1000, host shows 1000:1000 |
| The shim opens the pod's sockets in a root-owned dir | **FAIL as specified**: with the socket dir root-owned 0700, connect from the pod gets EACCES; root-owned 0755 lets it connect to a 0666 socket but not bind one. The pod's socket directory must be owned by the pod's mapped root (or another mapped uid), still 0700 |
| Shifting a data dir's owners | a `chown -R --from=0:0 200000:200000` pass: 100k files in 0.46 s on the volume here. Needed once per data dir for files written as unmapped root; files under 1000 need nothing |
| Spike 1's full sandbox shape in the namespace | PASS: pods/userns-egress.json (shim + app, idmapped image, socket dir chowned to 200000 and 0700, tmpfs scratch hint): the shim's iptables setup works inside the user namespace, egress reaches the broker stamped `pod=uegress-1 name=github.com`, the shim's `names` file lands as 200000 on the host, `/scratch` is a 64 MB sentry tmpfs. runsc creates the scratch filestore as host root (0:0) inside the 200000-owned dir |
| On a Mac through the VM's shared folder | NOT RUN (no Mac here) |

Verdict: it holds on Linux 7.0 / containerd 2.4.1 / runsc 20261005. A namespace's limits
can gain the mapping, provided Pamir (a) prepares rootfs snapshots with the remap labels,
(b) owns each pod's socket directory by the pod's mapped root, and (c) shifts an existing
data dir once. One mapping per namespace means one host uid range per namespace; nothing
here was per-pod.

## Spike 2 — carrying a socket

### A socket file in the pod's own directory, bound in one container, opened from another — PASS both ways
Grouped busybox pod, three containers (sandbox + ctr-01 + ctr-02), sockcheck/ static Go tool:
- **Shared sentry tmpfs**: annotations `dev.gvisor.spec.mount.podsock.{source=<host dir>,
  type=tmpfs, share=pod}` on the sandbox; both containers bind the host dir at /run/pod and get
  the same sentry `tmpfs`. ctr-01 binds /run/pod/a.sock, ctr-02 connects and gets the reply.
  The host directory holds only the filestore file: the socket exists only inside the
  sentry, so nothing on the host can reach it.
- **Host directory with host-uds=all**: plain bind (9p); ctr-01's bind creates a real host
  socket file (root-owned, 0666 as chmodded inside), ctr-02 connects through it, and so can
  any host process that reaches the directory (sockcheck dial from the container's root
  succeeded).
The tmpfs form is the tighter one for /run/pod (the pod's sockets are the pod's alone and
never cost a gofer round trip); host-uds is only needed for the directory the relay shares.

### A stock Envoy at both ends of a path — reads: PASS; writes a pod-naming PROXY header: FAIL
Envoy 1.34.0 (the rig's image), envoy/broker.yaml, envoy/pp2.py:
- **Reading the relay's stamp on a path listener**: `proxy_protocol` listener filter on a
  `pipe` listener takes the v2 header: the connection's local/remote addresses become the
  header's (`dst=140.82.112.3:443 src=10.250.0.7:40000`), and TLV rules put 0xE0/0xE1 into
  connection dynamic metadata (`{"name":"github.com","pod_id":"pod-1234"}` in a tcp_proxy access
  log). Note: under an HTTP connection manager, `%DYNAMIC_METADATA(...)%` in a route's headers
  comes out empty: TLVs are connection-level, so an HTTP broker reads them through filters
  that see connection metadata (RBAC, Lua, set_filter_state), not route formatters.
- **Writing a header that names a pod, from a path listener**: an import listener on a pipe,
  tcp_proxy to a pipe upstream with `upstream_proxy_protocol` v2 and `added_tlvs` 0xE0: Envoy
  writes **no header at all**, not even a LOCAL one; the upstream sees the payload bare. A
  TCP-loopback listener with the same cluster writes `PROXY TCP4 127.0.0.1... TLV 0xe0='pod-target'`
  correctly. Cause (Envoy source, proxy_protocol_header.cc `generateV2Header`): tcp_proxy fills
  the header's addresses from the downstream connection, and a non-IP address makes it return
  false with an empty buffer (counted under the misnamed stat `v2_tlvs_exceed_max_length`).
- **What does work from a path listener**: tcp_proxy `tunneling_config: {hostname:
  "pod-target:site"}` to a pipe upstream with HTTP/1.1 sends `CONNECT pod-target:site
  HTTP/1.1`, then the payload once answered 200. So an import "to every socket of a name" can
  have the pod named by an HTTP CONNECT line (which Envoy, HAProxy and curl all write) rather
  than a PROXY TLV, or the router's listener has to stay TCP.

### The shim in a gVisor pod, connections at a broker with pod id, destination and name — PASS
net-rs/ (Rust: `shim`, `relay`, `broker`, one `lib.rs` with the PROXY v2 codec and a splice loop;
static musl binaries 0.66 / 0.77 / 0.59 MB). Pod pods/egress.json (shim + app, image =
yaac-mountd + the Rust shim) started by pamir-node; relay reading /run/pamir/relay/*.json:
- Shim sets the netshim rules (iptables-legacy REDIRECT in the sandbox's netstack, net-raw on
  the handler), answers each A query with an address of its own from 198.18.1.0 upward and
  appends it to `names` in the pod's socket dir (`198.18.1.0 github.com`, `198.18.1.1
  example.com`, `198.18.1.2 api.anthropic.com`), whatever resolver address was asked.
- Broker saw, for connections the app made with no proxy settings:
  `pod=egress-1 ns=ns1 dst=198.18.1.0:443 name=github.com`,
  `pod=egress-1 ns=ns1 dst=198.18.1.2:22 name=api.anthropic.com` (ssh-style port, name still carried),
  `pod=egress-1 ns=ns1 dst=1.2.3.4:8080 name=` (literal address, no name).
  Pod id and namespace come from the socket the connection arrived at; the shim writes only
  destination and name.
- The relay's egress.sock sits in a root-owned 0700 socket root's pod dir, bound by
  descriptor into the shim container only; the shim reaches it through host-uds.

### A declared socket refusing a caller its list leaves out — PASS
Relay files: `server-1` declares `svc` with callers `["pod:client-ok"]`; `client-ok`,
`client-bad` (ns1) and `client-ok` (ns2) each import `server-1:svc`:
- ns1/client-ok: carried, the far end reads a LOCAL v2 header with TLVs pod=client-ok, ns=ns1.
- ns1/client-bad: closed, relay logs "refused ns1/server-1:svc (not in its caller list)".
- ns2/client-ok (same id, other namespace): closed; the import resolves only within ns2.

### An `egress` pod's DNS through the relay's resolver; the floor — PASS
floor/floor.sh builds the plan's floor inside the spike container (its own netns, so nothing
on the host was touched): `pamir-floor` netns, `pamir0`/`up` veth, the plan's two nft tables
as written (the host table re-typed with one-line chains, which need `;` before `}`; that
was my rewrite, not the plan's), one "egress pod" netns with a /31 veth
ending in the floor. The pod is a bare network namespace driven with `ip netns exec`, not a
container. The relay binds UDP+TCP 10.250.0.1:53 from a thread that
alone `setns`es into the floor, forwarding to the container's resolv.conf (185.12.64.2).
- UDP: `github.com A` answered.
- Answer too large for one datagram (`google.com TXT`, 17 records, 1187 bytes): with
  `+bufsize=512 +notcp` the reply comes back with `tc` set and no answers (the relay passes
  the bit through untouched); dig then retries over TCP to the same address and gets all 17;
  `+tcp` directly the same.
- Egress: `curl https://github.com` from the pod -> 200, name resolved through the relay.
  Dropped: the podman gateway 10.88.0.1, 169.254.169.254, the host's own pamir0 address,
  tcp/80 on the resolver address, and a spoofed source address (fib reverse-path check).
- `nft flush ruleset` in the "host" netns: the pod loses the internet (no masquerade) and
  non-public stays dropped (floor untouched); reloading the host table brings it back.
- Note: this host's resolvers are public (185.12.64.x), so a pod can also query them
  directly; the plan's "the host's resolver is nearly always one the floor drops" is not
  true of every cloud.
- Not done: the relay's per-pod query rate cap.

### Measurements: the shim's footprint in idle gVisor sandboxes (spikes 2 and 5)
measure/shimpods.sh + measure/footprint.sh. Each pod: two containers (app = `sleep`, plus the
variant), 256 MB limit, started by pamir-node, measured after 20 s idle. Variants: `none`
(second container also sleeps), `go` (yaac's netshim, unmodified, from the mountd image),
`rs` (the Rust spike shim), `ipt` (only netshim's route + REDIRECT rule, then sleep),
`rsnoset` (Rust shim with no iptables). Host idle (no rig running tests), container capped
at 3 CPUs / 5 GB. Per pod:

| N | variant | pod cgroup memory.current | sentry PSS | 2 gofers PSS | 2 containerd shims PSS | in-sandbox VmRSS of the 2nd container | sentry CPU idle |
|---|---|---|---|---|---|---|---|
| 20 | none | 17.1 MB | 9.6 MB | 7.4 MB | 14.3 MB | 2.5 MB (sleep) | 0.002 ticks/s |
| 20 | go | 20.5 MB | 11.7 MB | 7.3 MB | 14.3 MB | 16.9 MB | 0.093 ticks/s |
| 20 | rs | 18.7 MB | 10.9 MB | 7.3 MB | 14.2 MB | 1.9 MB | 0.092 ticks/s |
| 50 | go | 20.6 MB | 11.0 MB | 7.0 MB | 10.7 MB | 16.8 MB | 0.087 ticks/s (180 s) |
| 50 | rs | 18.6 MB | 10.1 MB | 6.9 MB | 10.7 MB | 1.8 MB | 0.085 ticks/s (180 s) |
| 10 | ipt | 18.3 MB | | | | 2.3 MB | 0.092 ticks/s |
| 10 | rsnoset | 16.9 MB | | | | 1.9 MB | 0.000 ticks/s |

(100 ticks = 1 CPU-second.)
- **Memory.** The Go netshim's 16.8 MB in-sandbox RSS is mostly not host memory: the pod
  costs ~2.0 MB more in its cgroup than with the Rust shim (0.85 MB more sentry PSS). Against
  what an idle sandbox already holds outside the shim (sentry + gofers + containerd shims ≈
  28-31 MB, of which ~11 MB is the two containerd-shim-runsc processes Pamir's one-shim-per-
  container costs), the saving is ~3% by PSS and ~6.5% by cgroup charge: at the plan's
  one-twentieth threshold, not clearly past it. The Rust shim meets the "under 2 MB per pod"
  budget (1.6-1.9 MB).
- What the ~2 MB gap is (pod cgroup `memory.stat`, 5 pods each, Go minus Rust): shmem
  +1.1 MB (the sentry's application memory: the Go heap and stacks), anon +0.7 MB, kernel
  +0.3 MB, plus file +1.3 MB that is probably shared page cache of the larger binary. So
  ~2.1 MB per pod is unshared. Measured against the sandbox as the cgroup sees it the
  saving is ~6.5% (over one twentieth); by PSS including the containerd shims ~3% (under).
  Which side of the plan's line it falls on depends on the measure; that call is the user's.
- **Idle CPU.** Neither shim wakes measurably. All idle cost (~0.9 ms CPU/s per sandbox,
  ~0.09 CPU for 100 sandboxes) comes from gVisor once netshim's route + REDIRECT rule exist:
  `ipt` (route + rule + sleep, no shim) costs the same, and the Rust shim with neither costs
  0. Only sentry CPU was measured; system calls were not counted. Go's runtime
  (sysmon parks when idle; forced GC every 2 min) did not show over 180 s windows.
- **Threads.** ~77-90 host threads per idle two-container sandbox (sentry 20, its systrap
  stubs, 2 gofers x 6, 2 containerd shims x ~10). 50 pods = 3,900 threads; the spike
  container's default pids limit (2048) stopped the first attempt at ~22 pods with
  "failed to create new OS thread". Pamir's units/cgroups need TasksMax/pids.max sized for
  ~100 threads per pod.
- 100 sandboxes not run: 50 was enough for linear scaling (per-pod numbers equal at 20 and
  50), and 100 x ~30 MB would have taken ~3 GB of a host the rigs share. Extrapolated: 100
  idle sandboxes ≈ 3.0 GB with either shim, the Go shim adding ~0.2 GB.

### Measurements: carried-connection throughput (spikes 2 and 5)
One TCP stream, Go `sockcheck blast` (1 MB writes) to a `sockcheck sink`, in the spike container
(3 CPUs), rigs idle, two runs each. measure/relay-tput.sh, measure/path-tput.sh.

Relay alone (client writes a PROXY v2 header into egress.sock; relay -> Rust broker (splice)
-> TCP sink on loopback):

| Path | MB/s |
|---|---|
| kernel loopback TCP, no relay (baseline) | 2771-2878 |
| Rust relay, splice | 2153-2398 |
| Rust relay and broker, user-space copy (tokio's default 8 KiB buffer) | 924-965 |
| Go relay (goroutines + io.Copy, as yaac's relay is written), splice broker | 1659-1681 |

Full path, app container -> shim (iptables REDIRECT) -> egress.sock -> Rust relay -> broker -> sink:

| Runtime | Shim | MB/s |
|---|---|---|
| runsc | Rust, splice, 64 KiB pipe | 431-464 |
| runsc | Rust, splice, 256 KiB pipe | 613-618 |
| runsc | Rust, splice, 1 MiB pipe | **727-734** |
| runsc | Rust, user-space copy, 8 KiB buffer | 171-174 |
| runsc | Rust, user-space copy, 64 KiB buffer | 378-389 |
| runsc | Rust, user-space copy, 1 MiB buffer | 675-686 |
| runsc | Go netshim | 664-674 |
| runsc | none: loopback inside the sandbox | 306-309 |
| runc | Rust, splice, 64 KiB pipe | 1992-2154 |
| runc | Go netshim | 2157-2296 |
| runc | none: loopback inside the pod | 2507-2551 |

- With splice the relay is within ~20% of kernel loopback for one stream, with two extra hops
  (relay + broker); with tokio's default 8 KiB copy instead it loses 60%. Go's io.Copy relay is ~30% below the Rust
  splice relay.
- Under gVisor the chunk moved per wakeup decides it, not splice: user-space copy goes
  172 -> 383 -> 680 MB/s at 8 KiB / 64 KiB / 1 MiB buffers, splice 450 -> 730 at 64 KiB / 1 MiB
  pipes. Splice adds 7-17% at equal size. The Rust shim needs a 1 MiB pipe to beat the Go
  netshim; at 64 KiB it is 30% slower. (Carried egress under gVisor beats the sandbox's own
  loopback, which is netstack-bound.)
- **runc needs one more rule than netshim writes**: with only `0.0.0.0/0 dev lo` + REDIRECT,
  a connect to 1.2.3.4 hangs in a kernel netns (the REDIRECT counter moves; the SYN's
  127.0.0.1 source is unroutable). Adding an address on lo and `ip route replace 0.0.0.0/0 dev
  lo src 198.18.0.254` fixes it (route_localnet is read-only in the pod). Pamir's runc path
  must install that (it planned to install the route from the host anyway).
- Not measured: netd's actual relay (tied to Kubernetes watches; the Go relay above is its
  hot path rewritten standalone), sockmap.

### Measurements: relay and node program memory (spike 5)
measure/relay-mem.sh: `sockcheck hold` opens 1000 stamped connections through each relay to
the broker and a TCP sink, holding them open.

| | idle RSS | RSS holding 1000 | fds at 1000 | threads | host slab delta | after release |
|---|---|---|---|---|---|---|
| Rust relay (single-threaded tokio, splice) | 0.96 MB | 3.8 MB | 6,017 | 1 | ~3.6-4.5 MB | 0.97 MB |
| Go relay (goroutine + 2 io.Copy per conn) | 2.8 MB | 26.8 MB, 72.8 MB on a 2nd round | 2,006 | 10-11 | ~1.9 MB | stays at 26.8 / 72.8 MB |

- Rust: +2.9 KB RSS per connection, but 6 fds (2 sockets + 2 pipes) per connection, so the
  relay's RLIMIT_NOFILE must be ~6x its connection cap; the pipes cost kernel memory
  (~2 KB per connection more slab than Go's) and up to 64 KiB each while data is in flight.
- Go: the relay is yaac's own loop (`internal/sockets.Splice`: two goroutines, plain
  `io.Copy`), rewritten standalone. Why its RSS went 27 -> 73 MB on a second round and stays
  after release was not established (copy buffers and goroutine stacks retained by the
  runtime is the likely cause). yaac's real relay dials the proxy over TCP, where Go's
  `io.Copy` can splice; Pamir's broker hop is unix-to-unix, where this measured it not to.
- The relay's 5 MB budget holds for Rust at 1000 connections; Go is over it.

Node program, same `run` of the two-container grouped gVisor pod, then idle subscribed to task events:

| | binary (stripped) | `run` peak RSS / time | idle daemon RSS | threads | idle CPU, 120 s |
|---|---|---|---|---|---|
| Rust (containerd-client 0.9, tonic 0.14) | 3.5 MB | 4.9 MB / 0.39 s | 5.0 MB | 1 | 0 |
| Go (containerd v2.4.1 client) | 17.0 MB | 18.9 MB / 0.45 s | 17.0 MB | 5 | 0 |

## Spike 5 — Go or Rust, part by part

**What each side had to write that the other was given** (node-rs/src/main.rs vs node-go/main.go):
- Rust wrote: the image walk (index -> manifest -> config) and the layer chain id; the OCI spec
  from a dumped template (no `oci.With*` helpers); runsc's runtime options as a hand-declared
  prost message; a lease around snapshot prepare + container create (without it the GC took a
  fresh snapshot, see spike 1); waiting for task exit before container delete (the raw API lets
  a container go while its task exists and orphans the task bundle across restarts; the Go
  client refuses); the snapshot remap labels for user namespaces. The run path is ~230 lines in
  Rust against ~75 in Go.
- Go wrote: a `cio.Creator` handing the shim a plain path, because `cio.LogFile` sends a
  `file://` URI the runsc shim rejects (Rust passes the path directly). Nothing else; Go also
  has the registry/distribution libraries Pamir's registry would want.
- Both: the transfer service works from both (Rust bindings include it), and the sandbox API
  is useless to both (runsc shim does not implement it).

**The shim**: Rust saves ~2.0 MB cgroup memory (~0.85 MB PSS) per pod: 3-6.5% of what an idle
sandbox already holds, straddling the plan's one-twentieth line depending on the measure
(left to the user). Idle CPU: no difference (both zero beyond gVisor's own cost for the route
+ rule). Throughput under gVisor: Rust wins only with a 1 MiB pipe (730 vs 670 MB/s); under
runc they tie. If the measure is PSS, the plan's rule gives Go (a tie); if cgroup charge,
Rust; a micro-VM plan tips it to Rust either way.

**The node program and relay**: Rust is clearly ahead on footprint: node 5 MB vs 17 MB idle,
relay 3.8 MB vs 27-73 MB at 1000 connections, relay throughput 2.3 vs 1.7 GB/s. Against that,
Rust needed ~3x the code for the containerd side and two correctness traps the Go client
handles (leases, task-before-container delete). The numbers favour Rust for the relay
decisively and for the node program on memory.

## Not run
- Spike 3 on a Mac (no Mac).
- A true machine reboot (container restart stands in).
- The relay's DNS rate cap; sockmap; the plan's restart-under-load e2e case.
- 100 idle sandboxes (stopped at 50, see above).
- BuildKit against a token-checking registry (no Pamir registry exists).
- System-call counts for idle shims (only sentry CPU was measured).
- Kernel routing over a veth as a throughput baseline (loopback was used).
- netd's real relay (its copy loop, `internal/sockets.Splice`, was reproduced standalone).

## Spike 6 — narrowing host-uds, and /run/pod as an in-memory tmpfs

Same kind of container as before (recreated by setup-node.sh), runsc 20261005.

### host-uds (spike6/hostuds.sh)
Grouped pod: `net` mounts a dir holding a host-served `egress.sock`; `app` mounts a dir holding
a host-served `host.sock`. runsc's config sets host-uds sandbox-wide; `dev.gvisor.flag.host-uds`
on one container overrides it for that container (runsc's `overrideAllowlist` admits this flag
without `allow-flag-override`, runsc/config/flags.go).

| case | runsc host-uds | net override | app override | net -> egress.sock | app -> host.sock | app bind in its host dir |
|---|---|---|---|---|---|---|
| h1 | all | | | ok | ok | creates a real host socket |
| h2 | open | | | ok | ok | sandbox-internal socket only |
| h3 | (none) | | | refused | refused | sandbox-internal only |
| h4 | (none) | open | | **ok** | **refused** | sandbox-internal only |
| h5 | (none) | open | all | ok | ok | creates a real host socket |

- host-uds is per container (each container has its own gofer): sandbox none plus `open` on
  netshim's container alone gives netshim the relay and every other container no host socket.
- Any container's own annotation can raise it (h5): Pamir must never pass `dev.gvisor.flag.*`
  from a caller's spec. (Under Kubernetes today containerd passes `dev.gvisor.*` pod annotations
  through, so whoever writes yaac's pod specs can set it too; only yaac's server does.)

### /run/pod as a pod-wide sentry tmpfs (spike6/tmpfs.sh)
Annotations `dev.gvisor.spec.mount.runpod.{source=<path>, type=tmpfs, share=pod}` on the sandbox
container; two containers mount `<path>` at /run/pod, either as `type: tmpfs` (memory-backed) or
`type: bind` (disk-backed). Pod limit 192 MB, swap 0.

| | memory-backed | disk-backed (on the volume's disk) |
|---|---|---|
| socket bound in one container, dialed from the other | ok | ok |
| on the host | nothing (the source path is only a key) | `.gvisor.filestore.<sandbox>` (contents in clear, spike 4) |
| empty | no cost (pod 25 MB either way) | no cost |
| 64 MB written | +64 MB `shmem` in the pod's cgroup; freed on rm | +64 MB `file` (page cache); freed on rm |
| 256 MB into a 512 MB tmpfs, past the 192 MB pod limit | **whole pod OOM-killed** | succeeds: the pages are reclaimable |
| 256 MB into a 16 MB tmpfs | ENOSPC at 16 MB, pod fine | (ENOSPC at the size, spike 1) |

(A first disk-backed run with its host dir on the container's tmpfs `/data` charged shmem and
OOM-killed like the memory one: a disk-backed tmpfs is only as reclaimable as the filesystem its
host dir is on.)

So for /run/pod, which holds socket files and little else: memory-backed with a small cap
costs nothing idle, leaves nothing on the host, and a program filling it gets ENOSPC.
Memory-backed is unsuited to yaac's scratch (GiB) and builder state (24 GiB) tmpfs mounts: that
would pin up to their size in pod memory and OOM-kill the pod instead of paging.
- h6: sandbox none, `all` on netshim's container alone: netshim binds `ingress.sock` in the
  relay's dir and a host process connects to it (yaac's inbound path), while the app container
  still gets "connection refused" on the host socket in its mount. Since the plan keeps netshim
  binding `ingress.sock`, netshim needs `all` (not `open`); its only host mount is the relay dir.

## Spike 7 — capping a container's output by collapsing its head (spike7/collapse.sh)
- Filesystems (`fallocate --collapse-range` on a 1 MiB file): ext4 ok, overlayfs over ext4 ok,
  tmpfs "Operation not supported".
- A gVisor pod (pamir-node, output file pre-created on ext4, held O_APPEND by runsc's
  containerd shim) printed `line N abc…` nonstop, ~3.5 MB/s. Every 0.2 s, when over 1 MiB, the
  oldest whole 4 KiB blocks were collapsed to leave ~256 KiB. 20 s: 60 collapses, 65 MB
  removed; final file 1,005,948 bytes = one contiguous run of lines 1400691..1420808, 0 gaps,
  0 malformed, 0 NUL bytes; first line partial (cut mid-line at a block boundary).
- Fallback `truncate -s 0` (MODE=truncate), 10 s: 23 cuts, writer continued at the new end,
  final file contiguous, allocated == size (not sparse); each cut drops all history.
- Not tested: xfs (documented to support collapse), a follower reading across a cut.

## Spike 8 — imports of every socket of a name, as one socket file per target (spike8/)
net-rs extended: the relay writes `<sockdir>/imports/site.list` (pods of the namespace declaring
`site` with the importer in their caller list; replaced whole, only on change; 0.5 s scan) and
netshim (`--import site`) polls it every 0.5 s, keeping `/run/pod/site/<pod>.sock` for each,
bound in the pod's memory-backed /run/pod tmpfs; a connection to one goes to the relay's
`import-site.sock` with a TLV naming the target, which the relay checks against the target's
caller list. Router pod (pods/ is spike8/router.json): netshim, stock Envoy 1.34 routing
`Host: a|b|c.example` to pipe clusters `/run/pod/site/rel-a|b|c.sock`, and a busybox client.
Releases are host stand-ins (`sockcheck httpserve` behind the relay's stamp).

| Step | /run/pod/site | a.example | b.example | c.example |
|---|---|---|---|---|
| rel-a only | rel-a.sock | `served-by=rel-a caller=router-1` | 503 | 503 |
| rel-b added (file appeared in 736 ms) | rel-a, rel-b | rel-a | `served-by=rel-b caller=router-1` | 503 |
| rel-c added, caller list names someone else | unchanged (never listed) | rel-a | rel-b | 503 |
| rel-a removed (file gone in 275 ms) | rel-b | 503 | rel-b | 503 |

- netshim read the list through the gofer and saw each host-side rename within one poll.
- The host sees nothing of /run/pod (the tmpfs key dir is empty).
- Acting as a compromised netshim, naming targets straight at the relay's import socket:
  `rel-b` carried; `rel-c` refused ("not in its caller list"); gone `rel-a` and `../ns2/x`
  closed. The relay's check, not the list, is the wall.
- Envoy needed nothing Pamir-specific: plain pipe endpoints. The router's routes name release
  pod ids, so a release flip is a route-file change.

### Spike 8b — pushing the target list instead of polling it
- **Cost of the 0.5 s poll** (spike8/pollcost.sh; 20 idle pods, netshim with no iptables rules,
  120 s): 857 sentry ticks = **3.6 ms CPU per second per pod** (≈0.36 CPU per 100 pods), all
  in the sentry (gofer 0: directfs opens host files itself). Baseline without the import: 0.
  The relay rescanning its 21 pod files every 0.5 s: 19-23 ticks / 120 s (≈0.2% CPU).
- **Push** (net-rs: the relay binds `control.sock` in every pod's dir and sends
  `{"import":"site","pods":[...]}` lines on connect and on change; netshim holds the connection,
  reconnects with backoff 0.2 s doubling to 5 s; the relay sleeps on an inotify watch of its
  directory with a 30 s rescan): 20 idle pods 3 sentry ticks / 120 s (0.01 ms/s per pod: noise),
  relay 1 tick / 120 s, relay alone idle 0 ticks / 60 s.
- **Latency** (spike8/run.sh, checks by `ctr exec`, itself tens of ms): a target's file appeared
  in 106 ms, a removed one's went in 70 ms (poll: 736 / 275 ms).
- **Relay restart**: with the relay stopped, rel-a re-added and rel-b removed; on restart netshim
  reconnected and resynchronised: rel-a's file back in 725 ms, rel-b's gone in 104 ms (bounded
  by netshim's reconnect backoff). Files stayed as they were while the relay was down (and
  every connection then fails anyway, the relay carrying them).

### inotify inside gVisor (for files written from outside a pod)
busybox `inotifyd` on a host bind mount, host then creates a file and renames one in, then a
file is written from inside: under runsc only the inside write produced events; the host's
create and rename produced none. Under runc all of them did. A gVisor pod cannot watch a file
the host or another pod writes; it can only poll it or be told over a socket.

## Spike 9 — the host table check, and the relay's watch (spike9/, nft-rs/)
In the spike container's netns with floor.sh's tables loaded; nft-rs is a netlink tool with
no library (`nftcheck gen`, `nftcheck monitor`).
- Full check with the CLI, `nft -j list table inet pamir` (991 bytes): 4.2 ms CPU each
  (0.22 s user + 0.62 s sys / 200), 4.2 ms wall. Once a second = 0.4% of a CPU.
- Ruleset generation over netlink (NFT_MSG_GETGEN, bumped by any change in the netns):
  2.1 µs CPU each (100,000 reads). Once a second ≈ 0.0002% of a CPU.
- Change events (NETLINK_NETFILTER, group NFNLGRP_NFTABLES, socket bound first or nothing
  arrives): an `nft add table` + `delete table` produced events ~8 ms after the command
  started (that includes the nft CLI's own run); idle 60 s: 0 ticks, 1 thread.
- Lost events: rcvbuf 4096, reading paused 3 s, 2,000 changes: the first read returned
  ENOBUFS ("No buffer space available"), then the events still queued. A dropped event is
  reported, not silent.
- Relay (RESCAN=3600, i.e. no periodic rescan): frozen with SIGSTOP, 12,000 create+rename churns
  in its directory (~48k events against max_queued_events 16,384), then a new pod file; thawed,
  it took the new pod at once: it rescans the whole directory on any wake, the queue overflow's
  included, so nothing is lost without a timer.
