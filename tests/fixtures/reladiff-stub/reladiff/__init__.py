"""Stands in for reladiff 0.6.0 in our tests: the few functions that reladiff_runner.py calls, on SQLite files.

postgresql://user:password@host/<file> opens <file>. Its tables are in the schema `public`, and `stub_columns` says which types they
have in PostgreSQL. STUB_FAIL and STUB_LOSE make it misbehave.
"""
import collections
import enum
import json
import os
import sqlite3
import urllib.parse

__version__ = os.environ.get("STUB_VERSION", "0.6.0")


class Algorithm(enum.Enum):
    HASHDIFF = "hashdiff"


class Database:
    def __init__(self, dsn):
        self.dsn = dsn
        # The file is what stands behind the host. Every query has a connection of its own, because reladiff works with threads.
        self.file = "/" + urllib.parse.urlsplit(dsn).path.lstrip("/")

    def query(self, sql, kind=None):
        if os.environ.get("STUB_LOG"):
            with open(os.environ["STUB_LOG"], "a") as log:
                log.write(json.dumps(sql) + "\n")
        if sql.startswith("SET "):
            return None
        if os.environ.get("STUB_FAIL") == "query" and "HAVING" in sql:
            raise RuntimeError("could not read %s: value 'ann-secret-4711' is broken" % self.dsn)
        db = sqlite3.connect(":memory:")
        try:
            db.execute("ATTACH ? AS public", (self.file,))
            db.execute("PRAGMA query_only = ON")
            return db.execute(sql).fetchall()
        finally:
            db.close()

    def select_table_schema(self, path):
        return "SELECT column_name, data_type, time_digits, digits, scale FROM public.stub_columns WHERE table_name = '%s' ORDER BY pos" % path[-1]

    def close(self):
        pass


def connect(dsn, thread_count=1, shared=True):
    if os.environ.get("STUB_FAIL") == "connect":
        raise ConnectionError("cannot connect to %s" % dsn)
    return Database(dsn)


class Segment:
    def __init__(self, db, path, key_columns, extra_columns, where):
        self.db, self.path, self.keys, self.columns, self.where, self._schema = db, path, key_columns, key_columns + extra_columns, where, {}

    def with_schema(self, refine=True, allow_empty_table=False):
        assert refine is False and allow_empty_table is True
        rows = self.db.query(self.db.select_table_schema(self.path))
        self._schema = {r[0]: r for r in rows}
        return self

    def rows(self):
        names = ", ".join('"%s"' % c for c in self.columns)
        there = " AND ".join('"%s" IS NOT NULL' % c for c in self.keys)
        found = self.db.query("SELECT %s FROM %s WHERE %s%s" % (names, ".".join('"%s"' % p for p in self.path), there, " AND (%s)" % self.where if self.where else ""))
        scales = [self._schema[c][4] if self._schema[c][1] == "numeric" else None for c in self.columns]
        return [tuple(None if v is None else "%.*f" % (s, v) if s is not None else str(v) for v, s in zip(row, scales)) for row in found]


def connect_to_table(db, path, key_columns=("id",), extra_columns=(), where=None):
    return Segment(db, tuple(path), key_columns, extra_columns, where)


class SegmentInfo:
    __slots__ = ("tables", "rowcounts")

    def __init__(self, tables):
        self.tables, self.rowcounts = tables, {}


class InfoTree:
    __slots__ = ("info",)

    def __init__(self, info):
        self.info = info


class Result:
    def __init__(self, a, b):
        self.a, self.b, self.info_tree = a, b, InfoTree(SegmentInfo([a, b]))

    def __enter__(self):
        return self

    def __exit__(self, *_):
        pass

    def __iter__(self):
        before, after = self.a.rows(), self.b.rows()
        lost = int(os.environ.get("STUB_LOSE", "0"))
        # In two parts, as the real one does when the keys begin or end at different places.
        for part in (0, 1):
            x, y = [[r for i, r in enumerate(rows) if i % 2 == part] for rows in (before, after)]
            self.info_tree.info.rowcounts = {1: len(x) - (lost if part == 0 else 0), 2: len(y)}
        count = collections.Counter(after)
        count.subtract(before)
        for row, n in count.items():
            for _ in range(abs(n)):
                yield ("+" if n > 0 else "-"), row
            if os.environ.get("STUB_FAIL") == "diff":
                raise RuntimeError("lost the connection to %s" % self.a.db.dsn)


def diff_tables(a, b, *, algorithm, allow_empty_tables, skip_sort_results, max_threadpool_size, bisection_threshold=16384):
    assert algorithm is Algorithm.HASHDIFF and allow_empty_tables and skip_sort_results and max_threadpool_size == 1
    return Result(a, b)
