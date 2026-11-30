#!/bin/bash
# Spike 45, part 2: the start gap swept across zero (netshim first, the relay
# 0 to 4 ms later), 1,000 trials for CTRL=a and b, 500 for each negative control.
cd /spikes/r45
for m in a b; do CTRL=$m TAG=sweep ./race.sh 1000 sweep; done
CTRL=a TAG=sweepneg ./race.sh 500 sweep "ORDER=dial-first RACE_DELAY_US=3000"
CTRL=b TAG=sweepneg ./race.sh 500 sweep "" "ORDER=look-first RACE_DELAY_US=3000"
