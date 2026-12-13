"""External AI planner for SafeBeat: sends one proposal per cycle on port 5001.

Usage: python planner.py [--delay-ms N] [--exit-after-ms N]
  --delay-ms N       S3: wait N ms before each proposal (slow AI)
  --exit-after-ms N  S4: close the link and exit after N ms (AI killed)
"""
import argparse
import json
import socket
import time


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--host", default="0.0.0.0")
    ap.add_argument("--port", type=int, default=5001)
    ap.add_argument("--vx", type=float, default=0.15)
    ap.add_argument("--vy", type=float, default=0.0)
    ap.add_argument("--period-ms", type=float, default=10.0)
    ap.add_argument("--delay-ms", type=float, default=0.0)
    ap.add_argument("--exit-after-ms", type=float, default=0.0)
    args = ap.parse_args()

    srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    srv.bind((args.host, args.port))
    srv.listen(1)
    print("planner waiting on port", args.port, flush=True)
    conn, peer = srv.accept()
    conn.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
    print("supervisor connected from", peer[0], flush=True)

    period = args.period_ms / 1000.0
    start = time.perf_counter()
    due = start
    seq = 0
    try:
        while True:
            if args.exit_after_ms and (time.perf_counter() - start) * 1000.0 >= args.exit_after_ms:
                print("exit-after reached, closing", flush=True)
                break
            if args.delay_ms:
                time.sleep(args.delay_ms / 1000.0)
            else:
                due += period
                wait = due - time.perf_counter()
                if wait > 0:
                    time.sleep(wait)
            msg = {"type": "proposal", "seq": seq, "vx": args.vx, "vy": args.vy}
            conn.sendall((json.dumps(msg, separators=(",", ":")) + "\n").encode())
            seq += 1
    except (BrokenPipeError, ConnectionError):
        print("supervisor disconnected", flush=True)
    finally:
        conn.close()
        srv.close()
        print("planner exit, proposals sent:", seq, flush=True)


if __name__ == "__main__":
    main()
