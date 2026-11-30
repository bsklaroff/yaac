Spike results for spike 27: the relay with CAP_SYS_RESOURCE alone, its resolver bound by systemd

Nothing failed in a way that changes the design. The socket unit binds UDP and TCP 53 inside the floor's namespace, and the relay answers a pod over both on the sockets it is handed. CAP_SYS_RESOURCE alone exempts the relay from the per-user pipe allowance. The relay with those credentials cannot setns into the floor or open root-only sockets. The design needs one fix: **the namespace's unit must be an early unit** (`DefaultDependencies=no`, `Before=sockets.target`). Written as a plain oneshot, it puts the units in an ordering cycle that systemd neither reported nor resolved cleanly.

Where it ran: a privileged container (rootful podman, identity uid map, so these are the host's own capability checks) booting systemd as PID 1. Image: Ubuntu 26.04, systemd 259 (259.9-0ubuntu0.1); kernel 7.0.0-34-generic. Nothing was installed on the host's systemd. dnsmasq on 127.0.0.1 inside it stands in for the machine's resolver (the relay forwards to its resolv.conf's nameserver). The spike relay (Rust, musl static) gained socket activation: it takes `LISTEN_FDS` from fd 3 and tells UDP from TCP by `SO_TYPE`. The `egress` pod is a network namespace with a veth to the floor's namespace (pod 10.251.0.1/31, floor 10.251.0.0/31, the pod's default route through the floor), as in spikes 2 and 12. Scripts and units: /home/ben/pamir-spikes/r27/ (units/, install.sh, pod.sh, pipes.sh, restart.sh, order.sh).

## 1. The socket unit binds port 53 in the floor's namespace: yes

- `pamir-relay.socket` with `NetworkNamespacePath=/run/pamir/floor`, `ListenDatagram=10.250.0.1:53` and `ListenStream=10.250.0.1:53`. In the floor's namespace, `ss` shows `UNCONN 10.250.0.1:53 users:(("systemd",pid=1,fd=46))` and `LISTEN 10.250.0.1:53 … fd=47`. The relay, started by the first query, has them as fds 3 and 4 and logs `resolver on sockets handed over by systemd (udp 10.250.0.1:53, tcp 10.250.0.1:53)`.
- From the pod: `dig @10.250.0.1 a.test` → `192.0.2.10` over UDP. `dig +noedns big.test TXT` → `;; Truncated, retrying in TCP mode.`, then 3 answers, 665 bytes over TCP. `dig +tcp` → `192.0.2.10`.
- **The address has to exist first.** I put it on the floor's `lo` as `10.250.0.1/32` (from the namespace's unit, before any veth exists).
  - Without the address the socket unit fails: `Failed with result 'resources'`, `Failed to listen on pamir-relay.socket`.
  - With `FreeBind=yes` it binds without the address, but a pod's query then gets `network unreachable` until the address is added; after that, UDP and TCP both answer.

  So `FreeBind=` only hides a missing address. Ordering the socket after the unit that adds it is what matters, and I left `FreeBind=` out.

## 2. What the relay cannot do: confirmed

Tested from a process with the relay's exact credentials (`systemd-run -p User=pamir-relay -p AmbientCapabilities=CAP_SYS_RESOURCE -p CapabilityBoundingSet=CAP_SYS_RESOURCE -p NoNewPrivileges=yes`: Uid 995, CapEff 0000000001000000):

- setns into the floor: `nsenter: reassociate to namespace 'ns/net' failed: Operation not permitted`. The relay binary's own resolver path (`--resolver`, which setns-es from a thread) dies with `setns: Operation not permitted (os error 1)`.
- a root-owned 0660 socket at /run/containerd/containerd.sock (stand-in): `connect: permission denied`.
- a root-owned 0600 socket standing in for the admin socket: `connect: permission denied`.
- control, a 0666 socket: connected.

## 3. Pipes with a few thousand connections held: the exemption holds

The relay under its unit, with `POOL=0` (a pipe each way per connection) and `PIPE_SZ=1048576`, held **3,000** idle connections from a client to a broker, both uid 54411 and holding no pipes. pipe-user-pages-soft=16384, hard=0, pipe-max-size=1048576.

