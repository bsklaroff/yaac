#!/bin/bash
# Spike 45, part 6: under CTRL=b, a pod that floods its socket directory
# with renames, which the relay's watch on that directory sees. 495
# stand-ins, one real pod (ws-5, RT) and rtt-1, whose broker is an echo, for
# 16-byte round trips 5 ms apart through the relay (spike 13's measure).
# Each flood runs 10 s, pinned to CPU 5 (host) or inside the pod:
#   names  : a host process renaming two unrelated names back and forth in
#            sim-001's directory
#   ingress: a host process binding a new socket and renaming it onto
#            sim-002's ingress.sock, over and over (each one a dial and a
#            whole list sent), never accepting
#   pod    : ws-5's netshim container renaming two names in its socket
#            directory in a shell loop
# Measured: the relay's CPU over the flood, its watch wakes, events and
# dials, and the round trips during the flood against none. Then the queue's
# overflow: the relay stopped while 100,000 renames land and a new pod file
# is written, then let go.
set -u
. /spikes/r45/lib45.sh
CTRL=b; O=/spikes/r45/out
clean45; : > $RLOG
# spike 13's round trips: the broker splices to a TCP echo
mkdir -p /run/brokers; pkill -f '[p]amir-broker /run/brokers/rtt45'; pkill -f '[s]ockcheck echo 9145'
(setsid /spikes/sockcheck/sockcheck echo 9145 > /dev/null 2>&1 &)
(setsid env BROKER_TARGET=127.0.0.1:9145 pamir-broker /run/brokers/rtt45.sock splice > /var/log/broker-r45.log 2>&1 &); sleep 0.3; chmod 666 /run/brokers/rtt45.sock
relay45; target45 ws-5
podir rtt-1; echo "{\"ns\":\"ns1\",\"id\":\"rtt-1\",\"sockdir\":\"$S/rtt-1\",\"broker\":\"/run/brokers/rtt45.sock\"}" > $R/.t && mv $R/.t $R/ns1-rtt-1.json
sims 495; sleep 1; simshim; sleep 3
RP=$(cat /run/relay45.pid); TCK=$(getconf CLK_TCK)
cpu() { awk '{print $14 + $15}' /proc/$RP/stat; }
rtt() { timeout 30 /spikes/sockcheck/sockcheck pingpong $S/rtt-1/egress.sock 300 16 || echo 'no answer in 30 s'; }
iw() { awk '/^iwake/ {e += $2; d += $4; n++} END {printf "%d wakes, %d events, %d dials", n, e, d}' $RLOG; }
echo "== [$RT] round trips with no flood: $(rtt)"
for kind in names ingress pod; do
  : > $RLOG; c0=$(cpu); t0=$(date +%s%N)
  case $kind in
    names) taskset -c 5 setpriv --reuid=$SCR --regid=$SCR --clear-groups python3 -c '
import os, sys, time
d = sys.argv[1]; open(d + "/a", "w").close(); n = 0; end = time.time() + 10
while time.time() < end:
    os.rename(d + "/a", d + "/b"); os.rename(d + "/b", d + "/a"); n += 2
print(n, "renames")' $S/sim-001 > /tmp/flood.out 2>&1 & F=$! ;;
    ingress) taskset -c 5 setpriv --reuid=$SCR --regid=$SCR --clear-groups python3 -c '
import os, sys, time, socket
d = sys.argv[1]; n = 0; end = time.time() + 10; held = []
while time.time() < end:
    s = socket.socket(socket.AF_UNIX);
    try: os.unlink(d + "/.f.tmp")
    except FileNotFoundError: pass
    s.bind(d + "/.f.tmp"); s.listen(4096); os.rename(d + "/.f.tmp", d + "/ingress.sock"); n += 1
    held.append(s); held = held[-2:]
print(n, "renames onto ingress.sock")' $S/sim-002 > /tmp/flood.out 2>&1 & F=$! ;;
    pod) x ws-5/net sh -c 'cd /run/pamir-sock; touch a; n=0; end=$(( $(date +%s) + 10 )); while [ $(date +%s) -lt $end ]; do mv a b; mv b a; n=$((n + 2)); done; echo $n renames' > /tmp/flood.out 2>&1 & F=$! ;;
  esac
  sleep 4; r=$(rtt); wait $F
  t1=$(date +%s%N); c1=$(cpu)
  echo "== flood: $kind ($(cat /tmp/flood.out | tail -1)): relay CPU $(( (c1 - c0) * 1000 / TCK )) ms in $(( (t1 - t0) / 1000000 )) ms; $(iw); overflows $(grep -c overflowed $RLOG)"
  echo "   round trips during it: $r"
  echo "   relay's slowest watch wakes (us): $(awk '/^iwake/ {print $(NF-1)}' $RLOG | sort -n | tail -3 | tr '\n' ' ')"
  sleep 2
done
# the queue's overflow
: > $RLOG; kill -STOP $RP
setpriv --reuid=$SCR --regid=$SCR --clear-groups python3 -c '
import os, sys
d = sys.argv[1]; open(d + "/a", "w").close()
for i in range(50000): os.rename(d + "/a", d + "/b"); os.rename(d + "/b", d + "/a")' $S/sim-001
podir new-1 $SCR; pfile new-1; t0=$(date +%s%N); kill -CONT $RP; sleep 2
echo "== overflow: relay stopped through 100,000 renames and a new pod file, then let go:"
echo "   $(grep -c overflowed $RLOG) overflow(s); $(iw); new-1 taken: $(grep -q 'ctl ns1/new-1\|took ns1/new-1' $RLOG && echo yes || ( [ -S $S/new-1/egress.sock ] && echo 'yes (egress.sock bound)' || echo no))"
echo "   wakes: $(grep -E '^(wake|iwake)' $RLOG | head -4 | tr '\n' ';')"
