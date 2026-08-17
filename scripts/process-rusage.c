#include <errno.h>
#include <inttypes.h>
#include <libproc.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/resource.h>

int main(int argc, char **argv) {
    for (int index = 1; index < argc; index += 1) {
        char *end = NULL;
        long parsed = strtol(argv[index], &end, 10);
        if (end == argv[index] || *end != '\0' || parsed <= 0) {
            fprintf(stderr, "invalid pid: %s\n", argv[index]);
            return 2;
        }

        struct rusage_info_v3 usage;
        int result = proc_pid_rusage((int) parsed, RUSAGE_INFO_V3, (rusage_info_t *) &usage);
        if (result != 0) {
            fprintf(stderr, "proc_pid_rusage(%ld) failed: errno=%d\n", parsed, errno);
            return 1;
        }
        struct proc_bsdinfo info;
        int identity_result = proc_pidinfo((int) parsed, PROC_PIDTBSDINFO, 0, &info, sizeof(info));
        if (identity_result != (int) sizeof(info)) {
            fprintf(stderr, "proc_pidinfo(%ld) failed: errno=%d\n", parsed, errno);
            return 1;
        }
        uint64_t process_start_identity = ((uint64_t) info.pbi_start_tvsec * 1000000ULL) + (uint64_t) info.pbi_start_tvusec;
        if (process_start_identity == 0) return 1;
        printf("{\"pid\":%ld,\"process_start_identity\":%" PRIu64 ",\"phys_footprint_bytes\":%llu,\"disk_read_bytes\":%llu,\"disk_write_bytes\":%llu}\n",
            parsed,
            process_start_identity,
            (unsigned long long) usage.ri_phys_footprint,
            (unsigned long long) usage.ri_diskio_bytesread,
            (unsigned long long) usage.ri_diskio_byteswritten);
    }
    return 0;
}
