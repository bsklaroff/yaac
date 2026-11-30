#!/bin/bash
# Spike 45, part 2: the relay killed every few seconds while pods start, as
# r31b/stress.sh does for pamird. The importer runs first; then PODS target
# pods start one after another (RT) while another loop kills the relay
# (SIGKILL) every 2.5 s and starts it again at once. When the pods are up the
# killing stops, and with no further help every pod must have its control
# connection with the last relay, the importer every target's file, and a
# connection through the importer's file for the last pod must be answered.
# usage: RT=runsc|runc CTRL=retry|a|b PODS=20 storm.sh
set -u
. /spikes/r45/lib45.sh
IMG=localhost/pamir-spike-shim:46; PODS=${PODS:-20}; O=/spikes/r45/out
clean45; : > $RLOG; relay45; importer45; sleep 2
rm -f /tmp/storm.stop; : > /tmp/storm.kills
( while [ ! -e /tmp/storm.stop ]; do sleep ${KILL_EVERY:-2.5}; [ -e /tmp/storm.stop ] && break; stoprelay -KILL; relay45; echo "$(date +%s%N) relay restarted" >> /tmp/storm.kills; done ) & K=$!
t0=$(date +%s)
for i in $(seq $PODS); do target45 st-$i; done
touch /tmp/storm.stop; wait $K; rm -f /tmp/storm.stop
echo "== [$RT CTRL=$CTRL] $PODS pods started in $(( $(date +%s) - t0 )) s while the relay was killed $(wc -l < /tmp/storm.kills) times"
for s in 1 2 4 8; do
  sleep $s
  last=$(awk '/relay: start/ {n = NR} END {print n}' $RLOG)
  up=$(tail -n +$last $RLOG | grep -E 'relay: ctl ns1/(st-[0-9]+|server-1) up' | awk '{print $3}' | sort -u | wc -l)
  files=$(x server-1/client sh -c 'ls /run/pod/stream 2>/dev/null | wc -l')
  echo "  after the last restart + ${s}s more: control up with the last relay for $up of $((PODS + 1)) pods; importer's files $files of $PODS"
  [ $up -ge $((PODS + 1)) ] && [ $files -ge $PODS ] && break
done
echo "  a connection to st-$PODS through the importer: $(x server-1/client sockcheck dial /run/pod/stream/st-$PODS.sock hello)"
missing=$(for i in $(seq $PODS); do tail -n +$last $RLOG | grep -q "ctl ns1/st-$i up" || echo st-$i; done | tr '\n' ' ')
[ -n "$missing" ] && echo "  without control: $missing" && for p in $missing; do echo "    $p netshim: $(grep -E 'control|ingress' /var/log/pamir/ns1/$p/net.log | tail -3 | cut -c1-90 | tr '\n' ';')"; done
cp $RLOG $O/storm-$RT-$CTRL-$PODS.txt
