#!/bin/bash
# Spike 44 (2): the transfer service's parallel unpack (max_concurrent_unpacks)
# against its sequential one and Pamir's own, on yaac's server image. Each
# trial runs in a namespace of its own: the content is fetched into it first
# (the blobs are already in the store, so that is quick), then the pull is the
# unpack alone; the image is removed afterwards so the collector frees it.
# Then the checks: the chain-id keys, the collector's label on the config, the
# tree the same as a sequential one (whiteouts included), user-mapped pods
# under gVisor and runc, a second caller joining, a killed unpack.
set -u
REG=${REG:-10.88.13.92:5000}; I=$REG/yaacsrv:gz; T=sha256:588eaafd6384
CD() { for p in $(pgrep -x containerd); do readlink /proc/$p/exe >/dev/null 2>&1 && echo $p; done | head -1; }
TCK=$(getconf CLK_TCK)
timed() { local c=$(CD) c0 c1 w0 w1 t0 t1
  c0=$(awk '{print $14 + $15}' /proc/$c/stat); w0=$(awk '/^write_bytes/ {print $2}' /proc/$c/io); t0=$(date +%s%N)
  "$@" > /tmp/p2.out 2>&1 || echo "FAILED: $(tail -2 /tmp/p2.out | tr '\n' ' ')" >&2
  t1=$(date +%s%N); c1=$(awk '{print $14 + $15}' /proc/$c/stat); w1=$(awk '/^write_bytes/ {print $2}' /proc/$c/io)
  echo "$(( (t1 - t0) / 1000000 )) ms, containerd CPU $(( (c1 - c0) * 1000 / TCK )) ms, wrote $(( (w1 - w0) / 1048576 )) MiB"; }
fresh() { NS=u44-$1; ctr -n $NS content fetch --plain-http $I >/dev/null 2>&1; sync; echo 3 > /proc/sys/vm/drop_caches; }
done_ns() { ctr -n $NS images rm --sync $I >/dev/null 2>&1; for s in $(ctr -n $NS snapshots ls 2>/dev/null | awk 'NR>1 {print $1}'); do :; done; ctr -n $NS leases ls -q 2>/dev/null | xargs -r -n1 ctr -n $NS leases delete --sync >/dev/null 2>&1; }
pull() { ctr -n $NS images pull --plain-http $I; }
top() { ctr -n $NS snapshots ls | awk 'NR>1 {print $1}' | grep "^$T" | head -1; }
tree() { ctr -n $NS snapshots view v44 $(top) >/dev/null; mkdir -p /mnt/v44; $(ctr -n $NS snapshots mounts /mnt/v44 v44)
  local n=$(find /mnt/v44 | wc -l) d=$(cd /mnt/v44 && find . -printf '%p %y %m %U %G %s %l\n' | sort | sha256sum | cut -c1-16)
  local w=$(cd /mnt/v44 && find . \( -name '.wh.*' -o -type c \) | wc -l); umount /mnt/v44; ctr -n $NS snapshots rm v44 >/dev/null
  echo "$n entries, digest $d, whiteout-looking entries $w"; }
k=0; next() { k=$((k + 1)); }
/spikes/r44/cd.sh 1 >/dev/null
echo "== sequential: Pamir's own unpack, and the transfer service with max_concurrent_unpacks = 1"
for i in 1 2; do next; fresh $k; echo "  Pamir's own, trial $i: $(UNPACK_KEY=unique timed pamir-node unpack $NS $I)"; [ $i = 1 ] && echo "    tree: $(tree)"; done_ns; done
for i in 1 2; do next; fresh $k; echo "  transfer, trial $i: $(timed pull)"; [ $i = 1 ] && echo "    tree: $(tree)"; done_ns; done
for n in 4 11; do
  /spikes/r44/cd.sh $n >/dev/null
  echo "== parallel: max_concurrent_unpacks = $n"
  for i in 1 2 3; do next; fresh $k; echo "  trial $i: $(timed pull)"; [ $i = 1 ] && echo "    tree: $(tree)"; done_ns; done
