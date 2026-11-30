#!/bin/bash
# Spike 45, part 6, the rest: what a pod can do as fast as it can.
#   pod-fast : under CTRL=b, a compiled loop inside ws-5's gVisor netshim
#              container renaming two names in its socket directory, 10 s
#   connect  : under CTRL=a (and today's control.sock), a host process as the
#              pod's uid connecting to sim-002's control.sock and closing,
#              over and over, pinned to CPU 5, 10 s; each accepted connection
#              is sent the pod's lists
# Each with the relay's CPU and spike 13's round trips during it.
set -u
. /spikes/r45/lib45.sh
O=/spikes/r45/out
for CTRL in b a; do
  clean45; : > $RLOG
  mkdir -p /run/brokers; pkill -f '[p]amir-broker /run/brokers/rtt45'; pkill -f '[s]ockcheck echo 9145'
  (setsid /spikes/sockcheck/sockcheck echo 9145 > /dev/null 2>&1 &)
  (setsid env BROKER_TARGET=127.0.0.1:9145 pamir-broker /run/brokers/rtt45.sock splice > /var/log/broker-r45.log 2>&1 &); sleep 0.3; chmod 666 /run/brokers/rtt45.sock
  relay45; [ $CTRL = b ] && target45 ws-5
  podir rtt-1; echo "{\"ns\":\"ns1\",\"id\":\"rtt-1\",\"sockdir\":\"$S/rtt-1\",\"broker\":\"/run/brokers/rtt45.sock\"}" > $R/.t && mv $R/.t $R/ns1-rtt-1.json
  sims 495; sleep 1; simshim; sleep 3
  RP=$(cat /run/relay45.pid); TCK=$(getconf CLK_TCK)
  rtt() { timeout 30 /spikes/sockcheck/sockcheck pingpong $S/rtt-1/egress.sock 300 16 || echo 'no answer in 30 s'; }
  echo "== [CTRL=$CTRL] round trips with no flood: $(rtt)"
  : > $RLOG; c0=$(awk '{print $14 + $15}' /proc/$RP/stat); t0=$(date +%s%N)
  if [ $CTRL = b ]; then
    cp /spikes/r45/loops/loops $S/ws-5/.loops; chmod 755 $S/ws-5/.loops
    x ws-5/net /run/pamir-sock/.loops rename /run/pamir-sock 10 > /tmp/flood.out 2>&1 & F=$!
  else
    taskset -c 5 setpriv --reuid=$SCR --regid=$SCR --clear-groups /spikes/r45/loops/loops connect $S/sim-002/control.sock 10 > /tmp/flood.out 2>&1 & F=$!
  fi
  sleep 4; r=$(rtt); wait $F
  t1=$(date +%s%N); c1=$(awk '{print $14 + $15}' /proc/$RP/stat)
  echo "== flood: $([ $CTRL = b ] && echo 'pod-fast (gVisor)' || echo 'connect to control.sock') ($(tail -1 /tmp/flood.out)): relay CPU $(( (c1 - c0) * 1000 / TCK )) ms in $(( (t1 - t0) / 1000000 )) ms; $(awk '/^iwake/ {e += $2; n++} END {printf "%d watch wakes, %d events", n, e}' $RLOG); control connections $(grep -c 'ctl ns1/sim-002 up' $RLOG)"
  echo "   round trips during it: $r"
  rm -f $S/ws-5/.loops
done
