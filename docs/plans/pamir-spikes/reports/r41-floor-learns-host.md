Spike 40 results: what the floor learns of a host

**The route-following set works as a wall, with two things the plan must add.**
- **Without it, both pods reached the services behind both tunnels:** a main-table tunnel routing 151.101.0.0/24, and a Tailscale-like table 52 routing 104.16.0.0/24 behind an `ip rule`.
- **With a stand-in for pamird following every table's routes over netlink, neither pod reached either.**
  - An opening for one pod to one tunnelled address and port passed for that pod alone; UDP to the same address didn't.
  - Everything public by the uplink still passed.
  - The set is floor state, so it stays in force while the follower is down. A route added in that window got through the floor, and the host's second-layer forward rule caught it.

**What the plan must add:**
1. **The follower must drain the netlink socket before it applies.** With one nft transaction per message, 300 routes took 4 s and 301 transactions. Taking everything queued first, then one transaction, took 57 ms and 2. With the kernel's default 208 KiB buffer, a burst of route changes (2,000 in 41 ms, or 300 at once) overflowed it (`ENOBUFS`). The resync (drop what is queued, read every table again, from spike 11) left the set exactly right each time, but a 4 MiB buffer avoided the overflow.
2. **A full tunnel kept in another table breaks every pod, not just the wall.** A default route in table 52 (a Tailscale exit node) makes `ip rule 5270 lookup 52` catch the host's own replies to the pods, so they leave by the tunnel and every pod connection dies. A rule `to <pod range> lookup main` ahead of it (priority 5200 here) restores the pods. Under that full tunnel the tunnel becomes an uplink and its prefixes leave the set. That is the operator's choice the report describes, and pamird should warn.

**My judgement: a wall in the same sense as `nodeaddrs`, not merely a best effort.** It is floor state that nothing else flushes, and it errs toward blocking at every edge I tried:
- a second interface on the uplink's subnet;
- a moment with no default route;
- routes in tables pod traffic never uses.

Its one opening is a route added while pamird is down, which the host's forward rule covers as defence in depth. Its correctness rests on the definition of an uplink. A device that gains a default route (a full-tunnel VPN, OpenVPN's def1 pair, an exit node) stops being blocked at once, by design. That should take an explicit operator setting, or at least a loud warning.

## Part 1: the floor's new lines

The floor here is the plan's listing exactly, with counters, plus the `tunneled` set for part 2.

1. **`ip hdrlength != 5` is right.**
   - nft compiles it to "load byte 0 of the network header, mask `0x0f`, compare not-equal 5": the IP header length in 32-bit words, which is 5 exactly when there are no options.
   - What happened to each packet with options:

     | packet from a pod | the floor's `accept_source_route` 0 (a new namespace's default) | set to 1 |
     |---|---|---|
     | `ping -R` (record route) | **dropped by the rule** | dropped by the rule |
     | UDP with LSRR via the floor's own address | dropped by the kernel before the rule (source routing refused) | **dropped by the rule** |
     | UDP with SSRR via the floor's own address | dropped by the kernel | dropped by the kernel (the next hop isn't on-link) |
     | UDP with LSRR via the gateway | dropped by the kernel | **dropped by the rule** |
     | anything with options reaching the far end | **none** | **none** |

     So the sysctl alone stops source routing, and the rule stops every other option. The rule also holds if the sysctl is ever 1.
   - **Fast path:** iperf3, pod to the internet, 3 × 5 s each way, interleaved: 15.9–17.2 Gbit/s with the rule against 16.7–17.2 without. No measurable cost.
2. **`denied`** = `{ 93.184.216.34, 151.101.0.0/24 }`, an address and a prefix:
   - both pods were dropped at both (12 counted by the `denied` rule);
   - with an opening `p2 → 93.184.216.34:80`, p2 got `:80` and nothing else there: UDP `:7`, ping and 151.101.0.10 all got no answer;
   - p1 was still dropped.
