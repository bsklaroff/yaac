# Spike 43: shared setup. The plan's pod under gVisor: user-mapped, the first
# container in netshim's place (it sleeps), the workload's container running
# the spawner, one shim (grouping = true). The sandbox's host tasks are all in
# the first container's cgroup.
. /spikes/r9/lib.sh
mkdir -p /etc/containerd/runsc; echo "grouping = true" > /etc/containerd/runsc/config.toml
CG=/sys/fs/cgroup/pamir/ns1
hostthreads() { awk '{split($4, a, "/"); print a[2]}' /proc/loadavg; }   # every thread on the host
guard() { local t=$(hostthreads); if [ $t -gt 20000 ]; then echo "host at $t threads: not starting"; exit 1; fi; echo "host threads before: $t"; }
# The watchdog: kills the pod's whole cgroup if the host passes 25,000 threads.
watchdog() { # id
  ( while :; do t=$(hostthreads); [ $t -gt ${STOPAT:-25000} ] && { echo 1 > $CG/$1/cgroup.kill; echo "$(date +%T) WATCHDOG: host at $t threads, killed $1" >> /spikes/r43/watchdog.log; }
    sleep 0.25; [ -d $CG/$1 ] || break; done ) & WD=$!; }
podjson() { # id runtime memory pids args-json [extra container fields]
  local mem=""; [ -n "$3" ] && mem="\"memory\": $3,"; local p=""; [ -n "$4" ] && p="\"pids\": $4,"
  echo "{\"namespace\": \"ns1\", \"id\": \"$1\", \"image\": \"localhost/pamir-spike-shim:31\", \"runtime\": \"$2\", \"idmapImage\": true, $mem $p
   \"userns\": [{\"containerID\": 0, \"hostID\": 200000, \"size\": 65536}],
   \"containers\": [{\"name\": \"net\", \"args\": [\"sleep\", \"1000000\"]},
     {\"name\": \"workspace\", ${6:-} \"args\": $5, \"mounts\": [{\"prefix\": \"/spikes\", \"path\": \"r43/bin\", \"destination\": \"/x\", \"readonly\": true}]}]}" > /tmp/$1.json
}
sample() { # id -> host tasks and memory of the sandbox's cgroup, and the pod's
  local s=$CG/$1/net
  echo "host_tasks=$(cat $s/pids.current 2>/dev/null) pod_tasks=$(cat $CG/$1/pids.current 2>/dev/null) mem=$(cat $s/memory.current 2>/dev/null) oom_kill=$(awk '/oom_kill /{print $2}' $s/memory.events 2>/dev/null) host_total=$(hostthreads)"
}
wlog() { cat /var/log/pamir/ns1/$1/workspace.log 2>/dev/null; }
