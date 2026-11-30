#!/usr/bin/env python3
"""Runs a command in a pseudo terminal (a real TTY for the installer's questions) and answers it.

  pty-run.py [--cols N] [--rows N] [--timeout S] [--out FILE] [--early TEXT] STEP ... -- cmd [args ...]

A STEP is "expect=<regex>" (wait until the output so far matches, from where the previous expect matched) or
"send=<text>" (type it; \\n = Enter) or "sleep=<seconds>" (keep reading meanwhile). --early TEXT is typed right after the start, before any question (typeahead, as
someone pressing Enter while the installer still works). The whole raw output goes to --out (default: stdout); the exit
status is the command's. Only for deploy/test-progress.sh.
"""
import os, pty, re, select, sys, time, fcntl, termios, struct


def main():
    a = sys.argv[1:]
    cols, rows, timeout, out, early, steps = 80, 40, 30.0, None, None, []
    while a and a[0] != "--":
        x = a.pop(0)
        if x == "--cols": cols = int(a.pop(0))
        elif x == "--rows": rows = int(a.pop(0))
        elif x == "--timeout": timeout = float(a.pop(0))
        elif x == "--out": out = a.pop(0)
        elif x == "--early": early = a.pop(0).encode().decode("unicode_escape")
        elif x.startswith("expect="): steps.append(("expect", x[7:]))
        elif x.startswith("send="): steps.append(("send", x[5:].encode().decode("unicode_escape")))
        elif x.startswith("sleep="): steps.append(("sleep", float(x[6:])))
        else: sys.exit("unknown argument: " + x)
    cmd = a[1:]
    pid, fd = pty.fork()
    if pid == 0:
        os.execvp(cmd[0], cmd)
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))
    buf, pos, deadline = b"", 0, time.time() + timeout

    def pump(t):
        nonlocal buf
        r, _, _ = select.select([fd], [], [], t)
        if not r: return True
        try: d = os.read(fd, 65536)
        except OSError: return False
        if not d: return False
        buf += d
        return True

    if early:
        time.sleep(0.05)
        os.write(fd, early.encode())
    alive = True
    for kind, val in steps:
        if kind == "sleep":
            end = time.time() + val
            while alive and time.time() < end: alive = pump(0.05)
            continue
        if kind == "send":
            time.sleep(0.15)
            os.write(fd, val.encode())
            continue
        rx = re.compile(val.encode(), re.S)
        while True:
            m = rx.search(buf, pos)
            if m: pos = m.end(); break
            if not alive or time.time() > deadline:
                sys.stderr.write("pty-run: timeout waiting for %r\n" % val)
                os.kill(pid, 9)
                break
            alive = pump(0.1)
    st = None
    while alive and time.time() < deadline:
        alive = pump(0.2)
        p, s = os.waitpid(pid, os.WNOHANG)
        if p:
            st = s
            while pump(0.1): pass
            break
    if st is None:
        if time.time() >= deadline: os.kill(pid, 9)
        _, st = os.waitpid(pid, 0)
    (open(out, "wb") if out else sys.stdout.buffer).write(buf)
    sys.exit(os.waitstatus_to_exitcode(st) if hasattr(os, "waitstatus_to_exitcode") else st >> 8)


main()
