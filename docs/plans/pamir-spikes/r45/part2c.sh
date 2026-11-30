#!/bin/bash
# Spike 45, part 2: CTRL=b with no ingress.sock left from the trial before
# (a pod's first start), the gap swept, and its negative control.
cd /spikes/r45
CTRL=b FRESH=1 TAG=sweepfresh ./race.sh 1000 sweep
CTRL=b FRESH=1 TAG=sweepfreshneg ./race.sh 500 sweep "" "ORDER=look-first RACE_DELAY_US=3000"
CTRL=a FRESH=1 TAG=sweepfresh ./race.sh 1000 sweep
