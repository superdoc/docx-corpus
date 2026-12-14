"""Serves requests from worker processes forked off one parent, so every worker shares, copy on
write, whatever the parent loaded before serving, such as the language models.

The parent listens on a Unix socket and forks a worker for each connection it accepts. The
worker first sends its process ID and the parent's hello, then answers each line it reads, a
file path, with one JSON line. It exits when the connection closes. Killing a worker leaves the
parent and the other workers running. The parent prints its initialized signal and the hello to
stdout once it listens, and exits when its stdin closes.

Its models may have been loaded by threads that sit idle afterwards. The workers never use
those threads, so forking with them is safe, and Python's warning about it is turned off.
"""

import gc
import json
import os
import selectors
import signal
import socket
import sys
import traceback
import warnings
from collections.abc import Callable
from typing import Any, BinaryIO, NoReturn

Handler = Callable[[str], dict[str, Any]]


def send(stream: BinaryIO, value: dict[str, Any]) -> None:
    stream.write(json.dumps(value).encode() + b"\n")
    stream.flush()


def work(
    listener: socket.socket, conn: socket.socket, hello: dict[str, Any], handle: Handler
) -> NoReturn:
    status = 1
    try:
        listener.close()
        signal.signal(signal.SIGCHLD, signal.SIG_DFL)
        os.dup2(os.open(os.devnull, os.O_RDONLY), 0)
        os.dup2(2, 1)
        with conn.makefile("rb") as requests, conn.makefile("wb") as answers:
            send(answers, {"pid": os.getpid(), **hello})
            for line in requests:
                path = line.decode().strip()
                if path:
                    send(answers, handle(path))
        status = 0
    except Exception:
        traceback.print_exc()
    finally:
        os._exit(status)


def serve(socket_path: str, hello: dict[str, Any], handle: Handler) -> None:
    warnings.filterwarnings(
        "ignore", r".*use of fork\(\) may lead to deadlocks", DeprecationWarning
    )
    signal.signal(signal.SIGCHLD, signal.SIG_IGN)
    listener = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    listener.bind(socket_path)
    listener.listen(128)
    gc.freeze()
    print(json.dumps({"initialized": True, **hello}), flush=True)

    with selectors.DefaultSelector() as events:
        events.register(listener, selectors.EVENT_READ)
        events.register(sys.stdin, selectors.EVENT_READ)
        while True:
            for key, _ in events.select():
                if key.fileobj is not listener:
                    if not os.read(sys.stdin.fileno(), 4096):
                        return
                    continue
                conn, _ = listener.accept()
                if os.fork() == 0:
                    work(listener, conn, hello, handle)
                conn.close()
