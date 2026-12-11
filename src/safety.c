#include <stdio.h>
#include <math.h>

/* Initial parameters, tuned later and reported as measured */
#define V_MAX       0.20   /* max speed, units/s */
#define AGE_MAX_MS  50     /* AI command validity window */
#define DT          0.01   /* 10 ms control period */
#define HORIZON     6      /* cycles checked ahead */

/* keep-out zone (the patient area) */
#define KO_X_MIN 0.30
#define KO_X_MAX 0.50
#define KO_Y_MIN 0.20
#define KO_Y_MAX 0.40

typedef enum { OK, CLAMPED, STOP_LATE, STOP_KEEPOUT } verdict_t;

static const char *names[] = { "OK", "CLAMPED", "STOP_LATE", "STOP_KEEPOUT" };

static int in_keepout(double x, double y) {
    return x >= KO_X_MIN && x <= KO_X_MAX && y >= KO_Y_MIN && y <= KO_Y_MAX;
}

/* Checks one AI command. Writes the safe command to *ovx, *ovy. */
static verdict_t check(double x, double y, double vx, double vy,
                       int age_ms, double *ovx, double *ovy) {
    verdict_t v = OK;
    double speed, scale;
    int k;

    /* R1: late command -> stop */
    if (age_ms > AGE_MAX_MS) { *ovx = 0; *ovy = 0; return STOP_LATE; }

    /* R2: unsafe speed -> clamp */
    speed = sqrt(vx * vx + vy * vy);
    if (speed > V_MAX) {
        scale = V_MAX / speed;
        vx *= scale; vy *= scale;
        v = CLAMPED;
    }

    /* R3: path enters keep-out zone within the horizon -> stop */
    for (k = 1; k <= HORIZON; k++) {
        if (in_keepout(x + vx * DT * k, y + vy * DT * k)) {
            *ovx = 0; *ovy = 0; return STOP_KEEPOUT;
        }
    }

    *ovx = vx; *ovy = vy;
    return v;
}

static int fails = 0;

static void test(const char *name, double x, double y, double vx, double vy,
                 int age, verdict_t expect) {
    double ox, oy;
    verdict_t got = check(x, y, vx, vy, age, &ox, &oy);
    printf("%-22s expect %-13s got %-13s out=(%.3f,%.3f) %s\n",
           name, names[expect], names[got], ox, oy,
           got == expect ? "PASS" : "FAIL");
    if (got != expect) fails++;
}

int main(void) {
    test("normal",        0.10, 0.10,  0.10, 0.00, 10,  OK);
    test("late (200 ms)", 0.10, 0.10,  0.10, 0.00, 200, STOP_LATE);
    test("too fast",      0.10, 0.10,  1.00, 0.00, 10,  CLAMPED);
    test("into keep-out", 0.29, 0.30,  0.20, 0.00, 10,  STOP_KEEPOUT);
    printf("%s\n", fails == 0 ? "ALL TESTS PASSED" : "SOME TESTS FAILED");
    return fails;
}