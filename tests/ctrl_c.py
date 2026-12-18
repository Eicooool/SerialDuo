"""Send Ctrl+C only inside a hidden console created for the wrapper test."""
import ctypes
import os
import signal
import subprocess
import sys
import time

if sys.argv[1] == "child":
    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    clients = (ctypes.c_ulong * 4)()
    count = kernel.GetConsoleProcessList(clients, len(clients))
    if count != 2 or set(clients[:count]) != {os.getpid(), os.getppid()}:
        raise RuntimeError("Test console is not isolated")
    signal.signal(signal.SIGINT, signal.SIG_IGN)
    if not kernel.GenerateConsoleCtrlEvent(0, 0):
        raise ctypes.WinError(ctypes.get_last_error())
    time.sleep(5)
    sys.exit(99)

startup = subprocess.STARTUPINFO()
startup.dwFlags |= subprocess.STARTF_USESHOWWINDOW
startup.wShowWindow = subprocess.SW_HIDE
result = subprocess.run(
    [sys.argv[1], "wrap", sys.argv[2], "--", sys.executable, __file__, "child"],
    startupinfo=startup,
    creationflags=subprocess.CREATE_NEW_CONSOLE,
    timeout=10,
)
if result.returncode != 130:
    raise RuntimeError(f"Unexpected interrupted wrapper exit {result.returncode}")
