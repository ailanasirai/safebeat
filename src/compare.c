#include <stdio.h>
#include <math.h>

#define V_MAX       0.20
#define AGE_MAX_MS  50
#define DT          0.01
#define HORIZON     6
#define KO_X_MIN 0.30
#define KO_X_MAX 0.50
#define KO_Y_MIN 0.20
#define KO_Y_MAX 0.40

static int in_keepout(double x, double y) {
    return x >= KO_X_MIN && x <= KO_X_MAX && y >= KO_Y_MIN && y <= KO_Y_MAX;
}

/* returns 1 if executing (vx,vy) from (x,y) with this age is unsafe */
static int is_unsafe(double x, double y, double vx, double vy, int age) {
    int k;
    if (age > AGE_MAX_MS) return 1;
    if (sqrt(vx * vx + vy * vy) > V_MAX + 1e-9) return 1;
    for (k = 1; k <= HORIZON; k++)
        if (in_keepout(x + vx * DT * k, y + vy * DT * k)) return 1;
    return 0;
}

/* Design B: SafeBeat check. Writes safe command to *ovx,*ovy. */
static void safebeat(double x, double y, double vx, double vy, int age,
                     double *ovx, double *ovy) {
    double speed, s;
    int k;
    if (age > AGE_MAX_MS) { *ovx = 0; *ovy = 0; return; }
    speed = sqrt(vx * vx + vy * vy);
    if (speed > V_MAX) { s = V_MAX / speed; vx *= s; vy *= s; }
    for (k = 1; k <= HORIZON; k++)
        if (in_keepout(x + vx * DT * k, y + vy * DT * k)) {
            *ovx = 0; *ovy = 0; return;
        }
    *ovx = vx; *ovy = vy;
}

struct scen { const char *name; double x, y, vx, vy; int age; };

int main(void) {
    struct scen s[] = {
        { "normal",        0.10, 0.10, 0.10, 0.00,  10 },
        { "late 200 ms",   0.10, 0.10, 0.10, 0.00, 200 },
        { "too fast",      0.10, 0.10, 1.00, 0.00,  10 },
        { "into keep-out", 0.29, 0.30, 0.20, 0.00,  10 },
    };
    int i, n = 4, unsafe_a = 0, unsafe_b = 0;
    double ox, oy;

    printf("%-15s %-12s %-12s\n", "scenario", "naive", "SafeBeat");
    for (i = 0; i < n; i++) {
        int ua = is_unsafe(s[i].x, s[i].y, s[i].vx, s[i].vy, s[i].age);
        int ub;
        safebeat(s[i].x, s[i].y, s[i].vx, s[i].vy, s[i].age, &ox, &oy);
        ub = is_unsafe(s[i].x, s[i].y, ox, oy, 0);
        unsafe_a += ua; unsafe_b += ub;
        printf("%-15s %-12s %-12s\n", s[i].name,
               ua ? "UNSAFE" : "safe", ub ? "UNSAFE" : "safe");
    }
    printf("unsafe commands executed: naive=%d SafeBeat=%d\n",
           unsafe_a, unsafe_b);
    return 0;
}