Spike results for request 15: carrying a socket between machines, in a WireGuard tunnel

**ALERT (the user asked to hear at once): the tunnel works, but kernel WireGuard throughput is far below what the relay does on one machine.** One stream through both relays inside the tunnel carried 166–185 MB/s, against 1.96–2.15 GB/s on one machine. Plain TCP inside the tunnel with no relays carried the same 160–182 MB/s, so the cost is WireGuard's, not the relays'. The same stream over TLS between the same two containers carried 776–795 MB/s (TLS 1.3, AES-GCM) and 628–632 MB/s (ChaCha20), even through socat's userspace copies. More streams don't help: 2 and 4 parallel streams in one tunnel totalled the same 170–179 MB/s. During a stream one `wg-crypt` kworker sat at 97% of a CPU. Searching turned up the known reasons: one kernel WireGuard tunnel is one UDP flow, processed mostly on one core whatever it carries (NetDev 0x18 paper and its 2025 netdev follow-up); and the kernel driver handles every 1420-byte packet singly, while wireguard-go (Tailscale) beat it by adding UDP GSO/GRO. A Linux Plumbers 2024 talk aimed to bring GRO to the kernel driver, and I found no sign it has landed. Caveat: all the "machines" are containers on one busy 8-vCPU VM, so encryption and decryption share cores with each other and with other workloads. Reports from cloud VMs land in the same range, though (about 0.4–1.5 Gb/s through WireGuard where unencrypted traffic does 2–10 Gb/s). Everything else in the request works: placement checks, NAT, removed peers (with one correction below), restarts. The options are under "Throughput" at the end.

Setup: four privileged containers on this host, from one image (Ubuntu 26.04, wireguard-tools, nftables, socat), all on two internal podman networks with no host gateway. Network A holds wgc (control node, 10.231.1.10) and wg2 (worker, 10.231.1.12). Network B holds wg1 (worker), behind wgr, a router that masquerades B onto A, so wgc has no route to wg1 at all. Tunnel addresses: control 10.99.0.1, wg1 10.99.0.2, wg2 10.99.0.3. Spike relay extended (behind `--tunnel <ip> [--control <ip>]`): a pod file may name `node` and `broker_node`, and a connection to another node's pod or broker is a TCP connection to that node's relay on port 7000, with the stamp in front and a TLV 0xE5 saying egress or import. The receiving relay delivers it only if the stamped pod is placed on the node whose tunnel address it came from. A worker accepts only from the control node. Pods are stand-ins: processes in a network namespace of their own (loopback only) as uid 54321, with brokers and pod sockets as pamir-broker. The pod-to-relay side is unchanged from the one-machine spikes. Scripts: /home/ben/pamir-spikes/r15/ (setup.sh, tunnel.sh, relays.sh, services.sh, identity.sh, removed.sh, layers.sh, tput.sh, tls.sh, par.sh, cpu.sh, openlat.sh, nat.sh, restarts.sh).

**On the host:** creating the first `wireguard` link loaded the WireGuard module on the host (`wireguard 114688` in /proc/modules). It is still loaded, as asked. The host's AppArmor profile for `/usr/bin/wg` applies even inside a privileged container: `wg set wg0 private-key /run/wg.key` failed with `fopen: Permission denied` as root, and worked with the key under /etc/wireguard. Pamir would configure the interface over netlink itself and not meet this, but a script using `wg` would.

## 1. Does it work at all here? Yes.

- Each machine made `wg0` in its own namespace and set its key and port there, which is where WireGuard's UDP socket stays. It then moved the interface into a namespace `tun` holding only lo and wg0 (plus the kernel's tunl0 stub), and set the address there. The encrypted packets leave by the container's own network: the control node sees wg2 at 10.231.1.12 and wg1 at the router's 10.231.1.2. The handshake came up in seconds.
- The relay runs as `pamir-relay` with only the capabilities spike 12 found (SYS_ADMIN, NET_BIND_SERVICE), started inside the tunnel namespace (`nsenter --net`, then `setpriv`). Its pods' unix sockets work as before, since path sockets don't belong to a network namespace. Binding port 7000 needs no capability. The relay could equally stay in the floor namespace and open its tunnel sockets from a thread that has entered `tun`. Running it entirely in `tun` was simpler and loses nothing in this spike.
- Nothing else reaches the tunnel's addresses:
  - from the control node's own namespace, 10.99.0.2 and even its own 10.99.0.1:7000 are "Network is unreachable";
  - a pod namespace on any machine has no route;
  - the router has no route;
  - the control node can't reach wg1's underlay address at all.
