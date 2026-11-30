/* Spike 29: the pamird stand-in's project quota on a snapshot's writable
 * layer.
 *   pquota set <dir>... --id N --limit BYTES --mnt MOUNTPOINT
 *       give each dir project id N with the inherit flag (FS_IOC_FSSETXATTR),
 *       then a hard block limit for project N (quotactl_fd Q_SETQUOTA PRJQUOTA)
 *   pquota get <dir> --mnt MOUNTPOINT    the dir's project id, and its usage/limit
 *   pquota clear --id N --mnt MOUNTPOINT  the limit set back to none
 *   pquota getid --id N --mnt MOUNTPOINT  a project's usage and limit
 * Each call's result (or errno) is printed, with its time. */
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <linux/fs.h>
#include <linux/quota.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/syscall.h>
#include <time.h>
#include <unistd.h>
#ifndef SYS_quotactl_fd
#define SYS_quotactl_fd 443
#endif
static double now(void) { struct timespec t; clock_gettime(CLOCK_MONOTONIC, &t); return t.tv_sec * 1e3 + t.tv_nsec / 1e6; }
static int qfd(const char *mnt) { int fd = open(mnt, O_RDONLY | O_DIRECTORY); if (fd < 0) { printf("open %s: %s\n", mnt, strerror(errno)); exit(1); } return fd; }
static int setlimit(const char *mnt, unsigned id, unsigned long long bytes) {
    struct if_dqblk q; memset(&q, 0, sizeof q);
    q.dqb_bhardlimit = bytes / 1024; q.dqb_bsoftlimit = bytes / 1024; /* in 1 KiB blocks */
    q.dqb_valid = QIF_BLIMITS;
    int fd = qfd(mnt); double t = now();
    long r = syscall(SYS_quotactl_fd, fd, QCMD(Q_SETQUOTA, PRJQUOTA), id, &q);
    printf("  quotactl_fd(Q_SETQUOTA, PRJQUOTA, id %u, %llu bytes) -> %s (%.2f ms)\n", id, bytes, r ? strerror(errno) : "ok", now() - t);
    close(fd); return r ? 1 : 0;
}
int main(int argc, char **argv) {
    unsigned id = 0; unsigned long long limit = 0; const char *mnt = 0; const char *dirs[16]; int nd = 0;
    for (int i = 2; i < argc; i++) {
        if (!strcmp(argv[i], "--id")) id = atoi(argv[++i]);
        else if (!strcmp(argv[i], "--limit")) limit = strtoull(argv[++i], 0, 10);
        else if (!strcmp(argv[i], "--mnt")) mnt = argv[++i];
        else dirs[nd++] = argv[i];
    }
    if (!strcmp(argv[1], "set")) {
        double t0 = now(); int bad = 0;
        for (int i = 0; i < nd; i++) {
            int fd = open(dirs[i], O_RDONLY | O_DIRECTORY);
            if (fd < 0) { printf("  open %s: %s\n", dirs[i], strerror(errno)); bad = 1; continue; }
            struct fsxattr x; double t = now();
            if (ioctl(fd, FS_IOC_FSGETXATTR, &x)) { printf("  FS_IOC_FSGETXATTR %s -> %s\n", dirs[i], strerror(errno)); bad = 1; close(fd); continue; }
            x.fsx_projid = id; x.fsx_xflags |= FS_XFLAG_PROJINHERIT;
            int r = ioctl(fd, FS_IOC_FSSETXATTR, &x);
            printf("  FS_IOC_FSSETXATTR %s projid %u +PROJINHERIT -> %s (%.2f ms)\n", dirs[i], id, r ? strerror(errno) : "ok", now() - t);
            if (r) bad = 1;
            close(fd);
        }
        if (mnt && limit) bad |= setlimit(mnt, id, limit);
        printf("  set: %.2f ms\n", now() - t0);
        return bad;
    }
    if (!strcmp(argv[1], "clear")) return setlimit(mnt, id, 0);
    if (!strcmp(argv[1], "getid")) {
        struct if_dqblk q; int m = qfd(mnt);
        long r = syscall(SYS_quotactl_fd, m, QCMD(Q_GETQUOTA, PRJQUOTA), id, &q);
        if (r) printf("project %u: Q_GETQUOTA -> %s\n", id, strerror(errno));
        else printf("project %u: %llu bytes used, %llu inodes, hard limit %llu KiB\n", id, (unsigned long long)q.dqb_curspace, (unsigned long long)q.dqb_curinodes, (unsigned long long)q.dqb_bhardlimit);
        return 0;
    }
    if (!strcmp(argv[1], "get")) {
        int fd = open(dirs[0], O_RDONLY | O_DIRECTORY); struct fsxattr x;
        if (fd < 0 || ioctl(fd, FS_IOC_FSGETXATTR, &x)) { printf("  get %s: %s\n", dirs[0], strerror(errno)); return 1; }
        printf("  %s: projid %u, inherit %s\n", dirs[0], x.fsx_projid, (x.fsx_xflags & FS_XFLAG_PROJINHERIT) ? "yes" : "no");
        if (mnt) {
            struct if_dqblk q; int m = qfd(mnt);
            long r = syscall(SYS_quotactl_fd, m, QCMD(Q_GETQUOTA, PRJQUOTA), x.fsx_projid, &q);
            if (r) printf("  Q_GETQUOTA -> %s\n", strerror(errno));
            else printf("  project %u: %llu bytes used, hard limit %llu KiB\n", x.fsx_projid, (unsigned long long)q.dqb_curspace, (unsigned long long)q.dqb_bhardlimit);
        }
        return 0;
    }
    fprintf(stderr, "usage: pquota set|get|clear ...\n"); return 2;
}
