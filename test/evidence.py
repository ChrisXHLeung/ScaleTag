"""Python counterpart of evidence.mjs: prints every check before it returns or raises.

Values are sensitive unless a caller passes public=True; sensitive values show type and size only.
"""
import inspect
import json
import os
from pathlib import Path
import re
import sys
import unittest

ROOT = Path(__file__).resolve().parents[1]
SHA = os.environ.get("GITHUB_SHA", "unknown")


def describe(value):
    if value is None or isinstance(value, bool):
        return str(value)
    if hasattr(value, "__len__"):
        return f"<{type(value).__name__} length={len(value)}>"
    return f"<{type(value).__name__}>"


def show(value):
    text = json.dumps(value, ensure_ascii=False, default=describe)
    return re.sub(r"[\x00-\x1f]+", " ", text)[:600]


def caller():
    for frame in inspect.stack()[1:]:
        path = Path(frame.filename).resolve()
        if path != Path(__file__).resolve():
            name = path.relative_to(ROOT) if path.is_relative_to(ROOT) else "external"
            return f"{name}:{frame.lineno}"
    return "unknown"


def record(name, expected, actual, passed, public=False):
    render = show if public else describe
    line = (f"CHECK result={'pass' if passed else 'fail'} name={name} expected={render(expected)} "
            f"actual={render(actual)}{'' if public else ' values=sensitive'} sha={SHA}")
    print(line, file=sys.stderr, flush=True)
    return line


class _Raises:
    def __init__(self, inner, expected, name):
        self.inner, self.expected, self.name = inner, expected, name

    def __enter__(self):
        self.inner.__enter__()
        return self.inner

    def __exit__(self, kind, value, trace):
        actual = kind.__name__ if kind else "no exception"
        passed = bool(kind and issubclass(kind, self.expected))
        line = record(self.name, self.expected.__name__, actual, passed, public=True)
        if not passed:
            raise AssertionError(f"check failed: {line}") from None
        return self.inner.__exit__(kind, value, trace)


class EvidenceTestCase(unittest.TestCase):
    def _check(self, method, args, expected, actual, public):
        name = f"{caller()} {self._testMethodName} {method}"
        try:
            getattr(super(), method)(*args)
        except AssertionError:
            line = record(name, expected, actual, False, public)
        else:
            record(name, expected, actual, True, public)
            return
        raise AssertionError(f"check failed: {line}")

    def assertEqual(self, first, second, msg=None, public=False):
        self._check("assertEqual", (first, second, msg), second, first, public)

    def assertTrue(self, expr, msg=None, public=False):
        self._check("assertTrue", (expr, msg), True, expr, public)

    def assertFalse(self, expr, msg=None, public=False):
        self._check("assertFalse", (expr, msg), False, expr, public)

    def assertIn(self, member, container, msg=None, public=False):
        self._check("assertIn", (member, container, msg), member, container, public)

    def assertRaises(self, expected_exception):
        return _Raises(super().assertRaises(expected_exception), expected_exception,
                       f"{caller()} {self._testMethodName} assertRaises")
