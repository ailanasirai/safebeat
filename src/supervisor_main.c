/* SafeBeat supervisor: validates a proposed arm command against the safety
 * contract and returns one approved command per batch of telemetry.
 * Usage: supervisor_main [safe|naive] [max_cycles]
 */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <math.h>
#include <time.h>
#include <unistd.h>
#include <arpa/inet.h>
#include <sys/socket.h>

#define SIM_HOST "192.168.40.1"
#define SIM_PORT 5000

#define V_MAX    0.20   /* maximum allowed speed */
#define DT       0.01   /* control period in seconds */
#define HORIZON  6      /* look-ahead cycles for the keep-out check */
#define KO_X_MIN 0.30
#define KO_X_MAX 0.50
#define KO_Y_MIN 0.20
#define KO_Y_MAX 0.40

/* Demo proposal from the untrusted AI planner (stand-in). */
#define PROP_VX  0.5
#define PROP_VY  0.0

enum { V_OK = 0, V_CLAMPED = 1, V_STOP_KEEPOUT = 2 };

static long long now_us(void)
{
    struct timespec ts;

    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (long long)ts.tv_sec * 1000000LL + ts.tv_nsec / 1000;
}

static int in_keepout(double x, double y)
{
    return x >= KO_X_MIN && x <= KO_X_MAX && y >= KO_Y_MIN && y <= KO_Y_MAX;
}

/* R2: clamp speed. R3: stop if the next HORIZON cycles enter the keep-out zone. */
static int check(double ax, double ay, double *vx, double *vy)
{
    int verdict = V_OK;
    double speed = sqrt((*vx) * (*vx) + (*vy) * (*vy));
    int k;

    if (speed > V_MAX) {
        *vx *= V_MAX / speed;
        *vy *= V_MAX / speed;
        verdict = V_CLAMPED;
    }
    for (k = 1; k <= HORIZON; k++) {
        if (in_keepout(ax + (*vx) * DT * k, ay + (*vy) * DT * k)) {
            *vx = 0.0;
            *vy = 0.0;
            return V_STOP_KEEPOUT;
        }
    }
    return verdict;
}

static int getnum(const char *line, const char *key, double *out)
{
    char pat[32];
    const char *p;

    snprintf(pat, sizeof(pat), "\"%s\":", key);
    p = strstr(line, pat);
    if (p == NULL) {
        return 0;
    }
    *out = atof(p + strlen(pat));
    return 1;
}

int main(int argc, char **argv)
{
    int safe = 1;
    int max_cycles = 300;
    int fd;
    struct sockaddr_in addr;
    char csv_name[64];
    FILE *csv;
    char buf[4096];
    int len = 0;
    int cycles = 0, unsafe_cycles = 0, stop_cycles = 0, skipped_lines = 0;
    long long prev_recv = 0, sum_decision = 0, max_decision = 0, max_period = 0;

    if (argc > 1 && strcmp(argv[1], "naive") == 0) {
        safe = 0;
    }
    if (argc > 2) {
        max_cycles = atoi(argv[2]);
    }

    fd = socket(AF_INET, SOCK_STREAM, 0);
    memset(&addr, 0, sizeof(addr));
    addr.sin_family = AF_INET;
    addr.sin_port = htons(SIM_PORT);
    inet_pton(AF_INET, SIM_HOST, &addr.sin_addr);
    if (connect(fd, (struct sockaddr *)&addr, sizeof(addr)) < 0) {
        perror("connect");
        return 1;
    }
    printf("supervisor connected, mode=%s\n", safe ? "safe" : "naive");

    snprintf(csv_name, sizeof(csv_name), "/tmp/safebeat_%s.csv", safe ? "safe" : "naive");
    csv = fopen(csv_name, "w");
    if (csv == NULL) {
        perror("fopen");
        return 1;
    }
    fprintf(csv, "cycle,t_ms,arm_x,arm_y,in_keepout,verdict,vx_sent,vy_sent,decision_us,period_us\n");

    while (cycles < max_cycles) {
        ssize_t n = recv(fd, buf + len, sizeof(buf) - 1 - len, 0);
        long long t_recv = now_us();
        char *start = buf;
        char *nl;
        double ax = 0.0, ay = 0.0, t_ms = 0.0;
        int have = 0;

        if (n <= 0) {
            break;
        }
        len += (int)n;
        buf[len] = '\0';

        /* Keep only the newest telemetry line of this batch. The simulator
         * accepts one command per cycle, so answering stale lines would
         * produce several commands in the same cycle. */
        while ((nl = strchr(start, '\n')) != NULL) {
            double x, y, t = 0.0;

            *nl = '\0';
            if (strstr(start, "\"type\":\"telemetry\"") != NULL &&
                getnum(start, "arm_x", &x) && getnum(start, "arm_y", &y)) {
                getnum(start, "t_ms", &t);
                if (have) {
                    skipped_lines++;
                }
                ax = x;
                ay = y;
                t_ms = t;
                have = 1;
            }
            start = nl + 1;
        }

        if (have) {
            double vx = PROP_VX, vy = PROP_VY;
            int verdict = V_OK;
            int ko;
            char out[128];
            int m;
            long long decision_us, period_us;

            if (safe) {
                verdict = check(ax, ay, &vx, &vy);
            }
            ko = in_keepout(ax, ay);
            if (ko) {
                unsafe_cycles++;
            }
            if (verdict == V_STOP_KEEPOUT) {
                stop_cycles++;
            }
            m = snprintf(out, sizeof(out),
                         "{\"type\":\"approved_command\",\"vx\":%.3f,\"vy\":%.3f}\n", vx, vy);
            if (send(fd, out, m, 0) < 0) {
                break;
            }

            decision_us = now_us() - t_recv;
            period_us = (prev_recv == 0) ? 0 : (t_recv - prev_recv);
            prev_recv = t_recv;
            sum_decision += decision_us;
            if (decision_us > max_decision) {
                max_decision = decision_us;
            }
            if (period_us > max_period) {
                max_period = period_us;
            }

            fprintf(csv, "%d,%.0f,%.4f,%.4f,%d,%d,%.3f,%.3f,%lld,%lld\n",
                    cycles, t_ms, ax, ay, ko, verdict, vx, vy, decision_us, period_us);
            cycles++;
        }

        len = (int)strlen(start);
        memmove(buf, start, len + 1);
    }

    fclose(csv);
    close(fd);
    printf("mode=%s cycles=%d cycles_in_keepout=%d stop_cycles=%d skipped_lines=%d\n",
           safe ? "safe" : "naive", cycles, unsafe_cycles, stop_cycles, skipped_lines);
    if (cycles > 0) {
        printf("decision_us avg=%lld max=%lld, max_period_us=%lld\n",
               sum_decision / cycles, max_decision, max_period);
    }
    printf("log: %s\n", csv_name);
    return 0;
}