# Replacing the relay under its connections

A proposal, not built, preliminary, and a follow-up to
docs/plans/pamir.md. It adds one thing: a relay that is replaced by a
newer one hands it every connection it carries, so an upgrade of Pamir
resets none. Nothing of it has run, and the spikes that would settle it
are at the end.

## What it is for

In docs/plans/pamir.md a relay that restarts ends every connection it
carries ("What a restart costs"). Every sandbox's connection to its
egress proxy goes with it, and every stream the server holds to a
workspace. For yaac that is each agent's request to its model cut off
part way, and every terminal reconnecting, each time Pamir is upgraded.
Replacing pamird ends an exec in flight and the registry a push or a
pull, each of which its caller starts again, and neither touches a
carried connection. The relay is the one program of the three whose
replacement every user of a machine sees.

A relay that dies is another matter, and is left as it is ("Not in this
plan").

## Why it is cheap here

The relay copies nothing through its own memory and decides nothing
after a connection's header (docs/plans/pamir.md "Performance"). Once
the header is read, all it holds for a connection is:

- its two sockets;
- a pipe for each direction that has bytes waiting, and the bytes, which
  are the kernel's;
- which pod the connection counts against, and what kind it is;
- which directions have ended, and the one deadline a half-closed
  transfer has;
- its counts of bytes.

The sockets and pipes are descriptors, and a descriptor outlives the
program that opened it when that program becomes another (`execve`).
The rest is a few dozen bytes for each connection. So the relay hands
over by becoming the new relay, in the same process, with its
descriptors open and a table that says what each one is.

## The handover

Install puts the new relay's file in place and asks the unit to reload,
which sends the relay a signal. Which signal, and how a reload comes to
send it, is not chosen: the one way systemd sends a signal on a reload
without running a command (`Type=notify-reload`) is newer than the
oldest systemd a unit of Pamir's has run under, 239
(docs/plans/pamir.md, spike 39). Until this is built the relay catches
the two signals that stop it and no other. The relay then:

1. stops its loop between two steps of its work. It has one thread for
   connections, so no copy is part way through;
2. has the thread that writes what containers print write out what it
   has read, and stop;
3. writes the table into a file in memory (a memfd) that stays open
   across the change;
4. tells systemd it is alive, so the watchdog's interval starts from
   here;
5. becomes the new relay, by the path its unit starts it from.

The new relay finds the table among its descriptors. It dials pamird and
takes its list as a relay does at any start, then takes up the table
against it, and runs. An upgrade has pamird ready before the relay is
replaced, so the list is there to take. What a new relay does with its
table where pamird is not there to give one is not settled. While the
change is made nothing is carried: bytes wait in the sockets and pipes
they were in, and a connection opened meanwhile waits in its listening
socket's queue and is taken when the new relay runs. How long that is has
not been measured.

**What the table holds:**

| For | The table says |
|---|---|
| A carried connection | its two descriptors and which is the caller's; its pod, that pod's run number and its kind; each direction open or ended, with its pipe if one holds bytes; bytes held in the relay's own buffer, where its cap on pipes put them there; its deadline if it has one; its counts |
| A connection whose header is not read yet | its descriptor, what was read of the header, and the deadline the header has |
| A listening socket | its descriptor and what it is: a pod's socket, by pod and run number, a published port, or one of the resolver's two |
| A pod | what its netshim last reported bound, so a connection to a path listener is carried before that netshim reports again |

Deadlines are written as times on the clock that does not stop or jump,
which the new relay reads the same.

**What is not handed over, and is made again as at any start:**

- the control connection to each pod's netshim. The old relay's close
  with it, and the new relay dials every pod, as a relay that starts
  does. A netshim keeps its files meanwhile, and a caller is sent no
  list until its targets have reported (docs/plans/pamir.md "The relay
  makes the control connection");
- the connection to pamird, the watch for its sockets, and the watch on
  the host's `resolv.conf`;
- each container's FIFOs, opened again where the names and the run
  number in the pod's message say they are (docs/plans/pamir.md "pamird is
  the only writer"). The shim holds a reading end, so nothing a
  container printed is lost;
- a DNS query sent on and not yet answered. The pod's resolver asks
  again. The resolver's own sockets, which pamird bound and handed the
  relay (docs/plans/pamir.md "Three programs"), are in the table and
  stay bound;
- locked memory, which the new relay locks again, and the mark that it
  is not to be dumped, which a program loses when it becomes another
  (docs/plans/pamir.md "No program leaves a core").

**The new relay checks the table against pamird's list.** A pod may
have gone or been started again between the writing of the table and the
reading of it. A connection or a listening socket whose pod and run
number the list does not name is closed, as it is when a pod's run ends,
and a
pod with no listening socket in the table has its sockets bound.

## What systemd sees

The process is the same one. Its id, its unit, its user, its one
capability, its limits and its confinement are unchanged, and systemd
sees no exit and starts nothing. Its environment is the old relay's
too, so a setting a drop-in has changed since, the log level among
them, waits for a restart. The resolver's sockets stay open in
it with the rest. The new relay tells systemd it is ready and
alive once its loop runs. If reading the table for a relay at its caps
takes more of the watchdog's interval than is safe, the old relay asks
systemd for a longer one for that change alone, which a unit may do.

## When it does not work

- **The change itself fails**, the new file missing or not a program.
  The call returns into the old relay, which has changed nothing but
  its loop being stopped, and runs on. Install reports it.
- **The new relay does not know the table's format.** It closes every
  descriptor and starts as a relay does from nothing, asking pamird
  again for the resolver's sockets where it has an `internet` pod.
  Every connection is reset, which is today's restart.
- **The new relay dies after the change.** systemd starts it again,
  with no table. The same.

So the worst a handover does is what a restart does now.

**The table's format is what two relays share**, as the relay API is
what pamird and the relay share. It carries its
version, and a relay reads the versions it knows. That decides how far
apart two relays may be for a handover, older to newer and back. Beyond
it the relay is restarted.

**A release that changes the relay API restarts the relay.** pamird
tells a relay nothing where their builds have another schema for that API
(docs/plans/pamir.md "What a restart costs"). So a handover is for a
release that leaves the API as it was, and one that changes it ends every
connection, as a restart does now.

## A fix for the relay's own security is a restart

A handover keeps what the old relay set up. A relay that was taken over
could have written anything into its table: a connection counted
against the wrong pod, a descriptor that is no connection. The new relay
reads the table as data from a program no more trusted than itself,
with every length bounded and every descriptor checked for what it is,
and it gains nothing by that reading that the old relay did not hold.
But the connections a taken relay made stay made. So an upgrade that
closes a hole in the relay restarts it, and `pamir` says which an
upgrade is to do.

## What it changes in docs/plans/pamir.md

- "What a restart costs": a relay that is replaced stops nothing but for
  the length of the change, where the release leaves the relay API as
  it was. One that dies, or is ended by the watchdog,
  is as that table has it.
- "Not planned, for now" loses this.
- "Testing" gains the cases the spikes below become.

## Not in this plan

- **A relay that dies.** Its descriptors close with it. Keeping them
  would mean handing each connection's to systemd as it is opened, to
  be given back at the next start (its store of descriptors), which is
  a message to systemd for every connection a package install opens.
- **Replacing netshim under a pod.** It is one end of each of its pod's
  connections, inside the sandbox, and goes with its pod under gVisor.
- **Connections between machines** (docs/plans/pamir-multi-node.md).
  One in a tunnel is a TCP socket and is handed over as any other. One
  that the kernel encrypts for the relay holds keys in the kernel, and
  whether those outlive the change is to be found out with that plan's
  own choice.

## Spikes

1. **A handover under load.** 1,000 and then 150,000 idle connections,
   bulk transfers with bytes in their pipes and at the cap's buffer,
   transfers half closed, and 16-byte round trips throughout: no byte
   lost, repeated or out of order, no connection closed, and how long
   nothing was carried. Under gVisor and under runc.
2. **Under the unit as docs/plans/pamir.md confines it.** The change and
   the file in memory allowed by the unit's system-call filter; the
   capability kept, shown by a pipe grown to 1 MiB afterwards; memory
   locked again; systemd reporting one process throughout, with the
   resolver's sockets still open in it; the watchdog not ending a relay at its
   caps.
3. **Connections opened during the change.** A pod dialing in a loop
   while the relay is replaced: every dial answered, none refused, up
   to the listening socket's queue.
4. **Each failure.** The new file missing; a table of a version the new
   relay does not know; the new relay killed just after the change. The
   first leaves every connection up, and the others are a restart.
5. **Pods that change meanwhile.** A pod stopped, and one started again
   under its id, between the writing of the table and the reading: the
   old start's connections closed and its listening sockets gone, the new
   start's sockets bound.
6. **A table written to mislead.** Descriptors that are not sockets,
   lengths past their bounds, a pod that pamird's list does not name:
   each refused, and the relay running.
