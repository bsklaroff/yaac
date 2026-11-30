#!/bin/bash
# Spike 45's addition, parts 3 and 4: failure, restart, an earlier start's
# file, and how pamird reads the status files. One relay under CTRL=b.
#   a. a pod file the relay cannot apply (it names a socket directory that
#      is not there), with ACK=status
#   b. the relay down when the start writes the pod's file, started again
#      1, 5 and 20 s later; and down for 35 s, past the start's 30 s
#   c. an earlier start's status file ("applied", "netshim ready", another
#      token) in place with the relay down for 3 s (ACK=status-b); and for the
#      socket watch, an earlier start's egress.sock in place the same way
#   d. pamird's read of planted files, as root (pamir-node read-status)
# usage: RT=runsc|runc st3.sh
. /spikes/r45/st-lib.sh
O3=/spikes/r45/out/st3; mkdir -p $O3
timed() { local t0=$(date +%s%N); "$@" > $O3/line 2>&1; echo "$(( ($(date +%s%N) - t0) / 1000000 )) ms: $(cut -c1-260 $O3/line)"; }
echo "== [$RT] a. a pod file the relay cannot apply"
badsock() { python3 - "$1" "$S/no-such-dir" <<'PY'
import json, sys
p = json.load(open(sys.argv[1])); p["relayFile"]["sockdir"] = sys.argv[2]; json.dump(p, open(sys.argv[1], "w"))
PY
}
echo "   start: $(SPEC_HOOK=badsock timed start45 901 status)"
echo "   status file: $(cat $ST/ns1-t45-901 2>/dev/null)"
echo "== [$RT] b. the relay down when the pod's file is written"
for d in 1 5 20 35; do
  stoprelay
  start45 90$((d % 10))$d status > $O3/b-$d.line 2>&1 & P=$!; t0=$(date +%s%N)
  sleep $d; [ $d -lt 35 ] && relay45
  wait $P
  echo "   relay back after ${d} s: $(( ($(date +%s%N) - t0) / 1000000 )) ms: $(cut -c1-220 $O3/b-$d.line)"
  [ $d = 35 ] && relay45
done
echo "== [$RT] c. an earlier start's file in place"
id=t45-903
stoprelay
echo '{"start":"1796000000000000000-1","state":"applied","netshim":"ready"}' > $ST/ns1-$id; chown pamir-relay:pamir-relay $ST/ns1-$id
start45 903 status-b > $O3/c1.line 2>&1 & P=$!; t0=$(date +%s%N); sleep 3; relay45; wait $P
echo "   status file of an earlier start, relay back after 3 s: $(( ($(date +%s%N) - t0) / 1000000 )) ms: $(cut -c1-220 $O3/c1.line)"
id=t45-904
stoprelay; podir $id 200000; rm -f $S/$id/*.sock
python3 -c "import socket,sys; socket.socket(socket.AF_UNIX).bind(sys.argv[1])" $S/$id/egress.sock
KEEP_SOCKS=1 start45 904 socket > $O3/c2.line 2>&1 & P=$!; t0=$(date +%s%N); sleep 3; relay45; wait $P
echo "   an earlier egress.sock and the socket watch, relay back after 3 s: $(( ($(date +%s%N) - t0) / 1000000 )) ms: $(cut -c1-220 $O3/c2.line)"
echo "      the start's own log: $(grep -E 'relay ack|netshim started' $OUT/socket-$RT-904.t | tr '\n' ' ')"
echo "== d. pamird's read of what the relay's directory may hold (as root)"
D4=/run/pamir/relay-status-test; rm -rf $D4; mkdir -p $D4; chown pamir-relay:pamir-relay $D4
as() { setpriv --reuid=pamir-relay --regid=pamir-relay --clear-groups "$@"; }
as sh -c "echo '{\"start\":\"x\",\"state\":\"applied\"}' > $D4/good"
as ln -s /etc/shadow $D4/link
as mkfifo $D4/fifo
as sh -c "head -c 1048576 /dev/zero > $D4/big"
as mkdir $D4/dir
as sh -c "echo '{\"start\":\"x\",\"state\":\"applied\"}' > $D4/one; ln $D4/one $D4/two"
as python3 -c "import socket,sys; socket.socket(socket.AF_UNIX).bind(sys.argv[1])" $D4/sock
as mkdir $D4/sub; as sh -c "echo '{}' > $D4/sub/x"; as ln -s / $D4/up
for n in good link fifo big dir two sock sub/x up/etc/shadow ../relay-status-test/good; do
  t0=$(date +%s%N); r=$(timeout 5 pamir-node read-status $D4 "$n" 2>&1 || echo "timed out"); echo "   $n: $r ($(( ($(date +%s%N) - t0) / 1000000 )) ms)"
done
rm -rf $D4
