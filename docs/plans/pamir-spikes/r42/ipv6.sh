#!/bin/bash
# Spike 42: whether the floor's table passes IPv6.
#
# Builds a pod, a floor and a host as three network namespaces joined by
# veths, gives them IPv6 addresses, routes and static neighbours (which
# the real floor has none of), loads the floor's table from the file
# named, and tries one IPv6 TCP connection from the pod to the host under
# each setting. "refused" means the SYN crossed the floor and the host
# answered it; "timed out" means it was dropped.
#
# Run it as root in a network namespace of its own, with nft, ip and bash:
#   podman run --rm --privileged --network none --entrypoint bash \
#     -v $PWD/r42/ipv6.sh:/ipv6.sh:ro -v $PWD/r41/floor.nft:/floor.nft:ro \
#     <an image with nftables and iproute2> /ipv6.sh /floor.nft
set -e
mkdir -p /run/netns
ip netns add pod; ip netns add floor; ip netns add host
ip link add name p0 netns pod type veth peer name pmr1 netns floor
ip link add name up netns floor type veth peer name pamir0 netns host
for n in pod floor host; do ip -n $n link set dev lo up; done
ip -n pod link set dev p0 up; ip -n floor link set dev pmr1 up
ip -n floor link set dev up up; ip -n host link set dev pamir0 up
mac() { ip -n $1 -o link show dev $2 | sed 's/.*link\/ether \([0-9a-f:]*\).*/\1/'; }
addrs() {
  ip -n pod addr replace fd00:1::2/64 dev p0 nodad
  ip -n floor addr replace fd00:1::1/64 dev pmr1 nodad
  ip -n floor addr replace fd00:2::1/64 dev up nodad
  ip -n host addr replace fd00:2::2/64 dev pamir0 nodad
  ip -n pod route replace default via fd00:1::1
  ip -n host route replace fd00:1::/64 via fd00:2::1
  # The floor's input chain drops neighbour discovery, so every neighbour
  # is set by hand: the pod's own a pod with CAP_NET_ADMIN could set too.
  ip -n pod neigh replace fd00:1::1 lladdr $(mac floor pmr1) dev p0
  ip -n floor neigh replace fd00:2::2 lladdr $(mac host pamir0) dev up
  ip -n floor neigh replace fd00:1::2 lladdr $(mac pod p0) dev pmr1
  ip -n host neigh replace fd00:2::1 lladdr $(mac floor up) dev pamir0
}
addrs
ip netns exec floor nft -f "$1"
try() {
  out=$(ip netns exec pod timeout 3 bash -c 'echo > /dev/tcp/fd00:2::2/9999' 2>&1) && r=connected || r=$?
  case "$r" in 124) r="timed out";; 1) r="${out##*: }";; esac
  echo "  $1: $r"
}
try "IPv6 forwarding off in the floor, a new namespace's default"
ip netns exec floor sysctl -qw net.ipv6.conf.all.forwarding=1
try "IPv6 forwarding on"
ip netns exec floor nft insert rule inet pamir forward meta nfproto ipv6 counter drop
try "forwarding on, 'meta nfproto ipv6 drop' first in the forward chain"
ip netns exec floor nft delete rule inet pamir forward handle \
  $(ip netns exec floor nft -a list chain inet pamir forward | sed -n 's/.*nfproto ipv6.*handle \([0-9]*\)$/\1/p')
ip netns exec floor sysctl -qw net.ipv6.conf.all.disable_ipv6=1 net.ipv6.conf.default.disable_ipv6=1
addrs 2>/dev/null || true
try "forwarding on, the rule removed, disable_ipv6 set in the floor"