- The relay's pipes, read from outside through `pidfd_getfd`: **6,000 pipes, all 1,048,576 bytes**. Its log reported no pipe smaller than 64 KiB.
- While it held them, a second process of `pamir-relay` **without** the capability: new pipe **8,192 bytes**, growing it to 64 KiB or 1 MiB → `Operation not permitted`.
- The same user **with** CAP_SYS_RESOURCE: new pipe 65,536 bytes, grows to 1,048,576.
- uid 54411 (the pod's user, its own allowance): 65,536, grows to 1 MiB.
- After the client closed: the relay held 0 pipes.

## 4. Restarting the relay: same sockets, and queries wait rather than get lost

| | the relay's fds 3,4 | a query |
|---|---|---|
| before | socket:[3764988184] socket:[3764986234] | |
| `systemctl restart pamir-relay.service` | the same two | UDP and TCP answered at once |
| relay SIGKILLed (`Restart=always`, `RestartSec=2`); queries sent 0.5 s after the kill | the same two, new pid | **UDP answered in 1,815 ms, TCP in 1,805 ms** |
| `systemctl stop pamir-relay.service` (systemd warns the socket is still active) | not running | a UDP query **started it** (socket activation) and was answered in 18 ms; the same two sockets |

systemd holds the sockets throughout, so a query sent while the relay is down stays queued: a datagram in the UDP socket's buffer, a TCP connection in the listen backlog. It is answered when the relay is back, as long as the client is still waiting (dig's 5 s timeout here). None were lost.

## 5. Unit ordering