- One detail: on a machine with a default route (wg1, via the router), a process outside `tun` sending to 10.99.0.x sends it out the underlay, not into the tunnel. Nothing answers, and nothing reaches the tunnel, but the packets do leave. The floor could drop 10.99.0.0/24 to make that explicit.

## 2. A socket carried between machines, both ways: yes, with the stamp.

- A pod on wg1 (behind NAT) and a pod on wg2 dialled their `egress.sock`. Their relays dialled the control node's relay through the tunnel, and the broker there logged `pod=podw ns=ns1 dst=127.0.0.1:9000` and `pod=podx …`.
- A program on the control node (pod `server`) dialled `import-w1.sock` and `import-w2.sock`. The control relay dialled each worker's relay directly (wg1's only through the tunnel, since it has no other address the control node can reach). The worker pods' sockets answered `broker: pod=server ns=ns1`.
- The importing relay checks only the target's caller list, since a path socket's availability is known only on the target's node. The receiving relay checks both again.

## 3. The worker behind NAT: works, and needs the keepalive.

The router's UDP conntrack timeouts were lowered to 60 s (both `nf_conntrack_udp_timeout` and `_stream`; the defaults are 30 and 120). wg1 brought the tunnel up, then everything was left idle for 180 s and the control node dialled wg1's pod:

| wg1's persistent keepalive | NAT mapping after 180 s idle | control node dials wg1's pod |
|---|---|---|
| 25 s | still there (the keepalive refreshes it) | 3 of 3 opened, 1.2 ms |
| off | gone | 3 of 3 failed |

So the keepalive must be shorter than the shortest NAT timeout the worker sits behind. 25 s is WireGuard's usual figure and is under common UDP timeouts (30 s unreplied, 120 s for an established flow on Linux). With the keepalive back on, the control node reached wg1 again at once.

## 4. Identity

- **A connection stamped with a pod placed on another node is refused.** I gave wg2's relay a lying pod file, as a compromised node's would be, saying podw (placed on wg1) runs on wg2. Its pod's connections then went out stamped podw from 10.99.0.3. The control relay refused all 3: `refused egress for ns1/podw from 10.99.0.3: it is placed on 10.99.0.2`, and the broker saw none.
- **Workers don't reach each other.**
  - wg2 → wg1's relay gets "No route to host": wg2's only peer is the control node, allowed 10.99.0.1 alone.
  - wg1's relay refuses anything not from 10.99.0.1, even a connection from wg1's own tunnel address: `a worker takes them only from the control node`.
