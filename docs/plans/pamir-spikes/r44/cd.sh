#!/bin/bash
# Spike 44: restart the spike node's containerd with a config of ours:
#   cd.sh <max_concurrent_unpacks> [erofs]
# The debug socket is for pprof. With "erofs" the transfer service unpacks
# for the erofs snapshotter (with its differ) instead of overlayfs.
N=${1:-1}; E=${2:-}
{
echo 'version = 3'
echo '[debug]'
echo '  address = "/run/containerd/debug.sock"'
echo '[plugins."io.containerd.transfer.v1.local"]'
echo "  max_concurrent_unpacks = $N"
if [ "$E" = erofs ]; then
  echo '  [[plugins."io.containerd.transfer.v1.local".unpack_config]]'
  echo '    platform = "linux/amd64"'
  echo '    snapshotter = "erofs"'
  echo '    differ = "erofs"'
  echo '[plugins."io.containerd.service.v1.diff-service"]'
  echo '  default = ["erofs", "walking"]'
  [ -n "${EROFS_SIZE:-}" ] && { echo '[plugins."io.containerd.snapshotter.v1.erofs"]'; echo "  default_size = \"$EROFS_SIZE\""; }
fi
} > /etc/containerd/config44.toml
for P in $(for p in $(pgrep -x containerd); do readlink /proc/$p/exe >/dev/null 2>&1 && echo $p; done); do
  kill $P; for i in $(seq 100); do [ -e /proc/$P ] && [ "$(awk '{print $3}' /proc/$P/stat 2>/dev/null)" != Z ] || break; sleep 0.1; done
done
rm -f /run/containerd/containerd.sock /run/containerd/debug.sock; sleep 0.3
(setsid bash -c "echo \$\$ > /sys/fs/cgroup/containerd/cgroup.procs; exec containerd -c /etc/containerd/config44.toml" >> /var/log/containerd.log 2>&1 &)
for i in $(seq 100); do ctr version >/dev/null 2>&1 && break; sleep 0.1; done
echo "containerd up: max_concurrent_unpacks=$N ${E:+(unpack to erofs)}; overlayfs capabilities: $(ctr plugins ls -d id==overlayfs 2>/dev/null | grep -i -A3 capabil | tr -s ' \n' ' ')"