- **pamird (stand-in) restarted, stopped, started:** no effect on the namespace (same `net:[4026538382]`), the socket unit (active, same fds) or the relay (same pid); the pod's query was answered every time. pamird's stand-in reloads the floor's table whole with `nft -f` on each start, which disturbs nothing.
- **The namespace's unit restarted** (`systemctl restart pamir-floor-init.service`): the pinned namespace survives (same inode; the script is idempotent). But `Requires=` propagates the restart: **the socket unit closed and reopened its sockets (new inodes), and the relay and pamird were restarted.** So that unit must not be restarted on an upgrade (it is a oneshot with `RemainAfterExit=yes` and no `ExecStop=`). Alternatively, the socket could take `Wants=` instead of `Requires=` (not tried).
- **The whole systemd restarted (container restarted as a reboot's stand-in):**
  - **First form, an ordering cycle.** The namespace's unit was a plain oneshot (default dependencies, so `After=basic.target`), with the socket `Requires=`/`After=` it. Socket units are `Before=sockets.target`, and `sockets.target` is `Before=basic.target`, so: socket → namespace unit → basic.target → sockets.target → socket. systemd logged no "ordering cycle" (`journalctl | grep -ci cycle` = 0), yet started the socket after `basic.target` had been reached (critical chain: socket ← floor-init ← basic.target). It came up and answered, but only because systemd quietly broke an order it had been given.
  - **Fixed form:** the namespace's unit with `DefaultDependencies=no`, `After=local-fs.target`, `Before=sockets.target shutdown.target`, `Conflicts=shutdown.target`, `WantedBy=sockets.target`. Boot order: floor-init started and finished → `Listening on pamir-relay.socket` → Reached sockets.target → Reached basic.target → Started pamir-relay.service → Started pamird.service → multi-user.target. Critical chain: socket ← floor-init ← local-fs.target. The pod's queries were answered over UDP and TCP afterwards, with no help.
  - The `After=`/`Requires=` that mattered: socket `Requires=` + `After=` the namespace's unit (without it the socket can bind before the address exists, and fails), and the namespace's unit being early. The relay's `Requires=pamir-relay.socket` + `After=` is the usual pair. pamird's `Requires=` + `After=` the namespace's unit makes a namespace-unit restart restart pamird too.

## 6. What these credentials leave the relay without

- **Ports below 1,024 on the host.** A process with the relay's credentials binding host port 80: `Permission denied`; port 8080: fine (ip_unprivileged_port_start=1024). A published port below 1,024 needs one of: a socket unit per such port (static only), pamird (root) binding it and passing the descriptor over a unix socket, the sysctl lowered, or such ports refused.
- Its descriptor limit comes from the unit: `LimitNOFILE=1048576` (seen in /proc/<pid>/limits; 3,000 connections took 6,000 pipes plus 6,000 sockets).
- Its directory: `RuntimeDirectory=pamir/relay` with `RuntimeDirectoryPreserve=yes` makes /run/pamir/relay the relay's own, kept across restarts.
- Nothing else came up: inotify on its directory, the unix sockets it binds and connects to in pod directories (through the ACL), and its upstream resolver in the host's namespace all worked without a capability.

## The unit files as I ended up with them

```
--- units/pamir-floor-init.service
[Unit]
Description=Pamir floor namespace (stand-in for pamird floor-init)
# Early, like a socket: the relay's socket unit is ordered after it and
# before sockets.target, so this must not wait for basic.target.
DefaultDependencies=no
After=local-fs.target
Before=sockets.target shutdown.target
Conflicts=shutdown.target

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/usr/local/bin/pamir-floor-init

[Install]
WantedBy=sockets.target
--- units/pamir-relay.socket
[Unit]
Description=Pamir relay's resolver sockets, in the floor's namespace
Requires=pamir-floor-init.service
After=pamir-floor-init.service

[Socket]
NetworkNamespacePath=/run/pamir/floor
ListenDatagram=10.250.0.1:53
ListenStream=10.250.0.1:53

[Install]
WantedBy=sockets.target
--- units/pamir-relay.service
[Unit]
Description=Pamir relay (spike 27)
Requires=pamir-relay.socket
After=pamir-relay.socket

[Service]
User=pamir-relay
Group=pamir-relay
AmbientCapabilities=CAP_SYS_RESOURCE
CapabilityBoundingSet=CAP_SYS_RESOURCE
NoNewPrivileges=yes
LimitNOFILE=1048576
RuntimeDirectory=pamir/relay
RuntimeDirectoryPreserve=yes
EnvironmentFile=-/etc/pamir/relay.env
ExecStart=/usr/local/bin/pamir-relay /run/pamir/relay
Restart=always
RestartSec=2

[Install]
WantedBy=multi-user.target
--- units/pamird.service
[Unit]
Description=Pamir node program (stand-in)
Requires=pamir-floor-init.service
After=pamir-floor-init.service

[Service]
ExecStart=/usr/local/bin/pamird-standin

[Install]
WantedBy=multi-user.target
--- units/pamir-floor-init
#!/bin/sh
# Spike 27's stand-in for `pamird floor-init`: make and pin the floor's
# network namespace at /run/pamir/floor (once), bring up its loopback and
# give it the resolver's address there.
set -e
mkdir -p /run/pamir
# a private mount for the pin, as `ip netns` keeps /run/netns
mountpoint -q /run/pamir || { mount --bind /run/pamir /run/pamir; mount --make-private /run/pamir; }
if ! nsenter --net=/run/pamir/floor true 2>/dev/null; then
  touch /run/pamir/floor
  unshare --net=/run/pamir/floor true
  echo "floor-init: made the floor's namespace"
fi
nsenter --net=/run/pamir/floor ip link set lo up
nsenter --net=/run/pamir/floor ip addr replace 10.250.0.1/32 dev lo
echo "floor-init: resolver address 10.250.0.1/32 on the floor's lo"
```

The stand-ins: `pamird-standin` loads a trivial `table inet pamir_floor` into the floor's namespace with `nft -f`, then sleeps. dnsmasq stands in for the host's resolver.

## Not run

- A real `pamird floor-init`, pamird or floor table (stand-ins only), and the host's own systemd (as asked).
- A real machine reboot: a container restart stood in. Its /run is a tmpfs, so the pin and the namespace were gone after each restart, as after a reboot.
- gVisor or runc pods with netshim behind the floor: the `egress` pod is a plain namespace with a veth, which is all the resolver sees.
- IPv6, the relay's published ports and imports under the unit (beyond the 3,000 held egress connections), and `Wants=` instead of `Requires=` on the socket.
