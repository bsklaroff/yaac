#!/bin/bash
# Spike 45, part 4: a netshim that does not answer. Part 1's 5 real pods
# and 495 stand-ins, plus:
#   ws-2 hung: its netshim container paused (ctr task pause; under gVisor
#        that pauses the sandbox);
#   never-1: an ingress.sock that is listening and never accepts (backlog 16);
#   never-2: the same with its one-place backlog already full, so a dial
#        is refused at once (EAGAIN).
# The relay is stopped for 2 s and started again, 3 times; then ws-2 is
# resumed and the relay's log shows what became of its dial.
# usage: RT=runsc|runc CTRL=a|b|retry hang.sh
set -u
. /spikes/r45/lib45.sh
O=/spikes/r45/out; W=/var/log/pamir/ns1/server-1/watch.log; N=502
clean45; : > $RLOG
relay45; importer45; for i in 1 2 3 4 5; do target45 ws-$i; done
sims 495; sleep 1; simshim
for k in 1 2; do p=never-$k; podir $p $SCR; rm -f $S/$p/*.sock; pfile $p; done
pkill -f '[n]ever-listen'
setsid setpriv --reuid=$SCR --regid=$SCR --clear-groups python3 -c '
import socket, os, sys, time
# never-listen: an ingress.sock renamed into place that never accepts
d1, d2 = sys.argv[1], sys.argv[2]
s1 = socket.socket(socket.AF_UNIX); s1.bind(d1 + "/.i.tmp"); os.chmod(d1 + "/.i.tmp", 0o666); s1.listen(16); os.rename(d1 + "/.i.tmp", d1 + "/ingress.sock")
s2 = socket.socket(socket.AF_UNIX); s2.bind(d2 + "/.i.tmp"); os.chmod(d2 + "/.i.tmp", 0o666); s2.listen(0); os.rename(d2 + "/.i.tmp", d2 + "/ingress.sock")
fill = [socket.socket(socket.AF_UNIX) for _ in range(2)]
for f in fill:
    f.setblocking(False)
    try: f.connect(d2 + "/ingress.sock")
    except BlockingIOError: pass
print("never-listen up", flush=True); time.sleep(10**6)' $S/never-1 $S/never-2 never-listen > /tmp/never.log 2>&1 &
sleep 0.5
full() { [ "$(x server-1/client sh -c 'ls /run/pod/stream 2>/dev/null | wc -l')" -ge 500 ]; }
for i in $(seq 150); do full && break; sleep 0.2; done
echo "== [$RT CTRL=$CTRL] 500 answering targets, ws-2 to be hung, never-1 and never-2; importer's files: $(x server-1/client sh -c 'ls /run/pod/stream | wc -l')"
ctr -n ns1 t pause $(cid ws-2/net) && echo "  ws-2's netshim paused: $(ctr -n ns1 t ls | awk -v c=$(cid ws-2/net) '$1==c {print $3}')"
CL=$(cid server-1/client)
for t in 1 2 3; do
  tag=hang-$RT-$CTRL-$t
  ctr -n ns1 t exec --exec-id dl$RANDOM $CL sh -c "sockcheck dialloop /run/pod/stream/ws-3.sock 8" > $O/dial-$tag.txt 2>&1 & DL=$!
  sleep 0.5; w0=$(wc -l < $W)
  stoprelay; sleep 2; : > $RLOG; relay45
  wait $DL
  tail -n +$((w0 + 1)) $W > $O/watch-$tag.txt; cp $RLOG $O/relay-$tag.txt
  echo "  trial $t: $(python3 /spikes/r45/rec.py $O/relay-$tag.txt $O/watch-$tag.txt $O/dial-$tag.txt 499 ws-3 | sed 's/control up for all [0-9]*\/[0-9]*/control up for all/')"
  echo "    first wake: $(grep -m1 'wake:.*(full)' $RLOG | sed 's/wake: //'); hung and never: $(grep -E 'ns1/(ws-2|never-[12])' $RLOG | grep -E 'ctl|no control' | sed 's/relay: //' | cut -c1-80 | tr '\n' ';')"
  for i in $(seq 50); do full && break; sleep 0.2; done
done
ctr -n ns1 t resume $(cid ws-2/net); sleep 2
echo "  ws-2 resumed: $(grep -E 'ns1/ws-2' $RLOG | sed 's/relay: //' | cut -c1-80 | tr '\n' ';') netshim: $(tail -3 /var/log/pamir/ns1/ws-2/net.log | tr '\n' ' ' | cut -c1-200)"
pkill -f '[n]ever-listen'
