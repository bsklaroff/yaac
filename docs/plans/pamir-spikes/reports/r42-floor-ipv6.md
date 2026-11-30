# IPv6 at the floor

**The floor's table, as spike 40 ran it, passes IPv6. What kept IPv6 in
was a new namespace's default and the floor's lack of an IPv6 route.**

The table is of the `inet` family. Its last rule,
`meta l4proto { tcp, udp, icmp } accept`, matches by transport protocol
and so takes IPv6's TCP and UDP. It replaced `meta nfproto ipv4 accept`
in spike 40, to stop tunnelled protocols. Every drop ahead of it matches
an IPv4 address, which no IPv6 packet has.

`r42/ipv6.sh` builds a pod, a floor and a host as three network
namespaces, loads `r41/floor.nft` in the floor, and gives all three IPv6
addresses, routes and static neighbours, none of which the real floor
has. The neighbours are set by hand because the floor's `input` chain
drops neighbour discovery; a pod with `CAP_NET_ADMIN` can set its own.
It then tries one IPv6 TCP connection from the pod to a closed port on
the host. "Refused" means the SYN crossed the floor and the host's
reset came back.

| In the floor | Result |
|---|---|
| IPv6 forwarding off (the default) | timed out |
| IPv6 forwarding on | refused: it crossed |
| Forwarding on, `meta nfproto ipv6 drop` first in `forward` | timed out |
| Forwarding on, the rule removed, `disable_ipv6=1` for `all` and `default` | timed out; the floor's IPv6 addresses went with the setting |

It ran in a privileged container with no network (Ubuntu 24.04's
nftables and iproute2, on Linux 7.0).

Not run: pamird's own rendering of the table, a pod sending from a
link-local address, or ICMPv6, which the accept rule does not name.
