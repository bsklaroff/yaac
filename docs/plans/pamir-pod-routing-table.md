# A routing table for pods' packets

A proposal, not built, and a follow-up to docs/plans/pamir.md. It gives
what an `internet` pod sends out a routing table of its own on the host,
holding only copies of the host's default routes. A pod then reaches
the internet by the host's default gateway and by nothing else the host
routes. A copy that has gone stale sends pods where a default route
pointed a moment ago, or nowhere. Nothing of it has run, and the spikes
that would settle it are at the end.

## What it is for

Today a pod's packet comes out of the netwall by `pamir0`, and the host
routes it as any other: through all its rules and tables, a VPN's and a
tailnet's among them ("The way back to a pod", in docs/plans/pamir.md).
The nftables sets then filter what that routing chose. `nodeaddrs`,
`routed` and the uplinks are read from the host, so they are as old as
pamird's last look. That is a stale filter laid over live routing.

Most of what keeps a pod in does not depend on that look. `nonpublic` is
fixed, the host's `input` drop covers every local address the kernel
knows at that packet, and the host's `forward` chain drops what would
leave by a device that is not an uplink, decided after routing. So a
stale set mostly drops more, not less. What the table adds:

- **Pods use the default route alone.** `routed` takes only routes whose
  devices are not all uplinks. A route that leaves by an uplink but is
  not a default route is allowed today, and always, not only while a
  set is stale: `203.0.113.0/24 via 192.168.1.254 dev eth0`, a static
  route through a router on the LAN to a network numbered from public
  addresses, takes pods there. With the table, a pod reaches that
  network only as the internet would, by the default gateway.
- **On-link neighbours are never reached directly.** A public subnet
  newly added to an uplink is reachable at layer 2 until `nodeaddrs` is
  loaded again. With the table, those neighbours are reached only by
  the gateway, as from the internet, whatever `nodeaddrs` holds.
- **What staleness can mean shrinks.** Today a stale set meets routes
  the host has now. A stale copy holds only routes the host's default
  pointed at earlier, and the kernel removes a copy whose device goes
  down or away, as it does the original.

It is the least urgent of Pamir's netwall work: the current design is
safe, and this narrows it further.

## How it works

Two rules and one table, each carrying protocol 147 as the pods' return
rule does:

```text
ip rule add iif pamir0 not fwmark MARK/MASK lookup 147 priority 1001 proto 147
ip rule add iif pamir0 not fwmark MARK/MASK unreachable  priority 1002 proto 147
ip route add default via 192.168.1.1 dev eth0 onlink table 147 proto 147
```

