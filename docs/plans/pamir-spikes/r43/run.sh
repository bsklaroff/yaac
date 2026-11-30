#!/bin/bash
# Spike 43: one run. run.sh <id> <runtime> <memory-bytes|""> <pids|""> <procs|threads> <target> <hold-s> <checkpoints...>
# Samples the sandbox's cgroup at the start and at each checkpoint the
# spawner reports, then says what ended it: the target reached, fork failing
# inside, the OOM killer, or the sandbox dying. Env USER=1000 runs the spawner
# as uid 1000; RLIM=<n> sets RLIMIT_NPROC on it; MAXWAIT seconds bounds a run.
set -u
. /spikes/r43/lib43.sh
id=$1 rt=$2 mem=$3 pids=$4 mode=$5 target=$6 hold=$7; shift 7
cps=$(for c in "$@"; do echo -n ", \"$c\""; done)
extra=""; [ -n "${USER_UID:-}" ] && extra="\"user\": {\"uid\": $USER_UID, \"gid\": $USER_UID},"
[ -n "${RLIM:-}" ] && extra="$extra \"rlimits\": [{\"type\": \"RLIMIT_NPROC\", \"hard\": $RLIM, \"soft\": $RLIM}],"
guard
pamir-node rm ns1 $id >/dev/null 2>&1; rm -f /var/log/pamir/ns1/$id/*.log
podjson $id $rt "$mem" "$pids" "[\"/x/spawn\", \"$mode\", \"$target\", \"$hold\"$cps]" "$extra"
( timeout ${MAXWAIT:-600} ctr -n ns1 events > /tmp/$id.events 2>&1 & )
env ${RUNSC_CONFIG:+RUNSC_CONFIG=$RUNSC_CONFIG} pamir-node run /tmp/$id.json 2>&1 | grep -E 'up in|message' | cut -c1-200
watchdog $id
N=$(cid $id/net); W=$(cid $id/workspace)
echo "  limits: memory.max $(cat $CG/$id/net/memory.max), pids.max $(cat $CG/$id/net/pids.max)"
sleep 1; echo "  at start: $(sample $id)"
seen=0; t0=$(date +%s)
while :; do
  lines=$(wlog $id | grep -cE '^(at|failed|done)')
  if [ $lines -gt $seen ]; then
    l=$(wlog $id | grep -E '^(at|failed|done)' | sed -n "$((seen + 1))p"); seen=$((seen + 1))
    echo "  $l: $(sample $id)"
    case $l in failed*|done*) sleep 2; echo "  2 s later: $(sample $id)"; break;; esac
    continue
  fi
  st=$(ctr -n ns1 t ls | awk -v k=$N '$1==k {print $3}')
  if [ "$st" != RUNNING ]; then echo "  the sandbox's first container: ${st:-gone} ($(sample $id))"; break; fi
  [ $(( $(date +%s) - t0 )) -gt ${MAXWAIT:-600} ] && { echo "  stopped waiting after ${MAXWAIT:-600} s: $(sample $id)"; break; }
  sleep 0.2
done
sleep 1
echo "  last lines of the workload: $(wlog $id | tail -2 | tr '\n' ' ')"
echo "  tasks: net $(ctr -n ns1 t ls | awk -v k=$N '$1==k {print $3}'), workspace $(ctr -n ns1 t ls | awk -v k=$W '$1==k {print $3}')"
echo "  events: $(grep -E '/tasks/(exit|oom)' /tmp/$id.events | grep -E "$N|$W" | sed -E 's/.*(\/tasks\/[a-z]+).*"container_id":"([0-9a-f]{6})[^"]*".*("exit_status":[0-9]+)?.*/\1 \2/' | sort | uniq -c | tr '\n' ';') exit statuses: $(grep '/tasks/exit' /tmp/$id.events | grep -E "$N|$W" | grep -o '"exit_status":[0-9]*' | sort | uniq -c | tr '\n' ' ')"
echo "  oom_kill in memory.events: $(awk '/oom_kill /{print $2}' $CG/$id/net/memory.events 2>/dev/null); pids.events max: $(awk '/max/{print $2}' $CG/$id/net/pids.events 2>/dev/null)"
grep -h WATCHDOG /spikes/r43/watchdog.log 2>/dev/null | tail -1
[ -n "${KEEP:-}" ] || { pamir-node rm ns1 $id >/dev/null 2>&1; sleep 1; echo "  after removal: cgroup $( [ -d $CG/$id ] && echo "left ($(cat $CG/$id/pids.current) tasks)" || echo gone), sentry processes for it $(pgrep -f "runsc-sandbox.*$N" | wc -l), host threads $(hostthreads)"; }
kill $WD 2>/dev/null
