"""Press one named control in the Connect window, as a screen reader presses it. Exit 0 when pressed."""
import sys

import gi

gi.require_version("Atspi", "2.0")
from gi.repository import Atspi


def walk(node, depth=0):
    if node is None or depth > 80:
        return
    yield node
    for index in range(node.get_child_count()):
        try:
            child = node.get_child_at_index(index)
        except Exception:
            continue
        yield from walk(child, depth + 1)


for node in walk(Atspi.get_desktop(0)):
    try:
        action = node.get_action_iface()
        if node.get_name() == sys.argv[1] and action is not None and action.get_n_actions() > 0:
            sys.exit(0 if action.do_action(0) else 1)
    except Exception:
        pass
sys.exit(1)
