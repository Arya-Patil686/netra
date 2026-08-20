"""NETRA — on-device developer diagnostics. Server side.

The browser does the vision work; this package does everything that wants a
filesystem: the device-profile pack, the llama.cpp client, scan history and
the handoff bundle. Standard library only, so it installs on a fresh Termux
in the time it takes to type `python netra.py serve`.
"""

__version__ = "1.0.0"
