#include <stdio.h>
#include <stdint.h>
#include <time.h>
#include <sys/neutrino.h>
#include <sys/syspage.h>

#define PERIOD_NS 10000000L   /* 10 ms control cycle */
#define CYCLES 500            /* about 5 seconds */

static int64_t to_ns(struct timespec t) {
    return (int64_t)t.tv_sec * 1000000000LL + t.tv_nsec;
}

int main(void) {
    struct timespec next, now;
    int64_t lat, max_lat = 0, sum = 0;
    int i;
    struct _clockperiod cp;

    /* ask QNX for a finer system tick (100 us) */
    cp.nsec = 100000;
    cp.fract = 0;
    if (ClockPeriod(CLOCK_REALTIME, &cp, NULL, 0) == -1) {
        perror("ClockPeriod");
    }

    clock_gettime(CLOCK_MONOTONIC, &next);

    for (i = 0; i < CYCLES; i++) {
        next.tv_nsec += PERIOD_NS;
        if (next.tv_nsec >= 1000000000L) {
            next.tv_nsec -= 1000000000L;
            next.tv_sec += 1;
        }
        clock_nanosleep(CLOCK_MONOTONIC, TIMER_ABSTIME, &next, NULL);
        clock_gettime(CLOCK_MONOTONIC, &now);

        lat = to_ns(now) - to_ns(next);   /* how late we woke up */
        sum += lat;
        if (lat > max_lat) max_lat = lat;
    }

    printf("SafeBeat supervisor loop: %d cycles of 10 ms\n", CYCLES);
    printf("avg wake-up latency: %lld us\n", (long long)(sum / CYCLES / 1000));
    printf("max wake-up latency: %lld us\n", (long long)(max_lat / 1000));
    return 0;
}