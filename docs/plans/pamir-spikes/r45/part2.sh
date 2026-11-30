#!/bin/bash
# Spike 45, part 2 with host processes: 1,000 trials in each order and at
# once, for CTRL=a and b; the negative controls; today's retry for its time.
cd /spikes/r45
for m in a b; do for o in relay shim once; do CTRL=$m ./race.sh 1000 $o; done; done
CTRL=a TAG=neg ./race.sh 300 once "ORDER=dial-first RACE_DELAY_US=3000"
CTRL=b TAG=neg ./race.sh 300 once "" "ORDER=look-first RACE_DELAY_US=3000"
CTRL=retry ./race.sh 100 once
