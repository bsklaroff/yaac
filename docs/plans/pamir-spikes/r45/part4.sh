#!/bin/bash
# Spike 45, part 4: a hung netshim and two that never accept, beside 500 that answer.
cd /spikes/r45
for RT in runsc runc; do for m in retry a b; do RT=$RT CTRL=$m ./hang.sh; done; done
RT=runsc CTRL=b RELAY_ENV=SETTLE=1 ./hang.sh
