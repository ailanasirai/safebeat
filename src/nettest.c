#include <stdio.h>
#include <string.h>
#include <unistd.h>
#include <arpa/inet.h>
#include <sys/socket.h>

int main(void) {
    int s = socket(AF_INET, SOCK_STREAM, 0);
    struct sockaddr_in a;
    char buf[512];
    int n, lines = 0;

    memset(&a, 0, sizeof a);
    a.sin_family = AF_INET;
    a.sin_port = htons(5000);
    inet_pton(AF_INET, "192.168.40.1", &a.sin_addr);

    if (s < 0 || connect(s, (struct sockaddr *)&a, sizeof a) < 0) {
        perror("connect");
        return 1;
    }
    printf("connected to simulator on port 5000\n");
    while (lines < 5 && (n = read(s, buf, sizeof buf - 1)) > 0) {
        buf[n] = 0;
        printf("%s", buf);
        lines++;
    }
    close(s);
    return 0;
}