- **A worker can't send from another worker's tunnel address.** wg2 added 10.99.0.2 (wg1's) to its own wg0 and connected to 10.99.0.1:7000 from it. wg2's interface encrypted and sent 384 bytes of SYN retries to the control node, and the control node took nothing from wg2's key (0 bytes counted, nothing on its wg0 per tcpdump). The connect timed out. From wg2's own address it connected at once. WireGuard drops a packet whose inner source isn't among the sending peer's allowed IPs, and that is exactly the check this rests on.
- **A removed peer: it can open no more, but its open connections end only if the relays make them.** A flow ran from wg1's pod to an echo service on the control node (1-byte round trips every 5 ms), then wg1's key was removed from the control node:

  | relays' TCP settings | control relay's end | wg1 relay's end | new connection from wg1 |
  |---|---|---|---|
  | defaults | still established after 90 s, and would stay so: nothing is sent to it and it sends nothing | held until the pod gave up (then closed, but its FIN never arrives) | fails |
  | keepalive and `TCP_USER_TIMEOUT` 10 s (`PEER_TIMEOUT=10`) | closed within 15 s | closed within 15 s; the pod's flow ended with a read error | fails |

  The kernel only stops taking packets. It ends nothing, so "what it had open ends" in "Removing a node" holds only if the relays set keepalive and `TCP_USER_TIMEOUT` on connections between machines. Better still, the control relay could close every connection from a node's tunnel address when that node is removed, since the removal passes through Pamir. Adding the key back let wg1 open again at once.

## 5. What it costs

Throughput, one 2 GB stream, run back to back while the host was moderately loaded (another workspace's eslint was running):

| path | MB/s (2 runs) |
|---|---|
| one machine: pod → relay → broker → TCP sink | 2147, 1959 |
| plain TCP over the underlay, wg2 → control (no tunnel) | 3444, 3508 |
| plain TCP inside the tunnel, wg2 → control (no relays) | 160, 182 |
| **through both relays inside the tunnel, wg2's pod → control's broker** | **169, 166** (earlier run 185, 181) |
| the other way, control's program → wg2's pod | 185, 183 |
| through the NAT (wg1), tunnel only / both relays | 135, 136 / 143, 144 |
| TLS 1.3 (AES-256-GCM) over the underlay, via socat at each end | 776, 795 |
| TLS 1.2 ChaCha20-Poly1305, via socat | 632, 628 |
| plain TCP via the same socats (their copying alone) | 1796, 1708 |
| 2 / 4 parallel streams inside one tunnel, total | 170 / 179 |

Spike 13's one-machine figure was 1.9–2.2 GB/s, and this run's 1.96–2.15 matches it. Inside the tunnel the relays cost nothing measurable. The tunnel alone takes the stream from 3.4 GB/s to about 0.17 GB/s.

Time to open a carried connection and get the first byte back (the broker's or pod socket's answer), 1000 opens each, two runs:

| path | median | p90 | p99 |
|---|---|---|---|
| one machine, egress | 438–447 µs | 649–661 µs | 1.25–1.72 ms |
| one machine, import | 438–458 µs | 676–677 µs | 1.77–2.17 ms |
| between machines, egress (wg2 / wg1 via NAT) | 1.46–1.69 ms | 2.7–3.7 ms | 4.9–7.1 ms |
| between machines, import (to wg2 / wg1) | 1.57–1.67 ms | 2.9–3.4 ms | 5.4–6.0 ms |

Opening a connection between machines adds about 1.1–1.2 ms at the median and 4–5 ms at p99. Most of that is the tunnel's own latency on this rig: ping inside the tunnel averaged 1.09 ms (max 6.7) against 0.055 ms on the underlay, and an open needs about one tunnel round trip for TCP's handshake plus one for the first byte. Every open of the 12,000 succeeded.

## 6. Restarts

- **The node program**: nothing in the path between machines involves it. A carried connection runs relay to relay. The WireGuard interface, once configured, is kernel state that needs no process: here it was made by `ip` and `wg` commands that exited, and it carried everything afterwards. So stopping the node program at either end, while a flow runs or a new one opens, changes nothing about the tunnel or the relays. This spike has no node-program connection to the control side, so there is no flow of its own to break.
- **The relay**, restarted at each end while a flow ran (wg2's pod ↔ an echo service on the control node, round trips every 5 ms) and while connections opened every ~5 ms (control's program → wg2's pod):

  | restarted | running flow | opens across the restart | afterwards |
  |---|---|---|---|
  | control node's relay | ended (read error at the restart) | 723 of 800 opened, 77 refused | new flows open normally |
  | wg2's relay | ended | 740 of 800 opened, 60 refused | new flows open normally |

  The refusals cover roughly 0.3–0.4 s, mostly the script's own pause between stopping and starting. A relay restart ends the connections it carries at either end, as on one machine ("every connection it carries, which reconnect"). Opens fail only while it is down.

## Throughput: the options, for the user to weigh

1. **TLS between the relays** (the plan's recorded fallback): 4× the tunnel's throughput on this rig even through socat, and kernel TLS (kTLS) with splice could do better. It costs a TLS handshake per connection, unless the relays keep connections open and multiplex, which would bring back head-of-line blocking between flows. It also needs a certificate or pinned-key check of its own, and it loses "the kernel keeps the tunnel" and the source-address identity, which would have to come from the TLS peer key instead.
2. **Several tunnels per worker** (several WireGuard interfaces or ports, flows spread across them): raises the total across flows, as the NetDev paper shows, but not one stream.
3. **Userspace WireGuard with GSO/GRO** (wireguard-go, as Tailscale ships) in the node program: reported faster than the kernel driver. It keeps the model, but the tunnel then lives in a process that a node-program restart would take down.
4. **Measure on two real machines first.** This rig makes both ends share one loaded VM's cores, so a pair of real servers may do better. The one-core-per-tunnel limit is known and won't go away, though.

Sources for the throughput findings:
- NetDev 0x18, "Achieving Linear CPU Scaling in WireGuard with an Efficient Multi-Tunnel Architecture": https://iris.polito.it/retrieve/4cdd2a3e-6718-4276-8d85-751eaf2e4551/netdev-0x18-paper23-talk-paper.pdf
- its netdev follow-up on threaded NAPI: https://lists.openwall.net/netdev/2025/05/30/22
- Tailscale, Surpassing 10Gb/s: https://tailscale.com/blog/more-throughput
- LPC 2024, WireGuard perf: https://lpc.events/event/18/contributions/1968/attachments/1534/3213/LPC24_%20WireGuard_perf.pdf
- kernel bug 218412: https://bugzilla.kernel.org/show_bug.cgi?id=218412
- Launchpad 2004145: https://bugs.launchpad.net/bugs/2004145

Left running: the four containers wgc, wg1, wg2, wgr, and the networks pamir-wg-a and pamir-wg-b, in case you want more runs. I'll remove them at the final cleanup.
