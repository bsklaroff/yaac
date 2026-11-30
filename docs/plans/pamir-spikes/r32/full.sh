#!/bin/bash
# Spike 32 follow-up: the shim's append failing for lack of space or a quota.
# The pod's log directory is FS: ext4 (a 16 MiB loop image; ENOSPC), tmpfs
# (size=4m; ENOSPC), or xfsq (a 64 MiB xfs loop image with a 4 MiB project
# quota on the log directory; xfs holds root to it, so EDQUOT). A pod (RT)
# prints numbered lines nonstop. Once the log stops growing: the container's
# state; then the cap frees space (collapse on ext4/xfs, punch on tmpfs);
# then the space freed by deleting a filler file. usage: RT=runsc|runc FS=... full.sh
set -u
RT=${RT:-runsc}; FS=${FS:-ext4}; id=f32-$RT-$FS; D=/var/log/pamir/ns1/$id; f=$D/main.log
pamir-node rm ns1 $id >/dev/null 2>&1; mountpoint -q $D && umount $D; mkdir -p $D /var/lib/r32
case $FS in
  ext4) img=/var/lib/r32/full.img; rm -f $img; truncate -s 16M $img; L=$(losetup -f --show $img); mkfs.ext4 -q $L; mount $L $D;;
  tmpfs) mount -t tmpfs -o size=4m tmpfs $D;;
  ext4q) img=/var/lib/r32/full.img; rm -f $img; truncate -s 300M $img; L=$(losetup -f --show $img); mkfs.ext4 -q -O quota,project -E quotatype=prjquota $L; mount -o prjquota $L $D
        /spikes/r29/pquota set $D --id 3232 --limit 4194304 --mnt $D >/dev/null;;
  xfsq) img=/var/lib/r32/full.img; rm -f $img; truncate -s 300M $img; L=$(losetup -f --show $img); mkfs.xfs -q $L; mount -o pquota $L $D
        /spikes/r29/pquota set $D --id 3232 --limit 4194304 --mnt $D >/dev/null;;
esac
# a filler file to delete later (not on xfsq, whose bound is the quota)
[ $FS != xfsq ] && [ $FS != ext4q ] && { head -c $(( $(df -B1 --output=avail $D | tail -1) / 2 )) /dev/zero > $D/filler 2>/dev/null; sync; }
if [ -n "${FIFO:-}" ]; then
  mkfifo $f   # the path the shim opens; the reader writes main.out, which the probes read
  python3 - $f $D/main.out > /tmp/fifo-reader.log 2>&1 <<'PY' &
import os, sys, errno
src, dst = sys.argv[1], sys.argv[2]
# read-write: the FIFO never reaches end of file while the shim (re)opens it
r = os.open(src, os.O_RDWR); w = os.open(dst, os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o644)
dropped = 0
while True:
    b = os.read(r, 65536)
    if not b: break
    try: os.write(w, b)
    except OSError as e:
        if e.errno in (errno.ENOSPC, errno.EDQUOT, errno.EFBIG):
            dropped += len(b)
            if dropped < 70000 or dropped % (1 << 24) < 65536: print(f"dropped {dropped} bytes so far ({e.strerror})", flush=True)
        else: raise
PY
  READER=$!; f=$D/main.out; sleep 0.3
fi
echo "== RT=$RT FS=$FS${FIFO:+, the log a FIFO read by a stand-in for Pamir} ($(df -h --output=size,avail $D | tail -1 | tr -s ' '))"
cat > /tmp/$id.json <<JSON
{"namespace": "ns1", "id": "$id", "image": "docker.io/library/busybox:1.36", "runtime": "$RT",
 "containers": [{"name": "main", "args": ["sh", "-c", "i=0; while :; do echo \"line \$i abcdefghijklmnopqrstuvwxyz0123456789\"; i=\$((i+1)); done"]}]}
JSON
since=$(date -u +%Y-%m-%dT%H:%M:%S)
pamir-node run /tmp/$id.json | tail -1
C=$(printf '%s' "ns1/$id/main" | sha256sum | cut -c1-24)
probe() { # the writer: state and CPU time (inside), the log's length and the fs's free space
  local st=$(timeout 5 ctr -n ns1 t exec --exec-id p$RANDOM $C sh -c 'awk "{print \$3, \$14+\$15}" /proc/1/stat' 2>&1)
  echo "length $(stat -c %s $f), blocks $(( $(stat -c %b $f) * 512 )), free $(df -B1 --output=avail $D | tail -1 | tr -d ' '); container $(ctr -n ns1 t ls | awk -v c=$C '$1==c {print $3}'); writer state/cpu: $st"; }
prev=0; for t in $(seq 60); do sleep 0.5; s=$(stat -c %s $f); [ $s = $prev ] && break; prev=$s; done
echo "  log stopped growing: $(probe)"; sleep 3; echo "  3 s later:          $(probe)"
echo "  containerd: $(awk -v s="$since" 'substr($0, 7, 19) >= s' /var/log/containerd.log | grep -iE 'error copying|level=error' | cut -c1-140 | sort -u | tr '\n' ' ')"
echo "  an append by hand: $(python3 -c "
import os
try:
    fd = os.open('$f', os.O_WRONLY | os.O_APPEND); os.write(fd, b'x' * 65536); print('ok')
except OSError as e: print(e.errno, e.strerror)")"
sz=$(stat -c %s $f); len=$(( (sz - 262144) / 4096 * 4096 ))
cap=""
if [ $FS != tmpfs ]; then fallocate --collapse-range -o 0 -l $len $f 2>/tmp/cr.err && cap="collapsed $len bytes" || cap="collapse refused ($(cat /tmp/cr.err | sed 's/.*failed: //')), "; fi
case "$cap" in collapsed*) ;; *) fallocate --punch-hole --keep-size -o 0 -l $len $f && cap="${cap}punched $len bytes";; esac
sleep 3; echo "  the cap ($cap): $(probe)"
if [ $FS = xfsq ] || [ $FS = ext4q ]; then /spikes/r29/pquota set $D --id 3232 --limit 67108864 --mnt $D >/dev/null; what="the quota raised to 64 MiB"; else rm -f $D/filler; what="the filler deleted"; fi
sleep 3; echo "  $what: $(probe)"
[ -n "${FIFO:-}" ] && echo "  the reader: $(tail -2 /tmp/fifo-reader.log | tr '\n' ' ')"
pamir-node rm ns1 $id >/dev/null; sleep 0.5; umount $D; [ -n "${L:-}" ] && losetup -d $L; rm -f /var/lib/r32/full.img
