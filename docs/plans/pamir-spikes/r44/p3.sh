#!/bin/bash
# Spike 44 (3): the EROFS snapshotter and differ on containerd 2.4.1.
#  - the server image unpacked to erofs: the transfer service (sequential and
#    parallel) and Pamir's own unpack (the diff service with erofs first); the
#    time and the disk it takes
#  - pods on it: user-mapped under gVisor and runc; a root size by gVisor's
#    flag and by the snapshotter's default_size
#  - BuildKit building straight into the store with unpack=true
#  - collection when the record goes
#  - reading every file of the image's tree, cold and warm, against overlayfs
set -u
REG=${REG:-10.88.13.92:5000}; I=$REG/yaacsrv:gz; T=sha256:588eaafd6384
ER=/var/lib/containerd/io.containerd.snapshotter.v1.erofs; OV=/var/lib/containerd/io.containerd.snapshotter.v1.overlayfs
CD() { for p in $(pgrep -x containerd); do readlink /proc/$p/exe >/dev/null 2>&1 && echo $p; done | head -1; }
TCK=$(getconf CLK_TCK)
timed() { local c=$(CD) c0 c1 w0 w1 t0 t1
  c0=$(awk '{print $14 + $15}' /proc/$c/stat); w0=$(awk '/^write_bytes/ {print $2}' /proc/$c/io); t0=$(date +%s%N)
  "$@" > /tmp/p3.out 2>&1 || echo "FAILED: $(tail -3 /tmp/p3.out | tr '\n' ' ' | cut -c1-300)" >&2
  t1=$(date +%s%N); c1=$(awk '{print $14 + $15}' /proc/$c/stat); w1=$(awk '/^write_bytes/ {print $2}' /proc/$c/io)
  echo "$(( (t1 - t0) / 1000000 )) ms, containerd CPU $(( (c1 - c0) * 1000 / TCK )) ms, wrote $(( (w1 - w0) / 1048576 )) MiB"; }
