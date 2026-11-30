/* Spike 43: make sleeping guest tasks. spawn procs|threads <target> <hold-s> [checkpoints...]
 * Every task sleeps (pause). At each checkpoint it prints "at N" and holds
 * hold-s seconds so the host can read the pod's cgroup; on a failure it
 * prints "failed at N: <errno>" and holds for good. Threads get 64 KiB stacks. */
#include <errno.h>
#include <pthread.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
static void *idle(void *a) { (void)a; for (;;) pause(); return NULL; }
int main(int argc, char **argv) {
    int threads = !strcmp(argv[1], "threads");
    long target = atol(argv[2]), hold = atol(argv[3]), next = 4;
    signal(SIGCHLD, SIG_IGN);
    pthread_attr_t at; pthread_attr_init(&at); pthread_attr_setstacksize(&at, 65536);
    printf("start %s pid %d uid %d\n", argv[1], getpid(), getuid()); fflush(stdout);
    for (long n = 1; n <= target; n++) {
        int err = 0;
        if (threads) { pthread_t t; err = pthread_create(&t, &at, idle, NULL); }
        else { pid_t p = fork(); if (p == 0) { for (;;) pause(); } if (p < 0) err = errno; }
        if (err) { printf("failed at %ld: %s\n", n - 1, strerror(err)); fflush(stdout); for (;;) pause(); }
        if (next < argc && n == atol(argv[next])) { printf("at %ld\n", n); fflush(stdout); sleep(hold); next++; }
    }
    printf("done %ld\n", target); fflush(stdout);
    for (;;) pause();
}