- **The first rule** sends what arrives by `pamir0` to Pamir's table,
  ahead of what a tailnet adds (Tailscale's rules begin at 5,210), so
  their rules never see a pod's packet.
- **The second rule** makes the table fail closed. Where a table has no
  route for a packet, Linux goes on to the next rule. Without this one,
  an empty or flushed table 147 would hand pods back to the host's
  routing. With it they are answered with ICMP unreachable.
- **The table** holds copies of default routes ("What goes in the
  table"). Each copy is `onlink`, since table 147 has no connected route
  to find the gateway by.
- **The mark** exempts openings and pamird's own probe from both rules
  ("Openings").

What stays as it is:

- **Replies** come in by an uplink, not `pamir0`, so neither rule
  matches them. The masquerade is undone and the return rule at 1,000
  sends them to `pamir0`.
- **What is addressed to the host** is found in the `local` table, which
  is consulted at priority 0, before both rules. It reaches the host's
  `input` chain and is dropped or opened there.
- **Both nftables tables and their sets** stay, a second layer behind
  the routing. A rule another program deletes leaves pods as they are
  today, behind the sets, until pamird puts it back.

## What goes in the table

The table holds the routes the host would give a pod's packet to the
internet, found by asking the kernel rather than working through the
rules by hand. Copying every default route of every table into one would
be wrong: the kernel picks among them by metric and knows nothing of the
rule order. It would take `eth0`'s default in `main` over Tailscale's
`default dev tailscale0` in table 52, which the host's rules prefer.

So each reading of the host gains a probe: an `RTM_GETROUTE` with the
`fibmatch` flag, as from `pamir0` (`RTA_IIF`), from a pod's address, to
a public address, carrying the mark so Pamir's own two rules pass it by.
The kernel answers with the whole route the host's rules reach, from its
own table, many paths and all. That is the route a pod's packet would
take today.

- **The probe's address** is one that only a default route covers in
  any table, chosen from the reading. Where both halves of the internet
  are routed (`0.0.0.0/1` and `128.0.0.0/1`, as OpenVPN takes the
  default), there is one probe for each half.
- **What is copied:** each route the probes matched, and every other
  default route of the table they matched, with its metric. The kernel
  then fails over inside table 147 when the first copy's device goes, as
  it does in the original table, with no reload.
- **`uplinks = default`:** every route so found is copied.
- **`uplinks = <names>`:** a route is copied only where all its devices
  are named. Where the host's default leaves by a tunnel, table 147 is
  empty and pods have no internet, as docs/plans/pamir.md has it today:
  "Pamir drops what would go by it and sends nothing round it". Sending
  pods round the tunnel instead, by the named device's own default, is
  a question below.
- **The reconciler stays a function.** The probes' answers are part of
  the reading, like the four dumps. `HostReconciler::read` works out the
  wanted contents of table 147, compares them with the table 147 that
  the reading shows, and answers with the routes to add and to delete,
  and with the rules to restore where either is missing.
- **Table 147 is left out of everything read from the host.** `uplinks`,
  `routed` and `nodeaddrs` read routes from every table. A stale copy
  would otherwise keep an old device counted as an uplink.

## Openings

An opening may name a destination that only a route other than the
default reaches: an operator pod opened to a tailnet's address, say.
And a destination the host rewrites, a port Docker publishes on the
host's address, is rewritten before routing, so the routing sees the
container's address and not the one the opening names. A route copied
for each opening covers neither well.

So the host's table marks an opened packet before anything rewrites it,
and the two rules pass a marked packet by. It then takes the host's
routing as it does today:

```text
chain mark {
  type filter hook prerouting priority mangle;
  iifname "pamir0" ip saddr . ip daddr . tcp dport @opened meta mark set meta mark | MARK
}
```

- The netwall's table still decides what an opening lets through. The
  mark only chooses a packet's routing.
- A pod cannot set the mark. A packet's mark is the host's own, and is
  cleared as the packet crosses a veth into the host's namespace.
- A flush of the host's table takes the marks with it. Openings then
  fail, sent to the default gateway, until the table is loaded again;
  nothing more is let through.
- **The mark's bits** must be none that other software uses. Tailscale
  takes `0xff0000` and wg-quick takes 51820, `0xca6c`. Calico and Cilium
  take their own. Install reports a rule that tests the bits Pamir
  takes.

## Before pamird reacts

| A change on the host | Today | With the table |
|---|---|---|
| An uplink deleted or set down | The host's table drops what would leave by another device | The kernel removes its copies too: pods fail over to another copy, or get unreachable |
| DHCP gives a new gateway | Pods follow the new route | Pods send to the old gateway, and are cut off until the reload |
| A new route, on any device | `routed` or the uplinks drop it, or let it through where it leaves by an uplink | Nothing: pods never use it |
| A new public subnet on an uplink | Its neighbours are reachable until `nodeaddrs` is loaded | They are reached only by the gateway |
| Table 147 flushed by another program | — | Unreachable: cut off until pamird restores it |
| Both rules deleted | — | As today, behind the sets |
| A VPN adds a default route | The host's table drops what would leave by the tunnel until the uplinks are loaded: cut off | **Pods keep leaving by the old uplink until the reload** |
| pamird down while any of the above happens | The sets stay as they were | The copies stay as they were, less what the kernel removed with a device |

The last row but one is the cost. Where someone turns a VPN on for
privacy, pods use the old uplink for the length of pamird's reaction,
tens of milliseconds, where today they are cut off. While pamird is
down, until it is back.

## What it costs

- A third thing pamird reconciles: two rules and a table, beside the
  return rule and route it keeps already.
- One or two `RTM_GETROUTE` asks at each reading, on top of the four
  dumps.
- A mark taken from a space that other software shares.
- A stricter policy. A host that sends some public prefixes by a
  second router or a second link, where the default would carry them
  elsewhere, now sends its pods' packets for them by the default. That
  is the change wanted, but it is a change.
- The VPN window above.

## What it changes in Pamir's code

- **pamir-netlink-messages:** rules gain the attributes these two need:
  the input device, the mark and its mask, the inverting flag, and the
  `unreachable` action. Routes gain the `onlink` flag, and
  `RTM_GETROUTE` with `fibmatch`, an input device and a mark.
- **pamir-netwall:** the reading gains the probes' answers.
  `HostReconciler::read` answers with the routes of table 147 to add and
  delete and with each rule to restore. `uplinks`, `routed` and
  `nodeaddrs` skip table 147. The host's table gains the `mark` chain.
- **pamird's start:** the two rules and table 147 are added in step 6,
  before IPv4 forwarding is turned on, so a pod's first forwarded packet
  meets them.
- **install:** the checks report a table 147 or a rule of Pamir's
  priorities that Pamir did not add, and a rule that tests the mark's
  bits. Removing Pamir removes the rules and the table.

## What it changes in docs/plans/pamir.md

- "The way back to a pod is in the host's main routing table": the
  bullet "What a pod sends out is routed by where it is going, so it
  still follows the host's rules" becomes the table here.
- "`routed`" and "`nodeaddrs`": each becomes the second layer behind the
  table, and "It is as old as pamird's last look" gains the table's
  rows above.
- "Which devices are uplinks is a node's own setting": named uplinks
  copy only a default that leaves by a named device.
- "Testing" gains the cases the spikes below become.

## Questions to settle

1. **Is the stricter policy wanted?** Pods reaching a public-addressed
   network by a non-default route through an uplink fits "pods go where
   the host's uplinks go", and does not fit "not the host's neighbours".
   This plan takes the second.
2. **Named uplinks and a VPN.** Keep today's rule, no internet while a
   tunnel holds the default, or copy the named device's own default from
   `main` and send pods round the tunnel? The second is what naming
   devices seems to ask for on a server. It also means pods leave by a
   path the host's own traffic does not take.
3. **The VPN window.** Is a reaction's length of pods leaving by the old
   uplink acceptable where today they are cut off? If not, the copies
   can be checked against the probes at each reading, before anything
   else, but the window does not close.
4. **The table's number and the mark's bits.** 147 matches the protocol
   number. The bits want a survey of what Tailscale, wg-quick, Docker,
   Calico, Cilium and NetworkManager take.

## Not in this plan

- **IPv6.** The netwall carries IPv4 alone.
- **Rules ahead of Pamir's.** Another program's rule below priority 1,001
  that matches a pod's packet takes it past table 147, to the host's
  routing behind the sets, as today. Install may report such a rule; it
  is not refused.
- **A periodic reading.** A full reading on a timer, as Calico's Felix
  does, is a separate backstop to netlink's events and fits either
  design.

## Spikes

1. **The probe.** Against Linux 7.0 in the netwall test rig: a plain
   default; Tailscale's exit node, its table 52 and rules from 5,210;
   wg-quick's full tunnel, its `suppress_prefixlength 0`; OpenVPN's two
   halves; a default of many paths; two defaults by metric. Each
   probe's answer is the route a pod's packet takes with no table 147,
   shown by sending one.
2. **Fail closed.** Table 147 flushed, its device deleted, its device set
   down, the gateway changed under it, both rules deleted: pods cut off,
   failed over, or back behind the sets, as the table above has it, and
   no packet leaving by a device the copies do not name.
3. **The policy.** A static route to a public prefix through a second
   router on the uplink's subnet, and a public subnet on the uplink:
   neither reached directly, both reached only by the gateway, and the
   internet still reached.
4. **Openings.** An operator pod opened to a tailnet's address, to a
   service of the host's, and to a port Docker publishes on the host's
   address: each reached, and with the host's table flushed, none.
   Nothing else reached because of the mark.
5. **The VPN window.** A tunnel brought up while pods send at a steady
   rate: how many packets leave by the old uplink before the reload, on
   a quiet host and with 100,000 routes in its tables.
