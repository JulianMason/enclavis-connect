#include <errno.h>
#include <inttypes.h>
#include <libproc.h>
#include <stdio.h>
#include <stdlib.h>

int main(int argc, char **argv) {
    for (int index = 1; index < argc; index += 1) {
        char *end = NULL;
        long parsed = strtol(argv[index], &end, 10);
        if (end == argv[index] || *end != '\0' || parsed <= 0) {
            fprintf(stderr, "invalid pid: %s\n", argv[index]);
            return 2;
        }
        struct proc_bsdinfo info;
        int result = proc_pidinfo((int) parsed, PROC_PIDTBSDINFO, 0, &info, sizeof(info));
        if (result != (int) sizeof(info)) {
            fprintf(stderr, "proc_pidinfo(%ld) failed: errno=%d\n", parsed, errno);
            return 1;
        }
        uint64_t identity = ((uint64_t) info.pbi_start_tvsec * 1000000ULL) + (uint64_t) info.pbi_start_tvusec;
        if (identity == 0) return 1;
        printf("{\"pid\":%ld,\"process_start_identity\":%" PRIu64 "}\n", parsed, identity);
    }
    return 0;
}
