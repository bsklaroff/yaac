#!/bin/bash
# Spike 45's addition, parts 1 and 2: does the relay's status file slow a
# start? Spike 28's fastest order (START=early, netshim's quick setup, the
# user namespace only where a mount needs it), ROUNDS rounds, each starting
# the pod once per arm, the arms' order rotated every round:
#   socket  : the relay's egress.sock, then netshim's ingress.sock, each
#             watched for in the pod's directory (as spike 28)
#   status  : the relay's status file for this start, then ingress.sock
#   status-b: the status file for both (the relay writes "netshim ready"
#             once its watch has seen ingress.sock and its dial is through)
# One relay under CTRL=b serves all three (CTRL changes only the control
# connection, which only status-b waits on). Each start's line: ms from the
# start request to the workload's first instruction, and ACKUS, the time
# from the pod file's rename to the relay's acknowledgement being seen.
# usage: RT=runsc|runc ROUNDS=100 st1.sh
. /spikes/r45/st-lib.sh
A=(socket status status-b)
start45 0 socket >/dev/null
n=1
for r in $(seq $ROUNDS); do
  echo "ROUND $r load $(cut -d' ' -f1-3 /proc/loadavg)"
  for k in 0 1 2; do start45 $n ${A[$(( (k + r) % 3 ))]}; n=$((n + 1)); done
done
