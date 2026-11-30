#!/bin/bash
# Spike 45, part 2: no gap in either order. A relay and one netshim, both
# host processes (the netshim in a network namespace of its own as the
# scratch uid), killed and started again each trial in one of three ways:
#   relay  : the relay up (its start line logged), then netshim
#   shim   : netshim up (ingress.sock in place), then the relay
#   once   : both launched OFFSET microseconds apart, the offsets swept
#            (negative: netshim first)
# A trial passes when, within 1 s, netshim logs the relay's per-trial marker
# (sent on the control connection) and the relay logs netshim's report of
# its bound socket: both directions of one connection, made for this trial.
# Stale sockets are left as a kill leaves them.
# usage: CTRL=a|b|retry race.sh <trials> <relay|shim|once> [knob env for netshim] [knob env for the relay]
set -u
. /spikes/r45/lib45.sh
N=$1; ORD=$2; SHIM_KNOB=${3:-}; RELAY_KNOB=${4:-}
RR=/run/pamir/relay-race; RS=/run/pamir/sock/race; D=$RS/race-1; PD=/tmp/racepod
RL=/tmp/race-relay.log; SL=/tmp/race-shim.log
mkdir -p $RR $RS $D $PD; chown root:pamir-relay $RR $RS; chmod 0750 $RR $RS; setfacl -m u:$SCR:x $RS
chown $SCR:$SCR $D $PD; chmod 0770 $D; setfacl -m u:pamir-relay:rwx -m d:u:pamir-relay:rw- $D
[ -S $PD/stream.sock ] || { python3 -c "import socket,sys; socket.socket(socket.AF_UNIX).bind(sys.argv[1])" $PD/stream.sock; chown $SCR:$SCR $PD/stream.sock; }
echo "{\"ns\":\"race\",\"id\":\"race-1\",\"sockdir\":\"$D\",\"broker\":\"/x\",\"deliver\":\"ingress\",\"sockets\":[{\"name\":\"stream\",\"form\":\"path\",\"callers\":[\"pod:x\"]}]}" > $RR/race-1.json
RP=""; SP=""
start_relay() { : > $RL; setsid taskset -c ${RACE_CPUS:-6-7} setpriv --reuid=pamir-relay --regid=pamir-relay --init-groups --inh-caps=-all,$C --ambient-caps=-all,$C --bounding-set=-all,$C \
    env CTRL=$CTRL TRIAL=$1 READ=named $RELAY_KNOB pamir-relay45n $RR >> $RL 2>&1 & RP=$!; }
start_shim() { : > $SL; unshare -n sh -c "ip link set lo up; exec setpriv --reuid=$SCR --regid=$SCR --clear-groups env CTRL=$CTRL $SHIM_KNOB /spikes/r45/bin/shim --no-setup --egress $D/egress.sock --names $PD/names --pod-dir $PD --path-socket stream" >> $SL 2>&1 & SP=$!; }
waitfor() { for i in $(seq 400); do grep -q "$2" $1 2>/dev/null && return 0; sleep 0.0025; done; return 1; }
# FRESH=1: no ingress.sock left from the trial before, as at a pod's first start
stop() { for p in $RP $SP; do [ -n "$p" ] && kill -9 $p 2>/dev/null; done; for p in $RP $SP; do [ -n "$p" ] && { wait $p 2>/dev/null; }; done; RP=""; SP=""; [ -n "${FRESH:-}" ] && rm -f $D/ingress.sock; return 0; }
# sweep: netshim first, the relay DELAY us later, the delay taken by a read
# that times out (a builtin, no process started), stepped 100 us from 0 to 4 ms
mkfifo /tmp/race.fifo 2>/dev/null; exec 9<>/tmp/race.fifo
pause() { [ $1 -gt 0 ] && read -t 0.$(printf %06d $1) -u 9; return 0; }
OFFS=(-20000 -15000 -12000 -10000 -8000 -7000 -6000 -5000 -4000 -3000 -2000 -1000 0 1000)
pass=0; fail=0; both=0; fails=""
RAW=/spikes/r45/out/race-$CTRL-$ORD${TAG:+-$TAG}.txt; mkdir -p /spikes/r45/out; : > $RAW
declare -A byoff
for n in $(seq $N); do
  stop; o=""
  case $ORD in
    relay) start_relay $n; waitfor $RL 'relay: start'; start_shim ;;
    shim) start_shim; waitfor $SL 'ingress.sock in place'; start_relay $n ;;
    sweep) o=$(( (n % 41) * 100 )); start_shim; pause $o; start_relay $n ;;
    once) o=${OFFS[$(( n % ${#OFFS[@]} ))]}
          if [ $o -lt 0 ]; then start_shim; sleep 0.$(printf %06d $(( -o ))); start_relay $n
          else start_relay $n; sleep 0.$(printf %06d $o); start_shim; fi ;;
  esac
  ok=0
  for i in $(seq 400); do
    if grep -q "control: trial $n " $SL 2>/dev/null && grep -q "relay: bound race/race-1" $RL 2>/dev/null; then ok=1; break; fi
    sleep 0.0025
  done
  b=0; grep -q 'replaces the one held' $SL && { both=$((both + 1)); b=1; }
  tr=$(awk '/relay: start/ {print $NF}' $RL); ti=$(awk '/ingress.sock in place/ {print $NF}' $SL)
  echo "$n ${o:-x} $([ -n "$tr" ] && [ -n "$ti" ] && echo $(( (ti - tr) / 1000 )) || echo NA) $ok $b" >> $RAW
  key=${o:-x}
  if [ $ok = 1 ]; then pass=$((pass + 1)); byoff[$key]="${byoff[$key]:-}+"
  else fail=$((fail + 1)); byoff[$key]="${byoff[$key]:-}-"; [ $fail -le 3 ] && fails="$fails | trial $n (offset ${o:-}): relay: $(grep -E 'ctl|no control' $RL | cut -c1-90 | tr '\n' ';') shim: $(grep -E 'control|ingress' $SL | cut -c1-90 | tr '\n' ';')"; fi
done
stop
echo "  [CTRL=$CTRL $ORD${SHIM_KNOB:+ shim:$SHIM_KNOB}${RELAY_KNOB:+ relay:$RELAY_KNOB}] $N trials: $pass with a control connection, $fail without; both ends' dials through in $both"
if [ $ORD = once ]; then for k in "${OFFS[@]}"; do v=${byoff[$k]:-}; echo -n "    offset ${k}us: $(echo -n "$v" | tr -cd + | wc -c)/$(echo -n "$v" | wc -c)"; done; echo; fi
python3 /spikes/r45/race.py $RAW
[ -n "$fails" ] && echo "    first failures:$fails" | cut -c1-900 || true