k=100; fresh() { k=$((k + 1)); NS=e44-$k; ctr -n $NS content fetch --plain-http $I >/dev/null 2>&1; sync; echo 3 > /proc/sys/vm/drop_caches; }
done_ns() { ctr -n $NS images rm --sync $I >/dev/null 2>&1; ctr -n $NS leases ls -q 2>/dev/null | xargs -r -n1 ctr -n $NS leases delete --sync >/dev/null 2>&1; sleep 1; }
pull() { ctr -n $NS images pull --plain-http --snapshotter ${SN:-erofs} $I; }
dus() { du -sb $1 2>/dev/null | awk '{printf "%.0f MiB", $1/1048576}'; }
top() { ctr -n $NS snapshots --snapshotter ${SN:-erofs} ls | awk 'NR>1 {print $1}' | grep "^$T" | head -1; }
echo "== unpacked to erofs (the erofs differ)"
/spikes/r44/cd.sh 1 erofs >/dev/null
for i in 1 2; do fresh; d0=$(du -sb $ER | cut -f1); echo "  transfer, sequential, trial $i: $(timed pull); the snapshotter's directory +$(( ($(du -sb $ER | cut -f1) - d0) / 1048576 )) MiB"; [ $i = 2 ] || done_ns; done
echo "    the image's erofs layers: $(find $ER -name '*.erofs' -o -name 'layer.erofs' 2>/dev/null | head -50 | xargs -r du -cb 2>/dev/null | tail -1 | awk '{printf "%.0f MiB", $1/1048576}') in $(find $ER -name '*.erofs' 2>/dev/null | wc -l) files; compressed layers 412 MB"
echo "    the snapshots: $(ctr -n $NS snapshots --snapshotter erofs ls | awk 'NR>1 {print $3}' | sort | uniq -c | tr '\n' ' '); a layer's mounts: $(ctr -n $NS snapshots --snapshotter erofs mounts /mnt/x $(top) 2>&1 | head -1 | cut -c1-200)"
EROFS_NS=$NS
/spikes/r44/cd.sh 11 erofs >/dev/null
for i in 1 2; do fresh; echo "  transfer, parallel (11), trial $i: $(timed pull)"; done_ns; done
for i in 1 2; do fresh; echo "  Pamir's own unpack (diff service, erofs first), trial $i: $(SNAPSHOTTER=erofs UNPACK_KEY=unique timed pamir-node unpack $NS $I)"; done_ns; done
NS=$EROFS_NS
echo "== pods on it (namespace $NS)"
echo "  Pamir's image check: $(SNAPSHOTTER=erofs pamir-node image-check $NS $I 2>&1 | grep -i unpacked | head -1)"
CFG=$(ctr -n $NS images ls | awk -v i=$I '$1==i {print $3}' | xargs -I{} ctr -n $NS content get {} | python3 -c 'import json,sys; print(json.load(sys.stdin)["config"]["digest"])')
echo "  the config's labels: $(ctr -n $NS content ls | grep ${CFG#sha256:} | grep -o 'containerd.io/gc.ref.snapshot[^ ,]*' | tr '\n' ' ')"
for rt in runsc runc; do
  for sz in none flag; do
    [ $rt = runc ] && [ $sz = flag ] && continue
    id=q44-$rt-$sz; ann=""; [ $sz = flag ] && ann="\"annotations\": {\"dev.gvisor.flag.overlay2\": \"root:self,size=64m\"},"
    echo "{\"namespace\": \"$NS\", \"id\": \"$id\", \"image\": \"$I\", \"runtime\": \"$rt\", \"idmapImage\": true, $ann \"userns\": [{\"containerID\": 0, \"hostID\": 200000, \"size\": 65536}], \"containers\": [{\"name\": \"app\", \"args\": [\"sleep\", \"100000\"]}]}" > /tmp/$id.json
    r=$(SNAPSHOTTER=erofs NO_UNPACK=1 pamir-node run /tmp/$id.json 2>&1 | grep -E 'up in|message|rror' | head -2 | cut -c1-260)
    C=$(printf '%s' "$NS/$id/app" | sha256sum | cut -c1-24)
    echo "  user-mapped pod, $rt, root size $sz: $r"
    echo "    inside: $(timeout 10 ctr -n $NS t exec --exec-id e$RANDOM $C sh -c 'id -u; stat -c "%u:%g %n" /etc/passwd 2>&1; touch /root/w && echo writable; df -k / | tail -1 | tr -s " "; dd if=/dev/zero of=/fill bs=1M count=100 2>&1 | tail -1' 2>&1 | tr '\n' ' ' | cut -c1-300)"
    SNAPSHOTTER=erofs pamir-node rm $NS $id >/dev/null 2>&1
  done
done
echo "== a root size from the snapshotter's default_size (64M), runc"
EROFS_SIZE=64M /spikes/r44/cd.sh 1 erofs >/dev/null
id=q44-runc-size; sed 's/q44-runc-none/q44-runc-size/' /tmp/q44-runc-none.json > /tmp/$id.json
r=$(SNAPSHOTTER=erofs NO_UNPACK=1 pamir-node run /tmp/$id.json 2>&1 | grep -E 'up in|message|rror' | head -2 | cut -c1-260)
C=$(printf '%s' "$NS/$id/app" | sha256sum | cut -c1-24)
echo "  $r; inside: $(timeout 20 ctr -n $NS t exec --exec-id e$RANDOM $C sh -c 'df -k / | tail -1 | tr -s " "; dd if=/dev/zero of=/fill bs=1M count=100 2>&1 | tail -1' 2>&1 | tr '\n' ' ' | cut -c1-300)"
SNAPSHOTTER=erofs pamir-node rm $NS $id >/dev/null 2>&1
/spikes/r44/cd.sh 1 erofs >/dev/null
echo "== reading every file of the tree, cold and warm: erofs against overlayfs"
for sn in erofs overlayfs; do
  if [ $sn = overlayfs ]; then SN=overlayfs fresh; SN=overlayfs pull >/dev/null 2>&1; fi
  ctr -n $NS snapshots --snapshotter $sn rm r44v >/dev/null 2>&1
  ctr -n $NS snapshots --snapshotter $sn view r44v $(SN=$sn top) >/dev/null
  mkdir -p /mnt/r44v; m=$(ctr -n $NS snapshots --snapshotter $sn mounts /mnt/r44v r44v); eval "$m" 2>&1 | head -2
  n=$(find /mnt/r44v -type f | wc -l)
  sync; echo 3 > /proc/sys/vm/drop_caches; t0=$(date +%s%N); find /mnt/r44v -type f -print0 | xargs -0 -P1 cat > /dev/null 2>&1; t1=$(date +%s%N)
  find /mnt/r44v -type f -print0 | xargs -0 -P1 cat > /dev/null 2>&1; t2=$(date +%s%N)
  sync; echo 3 > /proc/sys/vm/drop_caches; t3=$(date +%s%N); find /mnt/r44v -type f -size -16k -print0 | xargs -0 -P1 cat > /dev/null 2>&1; t4=$(date +%s%N)
  echo "  $sn: $n files; all files cold $(( (t1 - t0) / 1000000 )) ms, warm $(( (t2 - t1) / 1000000 )) ms; files under 16 KiB cold $(( (t4 - t3) / 1000000 )) ms; mount: $(echo "$m" | cut -c1-140)"
  umount /mnt/r44v 2>/dev/null; ctr -n $NS snapshots --snapshotter $sn rm r44v >/dev/null 2>&1
  [ $sn = overlayfs ] && done_ns
