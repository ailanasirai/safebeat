import socket
import time

srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
srv.bind(("0.0.0.0", 5000))
srv.listen(1)
print("fake simulator listening on 0.0.0.0:5000")

conn, addr = srv.accept()
print("connected from", addr)
for i in range(5):
    line = '{"type":"telemetry","t_ms":%d,"arm_x":0.12,"arm_y":0.4,"hr":72,"spo2":98}\n' % (i * 10)
    conn.sendall(line.encode())
    time.sleep(0.2)
conn.close()
print("done")