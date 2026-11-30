"""Fingerprint factor syntax for discovery. Never import or call a submitted module."""
import ast
import hashlib
import json
import resource
import sys

resource.setrlimit(resource.RLIMIT_CPU, (5, 5))
resource.setrlimit(resource.RLIMIT_AS, (256 * 1024**2, 256 * 1024**2))


def identity(source):
    try:
        tree = ast.parse(source)
        if not any(isinstance(node, ast.FunctionDef) and node.name == "factor" for node in tree.body):
            return None
        # Locations, comments and layout do not identify a different implementation.
        return hashlib.sha256(ast.dump(tree).encode()).hexdigest()
    except (SyntaxError, ValueError, RecursionError, MemoryError):
        return None


print(json.dumps([identity(source) for source in json.load(sys.stdin)]))