3. **The last rule accepting `meta l4proto { tcp, udp, icmp }`:**
   - **TCP, UDP and ICMP pass, with replies.** curl, a UDP echo (`internet: hello`), and `ping` 3 of 3, rtt 0.09 ms. Through the masquerade the far end sees `45.1.1.2 > 93.184.216.34: ICMP echo request` and replies to `45.1.1.2`; the host's conntrack takes the reply back to the pod, and UDP likewise.
   - **GRE, IPIP, protocol 41 and ESP from a pod are dropped:** 5 each sent, all 20 fell to the floor's policy drop, and the far end saw none. With the last rule put back to `meta nfproto ipv4 accept`, the far end received all 5 of each.
4. **The three settings in a new network namespace** on this kernel (7.0):

   | setting | `all` | `default` | `lo` | how the kernel combines `all` and the interface's |
   |---|---|---|---|---|
   | `accept_source_route` | 0 | 0 | 0 | both must allow it (AND), so `all=0` is enough |
   | `accept_redirects` | 0 | 1 | 1 | with forwarding on (the floor), both must allow it (AND), so `all=0` is enough |
   | `send_redirects` | **1** | **1** | 1 | **either one enables it (OR), so `all=0` is not enough** |

   - A veth made after setting only `all` to 0 still had `send_redirects=1`, which with OR semantics means redirects are still sent.
   - A veth made after `default` was also set to 0 had all three at 0.

   So pamird sets `all` and `default` to 0 before it makes any veth, and `send_redirects` is the one that needs both.
   - The combining rules are the kernel's: `IN_DEV_TX_REDIRECTS` is OR, `IN_DEV_SOURCE_ROUTE` is AND, and `IN_DEV_RX_REDIRECTS` is AND when forwarding. The values were read in this run.
   - Not shown by experiment: a redirect actually sent. The floor gives each pod its own veth, so the "out the way it came in" case that makes a redirect doesn't arise there.

## Part 2: destinations the host routes out of something that isn't its uplink

**The host** (all in namespaces):
- `wan0` 45.1.1.2/24, with the default route via 45.1.1.1;
- `tun1` routing 151.101.0.0/24 in the main table;
- `ts0` routing 104.16.0.0/24 in table 52, with `ip rule pref 5270 lookup 52`;
- a Docker-like bridge `br4`, 172.17.0.0/16;
- a service behind each;
- the floor and two `egress` pods, p1 and p2.

**The stand-in** (r41/routes.py):
- subscribes to `RTMGRP_IPV4_ROUTE`, then dumps every table (`RTM_GETROUTE`, table unspecified), then follows `RTM_NEWROUTE` and `RTM_DELROUTE`;
- an uplink is any device with a default route, or both halves of def1, in any table, or a pinned list;
- the floor's `tunneled` set gets every unicast route whose device isn't an uplink, the pods' range and the floor's link excepted, collapsed into non-overlapping prefixes (so the interval set takes them) and applied as a difference in one nft transaction;
- it also keeps an `uplinks` set in the host's table for the second layer.

1. **Without the set** (the hole): both pods reached `tun1-service` and `table52-service`. The bridge was already dropped as non-public.
2. **With the follower:**
   - the set held `45.1.1.0/24, 100.100.1.0/30, 104.16.0.0/24, 151.101.0.0/24, 172.17.0.0/16, 172.30.1.0/30`, and `uplinks = { wan0 }`;
   - neither pod reached either tunnel's service (`tunneled` drops counted), and the internet passed for both;
   - **an opening `p1 → 151.101.0.10:80`:** p1 got `tun1-service`; p2 didn't; p1's UDP to the same address didn't; p1 to 104.16.0.10 didn't.

   45.1.1.0/24 is in the set because a second NIC (`wan1`, made for the edge cases) has an address on the uplink's own subnet. Its connected route isn't an uplink's, so the uplink's own subnet got blocked. That errs safe, and an operator's pinned uplink list or part 3's prefix in `nodeaddrs` settles it.
