#!/bin/bash
# Spike 45's addition, part 3: the relay killed in the middle of a start
# (status-b), after it wrote "applied" and before "netshim ready", and
# started again 2 s later; 5 starts per runtime. Then, under CTRL=a, the
# control.sock connect loop run inside a gVisor pod (ws-5's netshim
# container), with spike 13's round trips beside it.
# usage: st5.sh
. /spikes/r45/st-lib.sh
O5=/spikes/r45/out/st5; mkdir -p $O5
for RT in runsc runc; do
  for k in 1 2 3 4 5; do
    relay45
    start45 95$k status-b > $O5/l 2>&1 & P=$!
    for i in $(seq 400); do grep -q '"applied"' $ST/ns1-t45-95$k 2>/dev/null && break; sleep 0.005; done
    st=$(cat $ST/ns1-t45-95$k 2>/dev/null)
    stoprelay -KILL; t0=$(date +%s%N); sleep 2; relay45; wait $P
    echo "  [$RT] killed with the status at: $st; restarted 2 s later; start: $(cut -c1-160 $O5/l)"
  done
done
echo "== [CTRL=a] a gVisor pod connecting to its control.sock in a loop, 10 s"
CTRL=a; RT=runsc; clean45; : > $RLOG; relay45
mkdir -p /run/brokers; pkill -f '[p]amir-broker /run/brokers/rtt45'; pkill -f '[s]ockcheck echo 9145'
(setsid /spikes/sockcheck/sockcheck echo 9145 > /dev/null 2>&1 &)
(setsid env BROKER_TARGET=127.0.0.1:9145 pamir-broker /run/brokers/rtt45.sock splice > /var/log/broker-r45.log 2>&1 &); sleep 0.3; chmod 666 /run/brokers/rtt45.sock
target45 ws-5
podir rtt-1; echo "{\"ns\":\"ns1\",\"id\":\"rtt-1\",\"sockdir\":\"$S/rtt-1\",\"broker\":\"/run/brokers/rtt45.sock\"}" > $R/.t && mv $R/.t $R/ns1-rtt-1.json
sleep 3; RP=$(cat /run/relay45.pid); TCK=$(getconf CLK_TCK)
rtt() { timeout 30 /spikes/sockcheck/sockcheck pingpong $S/rtt-1/egress.sock 300 16 || echo 'no answer in 30 s'; }
echo "  no flood: $(rtt)"
cp /spikes/r45/loops/loops $S/ws-5/.loops; chmod 755 $S/ws-5/.loops
c0=$(awk '{print $14 + $15}' /proc/$RP/stat); t0=$(date +%s%N)
x ws-5/net /run/pamir-sock/.loops connect /run/pamir-sock/control.sock 10 > /tmp/flood.out 2>&1 & F=$!
sleep 4; r=$(rtt); wait $F
echo "  flood ($(tail -1 /tmp/flood.out)): relay CPU $(( ($(awk '{print $14 + $15}' /proc/$RP/stat) - c0) * 1000 / TCK )) ms in $(( ($(date +%s%N) - t0) / 1000000 )) ms; round trips during it: $r"
rm -f $S/ws-5/.loops; clean45; stoprelay