done
echo "== the checks, after a parallel unpack (max_concurrent_unpacks = 11)"
next; fresh $k; pull >/dev/null 2>&1
echo "  Pamir's image check: $(pamir-node image-check $NS $I 2>&1 | grep -i unpacked | head -1)"
CFG=$(ctr -n $NS images ls | awk -v i=$I '$1==i {print $3}' | xargs -I{} ctr -n $NS content get {} | python3 -c 'import json,sys; print(json.load(sys.stdin)["config"]["digest"])')
echo "  the config's labels: $(ctr -n $NS content ls | grep ${CFG#sha256:} | grep -o 'containerd.io/gc.ref.snapshot[^ ,]*' | tr '\n' ' ')"
echo "  snapshots: $(ctr -n $NS snapshots ls | awk 'NR>1 {print $3}' | sort | uniq -c | tr '\n' ' ')"
for rt in runsc runc; do
  id=p44-$rt
  echo "{\"namespace\": \"$NS\", \"id\": \"$id\", \"image\": \"$I\", \"runtime\": \"$rt\", \"idmapImage\": true, \"userns\": [{\"containerID\": 0, \"hostID\": 200000, \"size\": 65536}], \"containers\": [{\"name\": \"app\", \"args\": [\"sleep\", \"100000\"]}]}" > /tmp/$id.json
  r=$(NO_UNPACK=1 pamir-node run /tmp/$id.json 2>&1 | grep -E 'up in|message' | cut -c1-160)
  C=$(printf '%s' "$NS/$id/app" | sha256sum | cut -c1-24)
  echo "  user-mapped pod, $rt: $r; inside: $(timeout 10 ctr -n $NS t exec --exec-id e$RANDOM $C sh -c 'id -u; stat -c "%u:%g %n" /etc/passwd /usr 2>&1 | tr "\n" " "; touch /root/w && echo writable' 2>&1 | tr '\n' ' ')"
  pamir-node rm $NS $id >/dev/null 2>&1
done
done_ns
echo "  a second caller at once: two pulls together"
next; fresh $k; c=$(CD); w0=$(awk '/^write_bytes/ {print $2}' /proc/$c/io); t0=$(date +%s%N)
pull > /tmp/j1 2>&1 & A=$!; sleep 0.3; pull > /tmp/j2 2>&1 & B=$!
wait $A; ta=$(date +%s%N); wait $B; tb=$(date +%s%N); w1=$(awk '/^write_bytes/ {print $2}' /proc/$c/io)
echo "    first done at $(( (ta - t0) / 1000000 )) ms, second at $(( (tb - t0) / 1000000 )) ms; containerd wrote $(( (w1 - w0) / 1048576 )) MiB in all; snapshots $(ctr -n $NS snapshots ls | awk 'NR>1 {print $3}' | sort | uniq -c | tr '\n' ' ')"
done_ns
echo "  an unpack killed part way"
next; fresh $k
pull > /tmp/k1 2>&1 & K=$!; sleep 3; kill -9 $K; sleep 1
echo "    the client killed 3 s in: snapshots now $(ctr -n $NS snapshots ls | awk 'NR>1 {print $3}' | sort | uniq -c | tr '\n' ' '); leases $(ctr -n $NS leases ls | awk 'NR>1' | wc -l)"
sleep 12; echo "    12 s later: snapshots $(ctr -n $NS snapshots ls | awk 'NR>1 {print $3}' | sort | uniq -c | tr '\n' ' ')"
echo "    a fresh pull: $(timed pull); top snapshot: $(top | cut -c1-19)"
done_ns
next; fresh $k; pull > /tmp/k2 2>&1 & K=$!; sleep 3
P=$(CD); kill -9 $P; for i in $(seq 50); do [ "$(awk '{print $3}' /proc/$P/stat 2>/dev/null)" = Z ] || [ ! -e /proc/$P ] && break; sleep 0.1; done
rm -f /run/containerd/containerd.sock /run/containerd/debug.sock
(setsid bash -c "echo \$\$ > /sys/fs/cgroup/containerd/cgroup.procs; exec containerd -c /etc/containerd/config44.toml" >> /var/log/containerd.log 2>&1 &)
for i in $(seq 100); do ctr version >/dev/null 2>&1 && break; sleep 0.1; done; wait $K 2>/dev/null
echo "    containerd killed 3 s in and started again: snapshots $(ctr -n $NS snapshots ls | awk 'NR>1 {print $3}' | sort | uniq -c | tr '\n' ' '); leases $(ctr -n $NS leases ls | awk 'NR>1' | wc -l)"
echo "    a fresh pull: $(timed pull); top snapshot: $(top | cut -c1-19)"
done_ns
/spikes/r44/cd.sh 1 >/dev/null
echo "disk after: $(df -h /var/lib | tail -1 | awk '{print $3 " used"}')"