3. **The edges:**

   | case | what the follower did | effect |
   |---|---|---|
   | a default route in table 52 (a Tailscale exit node) | uplinks became `{ts0, wan0}`; 104.16.0.0/24 and ts0's /30 left the set | **every pod broken**: the host's route to a pod became `via 100.100.1.2 dev ts0 table 52`, so replies went into the tunnel. With `ip rule pref 5200 to 10.250.0.0/16 lookup main` added: the host's route to a pod was back to `pamir0`, and p1 reached 104.16.0.10 through the exit node (the tunnel now an uplink, so allowed) |
   | OpenVPN's def1 pair via tun1 | uplinks `{tun1, wan0}`; 151.101.0.0/24 and tun1's /30 left the set | the pods follow the full tunnel, as for any uplink |
   | only one half of def1 | not counted as a default; tun1 back to a non-uplink, its routes back in the set | right |
   | the default moved wan0 → wan1, as one `replace` | uplinks `{wan1}`; 45.1.1.0/24 (wan0's subnet, now not an uplink's) entered the set | the internet still passed, by wan1 |
   | the default deleted, then added 0.3 s later (a network manager's way) | in between, uplinks `{}`, so every route, the uplink's subnet included, entered the set; afterwards back to normal | errs safe for 0.3 s; no internet in that gap anyway |
   | two uplinks (defaults on wan0 and wan1, metrics 100 and 200) | uplinks `{wan0, wan1}` | both subnets left the set; the internet passed |
   | one route added and removed 1,000 times, as fast as `ip -batch` (2,000 changes in 41 ms) | with the default buffer: `ENOBUFS` several times, each followed by a resync. With 4 MiB and the drain: 2,600 messages read, 6 transactions in all, no loss | the set ended correct each time (the route, removed last, absent) |

4. **Cost:**

   | | default receive buffer (208 KiB) | 4 MiB buffer, the follower draining before it applies |
   |---|---|---|
   | 300 routes at once (a tunnel coming up) | overflowed: `ENOBUFS`, one resync, **in the floor's set 45 ms after the batch began** | 300 messages read, 2 transactions, **57 ms** |
   | the same 300 removed | `ENOBUFS`, resync | 300 messages, 2 transactions |
   | 2,000 flapping changes | `ENOBUFS` ×3, resyncs; CPU 50 ms | 2,000 messages, 2 transactions |
   | idle, 20 s | **no system calls** (blocked in one `recv`) | same |
   | before the drain was added, 4 MiB | — | 300 messages, **301 transactions, 4 s** |

   - A route change costs one netlink message, and with draining one transaction for however many changes are queued.
   - Spike 11's resync rule applies unchanged: on `ENOBUFS`, drop what is still queued, read every table again, apply the difference. Forced with a 4 KiB buffer and the follower stopped across 2,000 changes, the resync dropped 8 queued reads, re-read every table, and left the set holding exactly the one route that remained and not the one removed last.
5. **The follower down: the host's second layer.**
   - Follower stopped, then a route `185.199.110.0/24 via tun1` added, with a service behind it: the floor's set didn't have it, and **p1 reached it**.
   - Added to the host's `forward` chain: `iifname "pamir0" ip saddr . ip daddr . tcp dport @opened accept` followed by `iifname "pamir0" oifname != @uplinks drop`. Then **p1 and p2 were both dropped** there, and the internet still passed.
   - **An opening that leaves by a tunnel:** with `p1 → 185.199.110.10:80` opened, p1 got through both layers (the floor's `opened`, then the host's), and p2 didn't. The plan's masquerade (every interface but `pamir0`) gave it the tunnel's address.
   - **With the masquerade limited to uplinks** (the report's rank 7), and the tunnel's far end not routing the pods' range back, the opened dial got **no answer**: it left by the tunnel with a pod's source. Adding `ip saddr . ip daddr . tcp dport @opened masquerade` fixed it.

   So either keep the plan's masquerade, or give every opening a masquerade rule. Both layers' `opened` accepts are needed.
6. **Judgement:** see the lead. A wall like `nodeaddrs`, stale only while pamird is down, which the host layer covers. It errs toward blocking at every edge but one: a device that gains a default route stops being blocked at once, by the definition of an uplink.

## Part 3: the host's own networks (measured only)

**The host is 45.1.1.2/24.** The gateway (45.1.1.1) and a neighbour (45.1.1.7) are on that /24, each with a service, and each takes broadcasts to UDP `:7`.

| destination | today (`nodeaddrs` = 45.1.1.2) | with the connected prefix (`nodeaddrs` = 45.1.1.0/24) |
|---|---|---|
| neighbour 45.1.1.7:80 | **reached** (it saw the host's address) | dropped (`nodeaddrs`) |
| the gateway's own service 45.1.1.1:80 | **reached** | dropped |
| directed broadcast 45.1.1.255:7 | the host's table drops it at input. **With that table flushed, the host received it** (counted at its input); the neighbour never does, since the host doesn't forward directed broadcasts | **dropped at the floor** |
| the internet (93.184.216.34) by the gateway | reached | **reached**: the gateway is the next hop, not the destination |
| an opening `p1 → 45.1.1.7:80` | — | p1 reached the neighbour; p2 didn't; p1 to the gateway's service still didn't |

So today a pod reaches the host's subnet neighbours and the gateway's own services on a public-addressed subnet. The connected prefix closes that and moves the broadcast's drop from the host's flushable table to the floor. An opening restores one destination, and nothing else changes.

**Where the prefixes come from:**
- `RTM_NEWADDR` carries the prefix length (`ifa_prefixlen`) and two addresses, `IFA_LOCAL` and `IFA_ADDRESS`. From a dump on this host:

  | interface | IFA_LOCAL | IFA_ADDRESS | prefixlen | the prefix to block |
  |---|---|---|---|---|
  | wan0 (an ordinary /24) | 45.1.1.2 | 45.1.1.2 | 24 | 45.1.1.0/24 |
  | tun1, a peer address (`45.2.2.2 peer 45.2.2.1/32`) | 45.2.2.2 | **45.2.2.1** | 32 | the prefix applies to **`IFA_ADDRESS`, the far end**: block 45.2.2.1/32, and the local address too |
  | wan9, a /32 (as some clouds give) | 45.3.3.3 | 45.3.3.3 | 32 | only itself: **the on-link gateway (`45.3.3.1 dev wan9 scope link`) appears in no address**, only as a scope-link route |
  | wan9, an address in a /8 | 45.0.0.9 | 45.0.0.9 | 8 | 45.0.0.0/8 |

- So the derivation is: each address's local address, and `IFA_ADDRESS/prefixlen` (which for a peer address is the far end's). For a /32 with an on-link gateway, also add the scope-link routes' destinations on that device. In cloud setups those gateways are usually private, but not always.
- **A very large prefix:** an address in a /8 puts 16.7 million public addresses in `nodeaddrs`, every one unreachable from every pod but by opening. A host on a /16 or larger is rare, but install should report the prefix it will block, and refuse or ask above some size (say anything shorter than a /20).

## Versions

- kernel 7.0.0-34-generic (the spike node; the rig is network namespaces inside it)
- nftables 1.1.6, iproute2 as in Ubuntu 26.04, iperf3, tcpdump and iputils-ping installed in the spike node for this
- Python for the stand-in and the services

## Not run

- A real WireGuard or Tailscale device. veth pairs to a namespace stood in for both; routes, tables and rules are what the follower reads, not the device kind.
- Tailscale's actual rule set (5210–5270 with fwmarks); one `lookup 52` rule at 5270 stood in.
- A real network manager's sequence on a Wi-Fi to Ethernet change; replace and delete-then-add stood in.
- IPv6 (the floor is IPv4).
- A cloud host's 1:1-NAT public address (not asked).
- A redirect actually sent by the floor (see part 1.4).

## Scripts

/home/ben/pamir-spikes/r41/:
- setup.sh: the host, tunnels, bridge, floor and pods;
- floor.nft, host.nft;
- serve.py;
- routes.py: the stand-in follower;
- lib41.sh;
- part1.sh, part1b.sh: options, denied, protocols, sysctls;
- part2.sh, part2b.sh: the set, edges, cost, ENOBUFS, the second layer, the exit node;
- part3.sh.

Outputs: part1.txt, part1b.txt, part2.txt, part2b.txt, part2c.txt (the drain), part3.txt.
