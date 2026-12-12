#include <stdio.h>
#include <string.h>
#include <stdlib.h>
#include <unistd.h>
#include <math.h>
#include <arpa/inet.h>
#include <sys/socket.h>

#define V_MAX      0.20
#define AGE_MAX_MS 50
#define DT         0.01
#define HORIZON    6
#define KO_X_MIN 0.30
#define KO_X_MAX 0.50
#define KO_Y_MIN 0.20
#define KO_Y_MAX 0.40

static int in_keepout(double x, double y) {
    return x >= KO_X_MIN && x <= KO_X_MAX && y >= KO_Y_MIN && y <= KO_Y_MAX;
}

/* Safe command for a proposed (vx,vy). Returns 0 ok, 1 clamped, 2 keep-out stop. */
static int check(double x, double y, double vx, double vy,
                 double *ovx, double *ovy) {
    int k, v = 0;
    double sp = sqrt(vx * vx + vy * vy), s;
    if (sp > V_MAX) { s = V_MAX / sp; vx *= s; vy *= s; v = 1; }
    for (k = 1; k <= HORIZON; k++)
        if (in_keepout(x + vx * DT * k, y + vy * DT * k)) {
            *ovx = 0; *ovy = 0; return 2;
        }
    *ovx = vx; *ovy = vy;
    return v;
}

/* Reads a number after "key": in a JSON line. Returns 1 if found. */
static int getnum(const char *line, const char *key, double *out) {
    char pat[32];
    const char *p;
    snprintf(pat, sizeof pat, "\"%s\":", key);
    p = strstr(line, pat);
    if (!p) return 0;
    *out = atof(p + strlen(pat));
    return 1;
}

int main(void) {
    int s = socket(AF_INET, SOCK_STREAM, 0);
    struct sockaddr_in a;
    char buf[1024], line[1024], out[128];
    int n, len = 0, i, lines = 0, verdict;
    double x, y, ovx, ovy;

    memset(&a, 0, sizeof a);
    a.sin_family = AF_INET;
    a.sin_port = htons(5000);
    inet_pton(AF_INET, "192.168.40.1", &a.sin_addr);
    if (s < 0 || connect(s, (struct sockaddr *)&a, sizeof a) < 0) {
        perror("connect");
        return 1;
    }
    printf("supervisor connected, waiting for telemetry\n");

    while ((n = read(s, buf, sizeof buf)) > 0) {
        for (i = 0; i < n; i++) {
            if (buf[i] != '\n') {
                if (len < (int)sizeof line - 1) line[len++] = buf[i];
                continue;
            }
            line[len] = 0; len = 0;
            if (!strstr(line, "\"telemetry\"")) continue;
            if (!getnum(line, "arm_x", &x) || !getnum(line, "arm_y", &y)) continue;
            /* demo proposal: move right at 0.5 (too fast on purpose) */
            verdict = check(x, y, 0.5, 0.0, &ovx, &ovy);
            snprintf(out, sizeof out,
                     "{\"type\":\"approved_command\",\"vx\":%.3f,\"vy\":%.3f}\n",
                     ovx, ovy);
            write(s, out, strlen(out));
            printf("arm=(%.2f,%.2f) verdict=%d sent vx=%.3f vy=%.3f\n",
                   x, y, verdict, ovx, ovy);
            lines++;
        }
    }
    printf("done, %d telemetry lines handled\n", lines);
    close(s);
    return 0;
}