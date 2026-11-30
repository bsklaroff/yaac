#!/bin/bash
# Spike 43, parts 3 to 5.
set -u
RUN=/spikes/r43/run.sh
. /spikes/r43/lib43.sh
echo "################ 3a. the backstop: host pids.max 8,000 on the pod, memory 2 GiB (which allows about 12,000)"
MAXWAIT=300 $RUN s43-bs runsc 2147483648 8000 procs 100000 1 $(seq -s ' ' 1000 1000 20000) 2>&1 | grep -aE 'limits|^  at |first container|failed|exit statuses|oom_kill in|after removal|WATCHDOG'
echo "################ 3b. a pod doing ordinary heavy work: node's test runner, 64 files, 16 at once; then 16 python processes compressing"
id=s43-heavy; pamir-node rm ns1 $id >/dev/null 2>&1; rm -f /var/log/pamir/ns1/$id/*.log
mkdir -p /spikes/r43/bin/tests; for i in $(seq 64); do cat > /spikes/r43/bin/tests/t$i.test.js <<'JS'
const test = require("node:test"); const assert = require("node:assert"); const zlib = require("node:zlib"); const { execFileSync } = require("node:child_process");
test("work", async () => {
  const buf = Buffer.alloc(4 << 20, "x"); for (let i = 0; i < 4; i++) assert.ok(zlib.gzipSync(buf).length > 0);
  assert.match(execFileSync("sh", ["-c", "echo child"]).toString(), /child/);
  await Promise.all([...Array(8)].map(() => new Promise((r) => setTimeout(r, 200))));
});
JS
done
cat > /spikes/r43/bin/heavy.sh <<'SH'
cd /x/tests && node --test --test-concurrency=16 . > /tmp/t.out 2>&1; echo "node tests: $(grep -E '(pass|fail) [0-9]' /tmp/t.out | tr '\n' ' ')"
seq 16 | xargs -P 16 -I{} python3 -c "import zlib,os; d=os.urandom(1<<20)*8; [zlib.compress(d,6) for _ in range(6)]"; echo "python done"
sleep 1000000
SH
guard
echo "{\"namespace\": \"ns1\", \"id\": \"$id\", \"image\": \"localhost/pamir-spike-shim:31\", \"runtime\": \"runsc\", \"idmapImage\": true, \"memory\": 2147483648,
 \"userns\": [{\"containerID\": 0, \"hostID\": 200000, \"size\": 65536}],
 \"containers\": [{\"name\": \"net\", \"args\": [\"sleep\", \"1000000\"]},
   {\"name\": \"workspace\", \"image\": \"localhost/pamir-spike-clients:glibc\", \"args\": [\"sh\", \"/x/heavy.sh\"], \"mounts\": [{\"prefix\": \"/spikes\", \"path\": \"r43/bin\", \"destination\": \"/x\", \"readonly\": true}]}]}" > /tmp/$id.json
pamir-node run /tmp/$id.json 2>&1 | grep -E 'up in|message' | cut -c1-200
watchdog $id
max=0; for i in $(seq 1200); do c=$(cat $CG/$id/net/pids.current 2>/dev/null || echo 0); [ $c -gt $max ] && max=$c; wlog $id | grep -q "python done" && break; sleep 0.1; done
echo "  $(wlog $id | tr '\n' ' ')"
echo "  host tasks: highest sampled $max; the cgroup's pids.peak $(cat $CG/$id/net/pids.peak 2>/dev/null); memory.peak $(cat $CG/$id/net/memory.peak 2>/dev/null)"
pamir-node rm ns1 $id >/dev/null 2>&1; kill $WD 2>/dev/null
echo "################ 4a. RLIMIT_NPROC 500 from the spec's process.rlimits"
for u in 0 1000; do echo "  -- the workload as uid $u"; USER_UID=$( [ $u = 0 ] || echo $u ) RLIM=500 MAXWAIT=120 $RUN s43-rl runsc 2147483648 '' procs 1500 1 500 1000 1500 2>&1 | grep -aE '^  (at|failed|done)|last lines|exit statuses'; done
echo "################ 4b. gVisor's own cgroupfs inside the sandbox: pids.max 300 on a cgroup the workload joins"
cat > /spikes/r43/bin/cg.sh <<'SH'
echo "inside: /proc/self/cgroup: $(cat /proc/self/cgroup | tr '\n' ' ')"
echo "inside: mounts of cgroup: $(grep cgroup /proc/mounts | tr '\n' ';')"
mkdir -p /tmp/cg && mount -t cgroup -o pids none /tmp/cg && echo "mounted the pids controller: $(ls /tmp/cg | tr '\n' ' ')" || echo "mount of the pids controller failed"
mkdir -p /tmp/cg/t && echo 300 > /tmp/cg/t/pids.max && echo $$ > /tmp/cg/t/cgroup.procs && echo "joined, pids.max $(cat /tmp/cg/t/pids.max)"
/x/spawn procs 1000 1 300 600 1000 &
sleep 8; echo "after: pids.current $(cat /tmp/cg/t/pids.current 2>&1)"; sleep 1000000
SH
id=s43-cg; pamir-node rm ns1 $id >/dev/null 2>&1; rm -f /var/log/pamir/ns1/$id/*.log
podjson $id runsc 2147483648 "" '["sh", "/x/cg.sh"]' '"caps": ["CAP_SYS_ADMIN", "CAP_CHOWN", "CAP_DAC_OVERRIDE", "CAP_FOWNER", "CAP_KILL", "CAP_SETUID", "CAP_SETGID"],'
pamir-node run /tmp/$id.json 2>&1 | grep -E 'message' | cut -c1-200; watchdog $id; sleep 14
wlog $id | sed 's/^/  /'
echo "  the sandbox stayed up: net $(ctr -n ns1 t ls | awk -v k=$(cid $id/net) '$1==k {print $3}'), host tasks $(cat $CG/$id/net/pids.current)"
pamir-node rm ns1 $id >/dev/null 2>&1; kill $WD 2>/dev/null
echo "################ 4c. the spec's linux.resources.pids.limit (300): the host cgroup, and anything inside"
cat > /spikes/r43/bin/look.sh <<'SH'
echo "inside: cgroup mounts: $(grep cgroup /proc/mounts | tr '\n' ';')"
for f in /sys/fs/cgroup/pids.max /sys/fs/cgroup/pids/pids.max; do [ -e $f ] && echo "inside: $f = $(cat $f)"; done
/x/spawn procs 400 1 100 200 300 400 &
sleep 1000000
SH
id=s43-sp; pamir-node rm ns1 $id >/dev/null 2>&1; rm -f /var/log/pamir/ns1/$id/*.log
podjson $id runsc 2147483648 300 '["sh", "/x/look.sh"]'
( timeout 40 ctr -n ns1 events > /tmp/$id.events 2>&1 & )
pamir-node run /tmp/$id.json 2>&1 | grep -E 'message' | cut -c1-200; watchdog $id
echo "  host: the sandbox cgroup's pids.max $(cat $CG/$id/net/pids.max)"; sleep 12
wlog $id | sed 's/^/  /'
echo "  net $(ctr -n ns1 t ls | awk -v k=$(cid $id/net) '$1==k {print $3}'); exit statuses: $(grep -a '/tasks/exit' /tmp/$id.events | grep -o '"exit_status":[0-9]*' | sort | uniq -c | tr '\n' ' '); OOM events $(grep -ac '/tasks/oom' /tmp/$id.events); pids.events max $(awk '/max/{print $2}' $CG/$id/net/pids.events 2>/dev/null)"
pamir-node rm ns1 $id >/dev/null 2>&1; kill $WD 2>/dev/null
echo "################ 5. runc, pids.max 300"
MAXWAIT=60 $RUN s43-runc runc 2147483648 300 procs 1000 2 100 200 300 1000 2>&1 | grep -aE 'limits|^  (at|failed|done)|2 s later|tasks:|exit statuses|pids.events'
