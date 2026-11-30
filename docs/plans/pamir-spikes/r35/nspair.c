/* Spike 35: the stand-in for pamird making a pod's namespace pair. One
 * clone(CLONE_NEWUSER | CLONE_NEWNET); the parent writes the child's uid and
 * gid maps (no sleep: the child waits on a pipe); the child, root in its new
 * user namespace and so holding CAP_NET_ADMIN over the network namespace it
 * owns, brings loopback up; the parent pins both at <dir>/user and <dir>/net
 * (bind mounts of /proc/<child>/ns/*) and lets the child go.
 *   nspair <dir> <inside:outside:count>[,<inside:outside:count>...]
 *   nspair --remove <dir>      unmount and remove the pins */
#define _GNU_SOURCE
#include <fcntl.h>
#include <net/if.h>
#include <sched.h>
#include <signal.h>
#include <stdio.h>
#include <sys/prctl.h>
#include <signal.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/mount.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>
static int p1[2], p2[2];
static double now(void) { struct timespec t; clock_gettime(CLOCK_MONOTONIC, &t); return t.tv_sec * 1e3 + t.tv_nsec / 1e6; }
static pid_t ppid0;
static int child(void *a) {
    char c; (void)a;
    /* Die with the parent, and hold no write end of its pipe, so a killed
     * stand-in never leaves the unpinned pair alive in an orphan. */
    if (!getenv("NSPAIR_NOFIX")) { prctl(PR_SET_PDEATHSIG, SIGKILL); close(p1[1]); close(p2[0]); if (getppid() != ppid0) _exit(1); }
    if (read(p1[0], &c, 1) != 1) _exit(1);            /* the maps are written */
    int s = socket(AF_INET, SOCK_DGRAM, 0); struct ifreq r; memset(&r, 0, sizeof r); strcpy(r.ifr_name, "lo");
    ioctl(s, SIOCGIFFLAGS, &r); r.ifr_flags |= IFF_UP; int ok = ioctl(s, SIOCSIFFLAGS, &r) == 0;
    c = ok ? 'y' : 'n'; write(p2[1], &c, 1);
    read(p1[0], &c, 1);                                /* pinned: go */
    _exit(0);
}
static void wmap(pid_t pid, const char *f, const char *spec) {
    char path[64], buf[4096] = ""; snprintf(path, sizeof path, "/proc/%d/%s", pid, f);
    char *s = strdup(spec), *tok, *save;
    for (tok = strtok_r(s, ",", &save); tok; tok = strtok_r(NULL, ",", &save)) {
        unsigned a, b, n; sscanf(tok, "%u:%u:%u", &a, &b, &n); char l[64]; snprintf(l, sizeof l, "%u %u %u\n", a, b, n); strcat(buf, l);
    }
    int fd = open(path, O_WRONLY); if (fd < 0 || write(fd, buf, strlen(buf)) < 0) { perror(path); exit(1); } close(fd);
}
static void pin(pid_t pid, const char *dir, const char *ns) {
    char src[64], dst[512]; snprintf(src, sizeof src, "/proc/%d/ns/%s", pid, ns); snprintf(dst, sizeof dst, "%s/%s", dir, ns);
    int fd = open(dst, O_CREAT | O_RDONLY, 0644); if (fd >= 0) close(fd);
    if (mount(src, dst, NULL, MS_BIND, NULL)) { perror(dst); exit(1); }
}
int main(int argc, char **argv) {
    if (argc == 3 && !strcmp(argv[1], "--remove")) {
        char p[512]; int bad = 0;
        for (int i = 0; i < 2; i++) { snprintf(p, sizeof p, "%s/%s", argv[2], i ? "net" : "user"); if (umount2(p, MNT_DETACH)) bad = 1; unlink(p); }
        rmdir(argv[2]); return bad;
    }
    double t0 = now();
    mkdir(argv[1], 0755);
    pipe(p1); pipe(p2); ppid0 = getpid();
    static char stack[1 << 16];
    pid_t pid = clone(child, stack + sizeof stack, CLONE_NEWUSER | CLONE_NEWNET | SIGCHLD, NULL);
    if (pid < 0) { perror("clone"); return 1; }
    if (getenv("NSPAIR_HANG") && !strcmp(getenv("NSPAIR_HANG"), "clone")) pause();   /* spike: killed after the clone */
    wmap(pid, "uid_map", argv[2]); wmap(pid, "gid_map", argv[2]);
    char c = 'g'; write(p1[1], &c, 1); read(p2[0], &c, 1);
    pin(pid, argv[1], "user"); pin(pid, argv[1], "net");
    if (getenv("NSPAIR_HANG") && !strcmp(getenv("NSPAIR_HANG"), "pinned")) pause();  /* spike: killed after pinning */
    write(p1[1], &c, 1); waitpid(pid, NULL, 0);
    printf("pair pinned at %s/{user,net} in %.2f ms (loopback up: %s)\n", argv[1], now() - t0, c == 'y' ? "yes" : "no");
    return 0;
}