done
NS=$EROFS_NS
echo "== BuildKit building straight into the store, unpack=true, with the erofs snapshotter"
P=$(pgrep -f "^buildkitd --oci-worker=false"); [ -n "$P" ] && kill $P; sleep 0.5
(setsid buildkitd --oci-worker=false --containerd-worker=true --containerd-worker-addr=/run/containerd/containerd.sock \
   --containerd-worker-namespace=$NS --containerd-worker-snapshotter=erofs --root /var/lib/bk-e44 --addr unix:///run/bk-e44/buildkitd.sock > /var/log/bk-e44.log 2>&1 &)
sleep 3; B="buildctl --addr unix:///run/bk-e44/buildkitd.sock"
echo "  build: $(timed $B build --frontend dockerfile.v0 --local context=/spikes/r30/ctx --local dockerfile=/spikes/r30/ctx --opt build-arg:N=$RANDOM --output type=image,name=localhost/e44-built:1,unpack=true)"
tail -3 /tmp/p3.out | sed 's/^/    /'
echo "  Pamir's image check: $(SNAPSHOTTER=erofs pamir-node image-check $NS localhost/e44-built:1 2>&1 | grep -i unpacked | head -1)"
id=q44-built; echo "{\"namespace\": \"$NS\", \"id\": \"$id\", \"image\": \"localhost/e44-built:1\", \"runtime\": \"runc\", \"idmapImage\": true, \"userns\": [{\"containerID\": 0, \"hostID\": 200000, \"size\": 65536}], \"containers\": [{\"name\": \"app\", \"args\": [\"sh\", \"-c\", \"ls -la /blob.bin; sleep 1000\"]}]}" > /tmp/$id.json
echo "  a pod from it (runc, user-mapped): $(SNAPSHOTTER=erofs NO_UNPACK=1 pamir-node run /tmp/$id.json 2>&1 | grep -E 'up in|message' | head -1 | cut -c1-200); $(sleep 1; head -1 /var/log/pamir/$NS/$id/app.log 2>/dev/null)"
SNAPSHOTTER=erofs pamir-node rm $NS $id >/dev/null 2>&1
kill $(pgrep -f "^buildkitd --oci-worker=false") 2>/dev/null
echo "== collection when the records go"
d0=$(du -sb $ER | cut -f1); s0=$(ctr -n $NS snapshots --snapshotter erofs ls | awk 'NR>1' | wc -l)
ctr -n $NS images rm --sync $I localhost/e44-built:1 >/dev/null 2>&1; ctr -n $NS leases ls -q | xargs -r -n1 ctr -n $NS leases delete --sync >/dev/null 2>&1; sleep 2
echo "  snapshots $s0 -> $(ctr -n $NS snapshots --snapshotter erofs ls | awk 'NR>1' | wc -l); the snapshotter's directory $(( d0 / 1048576 )) -> $(( $(du -sb $ER | cut -f1) / 1048576 )) MiB"
/spikes/r44/cd.sh 1 >/dev/null
