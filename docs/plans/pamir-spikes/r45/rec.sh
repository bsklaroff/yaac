#!/bin/bash
# Spike 45, part 1: recovery after the relay is down for D seconds.
# usage: RT=runsc|runc CTRL=retry|a|b rec.sh <sims: 0|495> <trials> <outage s>...
# Pods: importer server-1 (imports every `stream`), real targets ws-1..5
# (an app serving /run/pod/stream.sock, netshim reporting it bound), and
# <sims> stand-in pods played by one host netshim process (the same control
# code). Each trial: the relay stopped, D s, started again; then from the
# relay's start: every pod's control connection up (relay log), the
# importer's directory whole again (its watch's events), and a connection
# through the importer's file for ws-3 answered (a dial every 10 ms).
set -u
. /spikes/r45/lib45.sh
SIMS=$1; TRIALS=$2; shift 2
OUT=/spikes/r45/out; mkdir -p $OUT
W=/var/log/pamir/ns1/server-1/watch.log
N=$((5 + SIMS))
clean45; : > $RLOG
relay45; importer45; for i in 1 2 3 4 5; do target45 ws-$i; done
if [ $SIMS -gt 0 ]; then sims $SIMS; sleep 1; simshim; fi
full() { [ "$(x server-1/client sh -c 'ls /run/pod/stream 2>/dev/null | wc -l')" -ge $N ]; }
for i in $(seq 150); do full && break; sleep 0.2; done
echo "== [$RT CTRL=$CTRL] $N targets ($SIMS stand-ins); importer's files: $(x server-1/client sh -c 'ls /run/pod/stream | wc -l')"
CL=$(cid server-1/client)
for D in "$@"; do
  for t in $(seq $TRIALS); do
    tag=$RT-$CTRL-$N-$D-$t${TAGX:+-$TAGX}
    ctr -n ns1 t exec --exec-id dl$RANDOM $CL sh -c "sockcheck dialloop /run/pod/stream/ws-3.sock $(( ${D%.*} + 6 ))" > $OUT/dial-$tag.txt 2>&1 &
    DL=$!
    sleep 0.5
    w0=$(wc -l < $W)
    stoprelay
    sleep $D
    : > $RLOG; relay45
    wait $DL
    tail -n +$((w0 + 1)) $W > $OUT/watch-$tag.txt; cp $RLOG $OUT/relay-$tag.txt
    echo "  D=${D}s trial $t: $(python3 /spikes/r45/rec.py $OUT/relay-$tag.txt $OUT/watch-$tag.txt $OUT/dial-$tag.txt $N ws-3)"
    for i in $(seq 50); do full && break; sleep 0.2; done
  done
done
