#!/bin/bash
# Spike 44 (1): where Pamir's own unpack of yaac's server image spends its
# time (the node spike's per-layer Prepare, Diff.Apply, Commit, as spike 30).
# Each trial removes the image's snapshots first. A CPU profile of containerd
# over one unpack (pprof from its debug socket), a count of its system calls
# over another, then the times for the gzip and the zstd image.
set -u
REG=${REG:-10.88.13.92:5000}; NS=ns44
SNAP=/var/lib/containerd/io.containerd.snapshotter.v1.overlayfs/snapshots
CD() { for p in $(pgrep -x containerd); do readlink /proc/$p/exe >/dev/null 2>&1 && echo $p; done | head -1; }
top() { pamir-node image-check $NS $1 | grep -oE 'snapshot sha256:[0-9a-f]{12}' | cut -d' ' -f2; }
full() { ctr -n $NS snapshots ls | awk 'NR>1 {print $1}' | grep -E "^$1" | head -1; }
parent() { ctr -n $NS snapshots info $1 2>/dev/null | python3 -c 'import json,sys; print(json.load(sys.stdin).get("Parent",""))' 2>/dev/null; }
unsnap() { for x in $(ctr -n $NS snapshots ls | awk '/pamir-extract/ {print $1}'); do ctr -n $NS snapshots rm $x 2>/dev/null; done; local k=$(full $1); while [ -n "$k" ]; do p=$(parent $k); ctr -n $NS snapshots rm $k 2>/dev/null || break; k=$p; done; sync; echo 3 > /proc/sys/vm/drop_caches 2>/dev/null; }
for t in gz zst; do ctr -n $NS images ls -q | grep -qx $REG/yaacsrv:$t || ctr -n $NS images pull --plain-http $REG/yaacsrv:$t >/dev/null; done
TG=$(top $REG/yaacsrv:gz); TZ=$(top $REG/yaacsrv:zst)
echo "images: gz top snapshot $TG, zst top $TZ (the same chain ids: the uncompressed layers are the same)"
TCK=$(getconf CLK_TCK)
once() { # image -> wall ms, containerd CPU ms, written MiB
  local c=$(CD) c0 c1 w0 w1 t0 t1
  c0=$(awk '{print $14 + $15}' /proc/$c/stat); w0=$(awk '/^write_bytes/ {print $2}' /proc/$c/io); t0=$(date +%s%N)
  UNPACK_KEY=unique TIMING=1 pamir-node unpack $NS $1 > /tmp/u44.txt 2>&1 || echo "UNPACK FAILED: $(tail -2 /tmp/u44.txt)" >&2
  t1=$(date +%s%N); c1=$(awk '{print $14 + $15}' /proc/$c/stat); w1=$(awk '/^write_bytes/ {print $2}' /proc/$c/io)
  echo "$(( (t1 - t0) / 1000000 )) ms wall, containerd CPU $(( (c1 - c0) * 1000 / TCK )) ms, wrote $(( (w1 - w0) / 1048576 )) MiB"
}
echo "== times, 3 trials each, gzip then zstd"
for i in 1 2 3; do
  for t in gz zst; do
    unsnap $TG
    echo "  trial $i, $t: $(once $REG/yaacsrv:$t)"
  done
done
grep -E 'layer|apply|commit' /tmp/u44.txt | head -14 | sed 's/^/  zstd per layer: /'
echo "== the CPU profile (zstd image)"
unsnap $TG
( ctr pprof --debug-socket /run/containerd/debug.sock profile --seconds 10s > /spikes/r44/cpu-zst.pprof 2>/dev/null & ) ; sleep 0.5
echo "  unpack: $(once $REG/yaacsrv:zst)"; sleep 10
