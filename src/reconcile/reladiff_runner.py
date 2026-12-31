#!/usr/bin/env python3
"""Compares the rows of two databases with reladiff, as reladiff.plan.json next to this file says.

    pip install 'reladiff==0.6.0'          # and the driver of each database, such as reladiff[postgresql]
    export RECONCILE_SOURCE_DSN=...        # Only from the environment, never as an argument
    export RECONCILE_TARGET_DSN=...        # Use accounts that can only read
    python3 reladiff_runner.py

It only reads. Values of the data go to the folder private/, which only your user can open. What it prints, and what
the *.manifest.json files have in them, are names and counts. Only when everything went well does it write
reladiff.complete.json, and 'reconcile results --reladiff <this folder>' reads nothing without that file.

This file is always the same, and nothing of a mapping or a login is written into it. It needs macOS or Linux.
"""
import contextlib
import datetime
import decimal
import hashlib
import json
import logging
import os
import re
import stat
import sys
import traceback
import urllib.parse

FORMAT = "1.0.0"
RELADIFF = "0.6.0"
HERE = os.path.dirname(os.path.abspath(__file__))
PLAN, COMPLETE, PRIVATE, ERROR = "reladiff.plan.json", "reladiff.complete.json", "private", "last-error.txt"
SOURCE_DSN, TARGET_DSN = "RECONCILE_SOURCE_DSN", "RECONCILE_TARGET_DSN"
SCHEMES = {"oracle": "oracle", "snowflake": "snowflake", "postgres": "postgresql", "mysql": "mysql", "duckdb": "duckdb"}
#: What reladiff writes for NULL when it calculates the hash of a row, and between two columns.
NULL_TEXT, SEPARATOR = "<null>", "|"
MOST_DIGITS = 38


class Stop(Exception):
    """Nothing can be compared. The message is ours, and has no value and no login in it."""


class NotCompared(Exception):
    """The rows of one table cannot be compared. The code is one that 'reconcile results' knows."""


# --- Files ------------------------------------------------------------------------------------------------------------


class Folder:
    """Everything goes through an open folder, so that nobody can put a link in its place in between."""

    def __init__(self, path, private=False):
        if private:
            with contextlib.suppress(FileExistsError):
                os.mkdir(path, 0o700)
        if not stat.S_ISDIR(os.lstat(path).st_mode):
            raise Stop("The folder '%s' is a link, or no folder. Remove it." % os.path.basename(path))
        self.fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        if os.fstat(self.fd).st_uid != os.getuid():
            raise Stop("The folder '%s' belongs to somebody else." % os.path.basename(path))
        if private:
            os.fchmod(self.fd, 0o700)

    def check(self, name):
        with contextlib.suppress(FileNotFoundError):
            if not stat.S_ISREG(os.lstat(name, dir_fd=self.fd).st_mode):
                raise Stop("'%s' is a link, or no file, so nothing is written there. Remove it." % name)

    def remove(self, name):
        self.check(name)
        with contextlib.suppress(FileNotFoundError):
            os.unlink(name, dir_fd=self.fd)

    def read(self, name):
        try:
            handle = os.open(name, os.O_RDONLY | os.O_NOFOLLOW, dir_fd=self.fd)
        except OSError:
            raise Stop("'%s' is missing, or is a link. Write it again with 'reconcile reladiff'." % name) from None
        with os.fdopen(handle, "rb") as file:
            return file.read()

    @contextlib.contextmanager
    def replace(self, name):
        """A new file, which takes the place of the old one only when nothing went wrong."""
        self.check(name)
        fresh = ".%s.%s.tmp" % (name, os.urandom(6).hex())
        handle = os.open(fresh, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=self.fd)
        try:
            with os.fdopen(handle, "wb") as file:
                os.fchmod(file.fileno(), 0o600)
                yield file
                file.flush()
                os.fsync(file.fileno())
            self.check(name)
            os.replace(fresh, name, src_dir_fd=self.fd, dst_dir_fd=self.fd)
        except BaseException:
            with contextlib.suppress(FileNotFoundError):
                os.unlink(fresh, dir_fd=self.fd)
            raise

    def write_json(self, name, value):
        content = (json.dumps(value, indent=2, sort_keys=True) + "\n").encode("ascii")
        with self.replace(name) as file:
            file.write(content)
        return hashlib.sha256(content).hexdigest()


# --- Logins -----------------------------------------------------------------------------------------------------------

SECRETS = []


def read_dsn(variable, engine):
    dsn = os.environ.pop(variable, "").strip()
    if not dsn:
        raise Stop("Set %s, such as %s://user:password@host/database." % (variable, SCHEMES[engine]))
    remember_secrets(dsn)
    scheme, sign, rest = dsn.partition("://")
    if scheme == "postgres":
        scheme = "postgresql"
    if not sign or scheme != SCHEMES[engine]:
        raise Stop("%s has to start with %s://, because the mapping says %s." % (variable, SCHEMES[engine], engine))
    return scheme + sign + rest


def remember_secrets(dsn):
    found = {dsn, dsn.partition("://")[2]}
    with contextlib.suppress(ValueError):
        parts = urllib.parse.urlsplit(dsn)
        found.update([parts.netloc, parts.password or "", parts.username or "", parts.hostname or ""])
        found.update(value for _, value in urllib.parse.parse_qsl(parts.query))
    found.update([urllib.parse.unquote(text) for text in found])
    # The longest first, so that a part of one never stays behind.
    SECRETS.extend(text for text in found if len(text) > 2)
    SECRETS.sort(key=len, reverse=True)


def scrub(text):
    for secret in SECRETS:
        text = text.replace(secret, "***")
    return text


# --- Databases --------------------------------------------------------------------------------------------------------

#: What makes everything read as of one moment, and refuses to write. Snowflake has nothing like it, so there the account has to do that.
READ_ONLY = {
    "postgres": "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY",
    "mysql": "SET SESSION TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY",
    "oracle": "SET TRANSACTION READ ONLY",
}
CURRENT_DATABASE = {"postgres": "SELECT CURRENT_DATABASE()", "duckdb": "SELECT CURRENT_DATABASE()", "snowflake": "SELECT CURRENT_DATABASE()"}
#: Where upper and lower case name the same column.
ANY_CASE = ("mysql", "duckdb")
PLAIN_NAME = {"oracle": r"[A-Z_][A-Z0-9_$#]*", "snowflake": r"[A-Z_][A-Z0-9_$#]*", "postgres": r"[a-z_][a-z0-9_$#]*", "mysql": r"[^\W\d][\w$#]*", "duckdb": r"[^\W\d][\w$#]*"}


def carry_name(name, source, target):
    """The name a column has in the other database when nobody gave it another one: ORDER_ID of Oracle is order_id in PostgreSQL."""
    if not re.fullmatch(PLAIN_NAME[source], name):
        return name
    if target in ("oracle", "snowflake"):
        return name.upper()
    return re.sub("[A-Z]+", lambda m: m.group().lower(), name) if target == "postgres" else name


class Side:
    """One database, with one connection."""

    def __init__(self, reladiff, engine, dsn):
        self.engine = engine
        if engine == "duckdb":
            open_duckdb_read_only()
        self.db = reladiff.connect(dsn, thread_count=1, shared=False)
        if engine in READ_ONLY:
            self.db.query(READ_ONLY[engine])

    def query(self, sql):
        return [tuple(row) for row in self.db.query(sql, list)]

    def numbers(self, sql):
        """One row of counts. A sum of nothing is NULL."""
        rows = self.query(sql)
        if len(rows) != 1:
            raise RuntimeError("one row was expected")
        return [int(value or 0) for value in rows[0]]

    def name(self, *parts):
        sign = "`" if self.engine == "mysql" else '"'
        if any(c in part for part in parts for c in "`\"'\\\0"):
            raise NotCompared("name")
        return ".".join(sign + part + sign for part in parts)

    def fold(self, column):
        if self.engine == "duckdb":
            return re.sub(r"[A-Z]+", lambda m: m.group(0).lower(), column)
        return column.lower() if self.engine in ANY_CASE else column

    def text(self, value):
        if self.engine == "mysql":
            return "CONVERT(X'%s' USING utf8mb4)" % value.encode("utf-8").hex()
        value = value.replace("'", "''")
        return "'%s'" % (value.replace("\\", "\\\\") if self.engine == "snowflake" else value)

    def find(self, path):
        """The table under the name that the dictionary has for it, and its columns. None when there is no such table."""
        path = tuple(path)
        if len(path) == 3 and self.engine in CURRENT_DATABASE:
            current = self.query(CURRENT_DATABASE[self.engine])[0][0]
            if current == path[0] or (self.engine == "duckdb" and self.fold(str(current)) == self.fold(path[0])):
                path = path[1:]
        self.name(*path)
        if self.engine == "duckdb":
            schema = path[-2] if len(path) > 1 else "main"
            found = self.query(
                "SELECT table_schema, table_name FROM information_schema.tables WHERE table_catalog = %s "
                "AND TRANSLATE(table_schema, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz') = %s "
                "AND TRANSLATE(table_name, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz') = %s"
                % (self.text(path[0]) if len(path) == 3 else "CURRENT_DATABASE()", self.text(self.fold(schema)), self.text(self.fold(path[-1])))
            )
            if len(found) == 1:
                path = path[:-2] + found[0]
        rows = self.query(self.db.select_table_schema(path))
        columns = [Column(self.engine, *row) for row in rows]
        return path, (columns or None)


def open_duckdb_read_only():
    """reladiff opens the file for writing, and makes a new one when the name is wrong."""
    import duckdb

    if not getattr(duckdb.connect, "is_read_only", False):
        connect = duckdb.connect

        def read_only(database, *args, **options):
            return connect(database, *args, **{**options, "read_only": True})

        read_only.is_read_only = True
        duckdb.connect = read_only


# --- Types ------------------------------------------------------------------------------------------------------------

INTEGER, DECIMAL, FLOAT, BOOLEAN, TEXT, UUID, TIME = "integer", "decimal", "float", "boolean", "text", "uuid", "time"
#: The types that reladiff knows how to write in the same way in every database. It passes any other one on as it is.
TYPES = {
    "postgres": {
        "smallint": INTEGER, "integer": INTEGER, "bigint": INTEGER, "numeric": DECIMAL, "decimal": DECIMAL, "real": FLOAT, "double precision": FLOAT, "boolean": BOOLEAN,
        "character": TEXT, "character varying": TEXT, "varchar": TEXT, "text": TEXT, "uuid": UUID, "timestamp without time zone": TIME, "timestamp": TIME, "timestamp with time zone": TIME, "date": TIME,
    },
    "mysql": {
        "tinyint": INTEGER, "smallint": INTEGER, "mediumint": INTEGER, "int": INTEGER, "bigint": INTEGER, "decimal": DECIMAL, "float": FLOAT, "double": FLOAT, "boolean": BOOLEAN,
        "char": TEXT, "varchar": TEXT, "tinytext": TEXT, "text": TEXT, "mediumtext": TEXT, "longtext": TEXT, "datetime": TIME, "timestamp": TIME, "date": TIME,
    },
    "oracle": {
        "number": DECIMAL, "float": FLOAT, "char": TEXT, "nchar": TEXT, "varchar2": TEXT, "nvarchar2": TEXT, "date": TIME,
        "timestamp": TIME, "timestamp with time zone": TIME, "timestamp with local time zone": TIME,
    },
    "snowflake": {"number": DECIMAL, "float": FLOAT, "text": TEXT, "boolean": BOOLEAN, "timestamp_ntz": TIME, "timestamp_ltz": TIME, "timestamp_tz": TIME, "date": TIME},
    "duckdb": {
        "integer": INTEGER, "bigint": INTEGER, "decimal": DECIMAL, "float": FLOAT, "double": FLOAT, "boolean": BOOLEAN, "varchar": TEXT, "uuid": UUID,
        "timestamp": TIME, "timestamp with time zone": TIME,
    },
}
#: Types that a database writes exactly, as long as the same one is on both sides.
WRITTEN_EXACTLY = {"duckdb": ("date", "tinyint", "smallint", "hugeint", "utinyint", "usmallint", "uinteger", "ubigint")}


def whole(value):
    return None if value is None else int(value)


class Column:
    def __init__(self, engine, name, kind, time_digits=None, precision=None, scale=None):
        self.engine, self.name, self.type = engine, name, str(kind)
        # NUMBER, TIMESTAMP(6) WITH TIME ZONE and DECIMAL(10,2) with and without their sizes
        self.base = re.sub(r"\s+", " ", re.sub(r"\([^)]*\)", "", self.type)).strip().lower()
        sizes = [int(n) for n in re.findall(r"\d+", (re.findall(r"\(([\d, ]+)\)", self.type) or [""])[0])]
        self.family = TYPES[engine].get(self.base)
        self.precision, self.scale = (sizes + [0])[:2] if engine == "duckdb" and sizes else (whole(precision), whole(scale))
        self.has_zone = "with" in self.base.split() and "without" not in self.base or self.base in ("timestamp_tz", "timestamp_ltz")
        # `claimed` is how many digits of a second reladiff asks for, and `real` how many there can be.
        self.claimed = whole(time_digits)
        if engine == "oracle" and self.base.startswith("timestamp"):
            self.claimed = sizes[0] if sizes else 6
        self.claimed = 6 if self.claimed is None else self.claimed
        self.real = 0 if self.base == "date" else self.claimed


def describe(columns):
    return None if columns is None else [{"name": c.name, "type": c.type} for c in columns]


def finer_than(side, column, digits):
    """A condition for the moments that have more digits of a second than this."""
    name = side.name(column.name)
    if side.engine == "oracle":
        return "MOD(TO_NUMBER(TO_CHAR(%s, 'FF9')), %d) <> 0" % (name, 10 ** (9 - digits))
    if side.engine == "snowflake":
        return "MOD(DATE_PART(NANOSECOND, %s), %d) <> 0" % (name, 10 ** (9 - digits))
    if side.engine == "mysql":
        return "MOD(MICROSECOND(%s), %d) <> 0" % (name, 10 ** (6 - digits))
    return "MOD(CAST(EXTRACT(MICROSECONDS FROM %s) AS BIGINT), %d) <> 0" % (name, 10 ** (6 - digits))


class Pair:
    """A column on both sides, and what reladiff would not see in it."""

    def __init__(self, source, a, target, b):
        self.source, self.target = a, b
        #: Whether reladiff compares it at all, how its values are read, and why a match in it would prove nothing.
        self.projected, self.family, self.lossy = True, None, None
        #: (code, side, condition): rows for which the condition holds could differ without being seen.
        self.checks = []
        sides = ((source, a), (target, b))
        numbers = (INTEGER, DECIMAL, BOOLEAN)
        if a.family is None or b.family is None:
            exact = source.engine == target.engine and a.type == b.type and a.base in WRITTEN_EXACTLY.get(source.engine, ())
            self.family = "exact"
            if not exact:
                self.leave_out("type")
        elif FLOAT in (a.family, b.family) and a.family in numbers + (FLOAT,) and b.family in numbers + (FLOAT,):
            self.leave_out("float")
        elif a.family in numbers and b.family in numbers:
            self.family = "number"
            # reladiff writes both with the smaller number of decimals, and takes a scale it does not know for 0.
            self.digits = min(x.scale or 0 if x.family == DECIMAL else 0 for x in (a, b))
            for side, x in sides:
                if x.family != DECIMAL:
                    continue
                name = side.name(x.name)
                conditions = []
                if x.scale is None or x.scale > self.digits or x.precision is None:
                    conditions.append("%s <> ROUND(%s, %d)" % (name, name, self.digits))
                if x.precision is None or x.precision > MOST_DIGITS:
                    conditions.append("ABS(%s) >= 1%s" % (name, "0" * (MOST_DIGITS - self.digits)))
                if conditions:
                    self.checks.append(("digits", side, " OR ".join(conditions)))
        elif a.family == b.family == TIME:
            self.family = "time"
            digits = min(a.claimed, b.claimed, 6)
            if a.has_zone != b.has_zone:
                self.leave_out("zone")
                return
            for side, x in sides:
                if x.real > digits:
                    self.checks.append(("digits", side, finer_than(side, x, digits)))
        elif a.family == b.family == UUID:
            self.family = "uuid"
        elif a.family == b.family == TEXT:
            self.family = "text"
            for side, x in sides:
                self.checks.extend((code, side, condition) for code, condition in unseen_texts(side, x))
        else:
            self.leave_out("type")

    def leave_out(self, reason):
        self.projected, self.lossy, self.checks = False, reason, []


def unseen_texts(side, column):
    """In the hash of a row, reladiff writes NULL as a text, and puts a sign between the columns that a text can have too."""
    name = side.name(column.name)
    yield "null-text", "%s = %s" % (name, side.text(NULL_TEXT))
    yield "separator", "%s LIKE '%%%s%%'" % (name, SEPARATOR)
    if side.engine == "oracle":
        yield "length", "LENGTHB(%s) > 1024" % name
        if column.base.startswith("n"):
            yield "characters", "TO_NCHAR(TO_CHAR(%s)) <> %s" % (name, name)
    if side.engine == "mysql":
        # reladiff reads with 3 bytes for each character, and MySQL makes a question mark of the others.
        yield "characters", "HEX(CONVERT(%s USING utf8mb4)) REGEXP '^(..)*F[0-4]'" % name


# --- One table --------------------------------------------------------------------------------------------------------


class Table:
    def __init__(self, plan, source, target):
        self.plan, self.source, self.target = plan, source, target
        self.where = plan["onlyRows"]
        self.pairs, self.lossy = [], {}
        self.source_path, self.source_columns = source.find(plan["fromPath"])
        self.target_path, self.target_columns = target.find(plan["toPath"])

    def match_columns(self):
        """Pairs every column of the source with the one in the target, the key first. This is the order of the cells in every line."""
        plan, source, target = self.plan, self.source, self.target
        if self.source_columns is None or self.target_columns is None:
            raise NotCompared("no-table")
        before = {}
        for c in self.source_columns:
            folded = source.fold(c.name)
            if folded in before:
                raise NotCompared("ambiguous-column")
            before[folded] = c
        after = {}
        for c in self.target_columns:
            folded = target.fold(c.name)
            if folded in after:
                raise NotCompared("ambiguous-column")
            after[folded] = c
        renamed = {source.fold(r["from"]): r["to"] for r in plan["columnRenames"]}
        skipped = {source.fold(c) for c in plan["skippedColumns"]}
        keys = [source.fold(k["column"]) for k in plan["keys"]]
        needed = keys + [source.fold(e["column"]) for e in plan["expected"]]
        if any(c not in before for c in needed + list(renamed) + list(skipped)):
            raise NotCompared("unknown-column")
        taken = set()
        for column in keys + [c for c in before if c not in keys and c not in skipped]:
            wanted = target.fold(renamed.get(column) or carry_name(before[column].name, source.engine, target.engine))
            if wanted not in after:
                if column in needed:
                    raise NotCompared("missing-column")
                continue
            if wanted in taken:
                raise NotCompared("same-target")
            taken.add(wanted)
            try:
                pair = Pair(source, before[column], target, after[wanted])
            except NotCompared:
                if column in needed:
                    raise
                self.lossy[before[column].name] = "name"
                continue
            self.pairs.append(pair)

    def check_losses(self):
        """Looks for values that reladiff would not see. Only when there are none, a match of the column counts."""
        found = {}
        for side in (self.source, self.target):
            checks = [(pair, code, condition) for pair in self.pairs for code, of, condition in pair.checks if of is side]
            for start in range(0, len(checks), 50):
                part = checks[start : start + 50]
                sums = ", ".join("SUM(CASE WHEN %s THEN 1 ELSE 0 END)" % condition for _, _, condition in part)
                for (pair, code, _), rows in zip(part, side.numbers("SELECT %s FROM %s" % (sums, self.rows_of(side)))):
                    if rows > 0:
                        found.setdefault(code, set()).add(pair)
        # A value moves over the border between two columns only when both can have the sign in it.
        if len(found.get("separator", ())) < 2:
            found.pop("separator", None)
        for code, pairs in found.items():
            for pair in pairs:
                pair.lossy = pair.lossy or code
        self.lossy.update((pair.source.name, pair.lossy) for pair in self.pairs if pair.lossy)

    def rows_of(self, side, more=None):
        path = self.source_path if side is self.source else self.target_path
        # On lines of their own, because a condition can end with a comment.
        conditions = (["(\n%s\n)" % self.where] if self.where else []) + ([more] if more else [])
        return side.name(*path) + (" WHERE " + " AND ".join(conditions) if conditions else "")

    def key_names(self, side):
        return [side.name((p.source if side is self.source else p.target).name) for p in self.keys]

    def check_keys(self):
        self.keys = self.pairs[: len(self.plan["keys"])]
        for pair in self.keys:
            is_number = pair.family == "number" and pair.digits == 0 and BOOLEAN not in (pair.source.family, pair.target.family)
            is_text = pair.family == "text" and "mysql" not in (self.source.engine, self.target.engine)
            if pair.lossy or not pair.projected or not (is_number or is_text or pair.family == "uuid"):
                raise NotCompared("key-type")
        for side in (self.source, self.target):
            for pair, name in zip(self.keys, self.key_names(side)):
                if pair.family != "text":
                    continue
                others = {
                    "postgres": "%s !~ '^[0-9A-Za-z_ -]+$'",
                    "duckdb": "NOT REGEXP_FULL_MATCH(%s, '[0-9A-Za-z_ -]+')",
                    "snowflake": "NOT RLIKE(%s, '[0-9A-Za-z_ -]+')",
                    "oracle": "NOT REGEXP_LIKE(%s, '^[0-9A-Za-z_ -]+$')",
                }[side.engine] % name
                if side.numbers("SELECT COUNT(*) FROM " + self.rows_of(side, others))[0] > 0:
                    raise NotCompared("key-text")

    def count(self, side):
        """Rows, rows without a complete key, and the keys that more than one row has. reladiff says nothing about the last two."""
        names = self.key_names(side)
        empty = " OR ".join("%s IS NULL" % n for n in names)
        rows, nulls = side.numbers("SELECT COUNT(*), SUM(CASE WHEN %s THEN 1 ELSE 0 END) FROM %s" % (empty, self.rows_of(side)))
        there = " AND ".join("%s IS NOT NULL" % n for n in names)
        twice = side.query("SELECT %s, COUNT(*) FROM %s GROUP BY %s HAVING COUNT(*) > 1" % (", ".join(names), self.rows_of(side, there), ", ".join(names)))
        return rows, nulls, twice

    def segment(self, reladiff, side):
        columns = [p.source.name if side is self.source else p.target.name for p in self.pairs if p.projected]
        keys = columns[: len(self.keys)]
        path = self.source_path if side is self.source else self.target_path
        segment = reladiff.connect_to_table(side.db, path, key_columns=tuple(keys), extra_columns=tuple(columns[len(keys) :]), where="\n%s\n" % self.where if self.where else None)
        # `refine` guesses from a few rows that a text is a UUID, and then ignores spaces around it.
        segment = segment.with_schema(refine=False, allow_empty_table=True)
        if any(p.family == "text" for p in self.keys):
            from sqeleton.abcs.database_types import String_VaryingAlphanum

            for name, pair in zip(keys, self.keys):
                if pair.family == "text":
                    segment._schema[name] = String_VaryingAlphanum()
        return segment

    def compare(self, reladiff, folder):
        """Writes a line for each row that is only on one side, and for each key that is there twice."""
        checked = [(i, e, p) for e in self.plan["expected"] if e.get("pairs") for i, p in enumerate(self.pairs) if self.source.fold(p.source.name) == self.source.fold(e["column"]) and p.projected]
        at = {id(p): i for i, p in enumerate([p for p in self.pairs if p.projected])}
        if any(p.family not in ("number", "text") for _, _, p in checked):
            raise NotCompared("pair-type")
        (source_rows, source_nulls, source_twice), (target_rows, target_nulls, target_twice) = self.count(self.source), self.count(self.target)
        there = " AND ".join("%s IS NOT NULL" % n for n in self.key_names(self.source))
        pairs = []
        for _, rule, pair in checked:
            for number, change in enumerate(rule["pairs"]):
                condition = equals(self.source, pair, change["from"])
                all_rows = self.source.numbers("SELECT COUNT(*) FROM " + self.rows_of(self.source, condition))[0]
                with_key = self.source.numbers("SELECT COUNT(*) FROM " + self.rows_of(self.source, "%s AND %s" % (condition, there)))[0]
                pairs.append({"id": rule["id"], "pair": number, "sourceRows": all_rows, "comparableRows": with_key, "changed": 0, "at": at[id(pair)], "family": pair.family, "from": change["from"]})

        a, b = self.segment(reladiff, self.source), self.segment(reladiff, self.target)
        width = len([p for p in self.pairs if p.projected])
        # The databases order texts in different ways, so a table with a text as its key is read in one piece.
        options = {"bisection_threshold": float("inf")} if any(p.family == "text" for p in self.keys) else {}
        only = {"-": 0, "+": 0}
        name = self.plan["slug"] + ".diff.jsonl"
        digest, lines = hashlib.sha256(), 0
        with folder.replace(name) as file:

            def write(value):
                nonlocal lines
                line = (json.dumps(value) + "\n").encode("ascii")
                digest.update(line)
                file.write(line)
                lines += 1

            for sign, twice in (("2-", source_twice), ("2+", target_twice)):
                for row in twice:
                    write([sign, [cell_of(v) for v in row[:-1]], int(row[-1])])
            with reladiff.diff_tables(a, b, algorithm=reladiff.Algorithm.HASHDIFF, allow_empty_tables=True, skip_sort_results=True, max_threadpool_size=1, **options) as diff:
                counts = collect_counts(diff.info_tree)
                for sign, row in diff:
                    cells = [cell_of(v) for v in row]
                    if sign not in only or len(cells) != width:
                        raise RuntimeError("reladiff wrote a line of another form")
                    only[sign] += 1
                    if sign == "-":
                        for p in pairs:
                            p["changed"] += is_value(cells[p["at"]], p["family"], p["from"])
                    write([sign, cells])
            looked_at = {side: sum(c.get(side, 0) for c in counts) for side in (1, 2)}
            # A row that it did not look at would count as equal.
            if (looked_at[1], looked_at[2]) != (source_rows - source_nulls, target_rows - target_nulls):
                raise NotCompared("not-every-row")
            if only["-"] - only["+"] != looked_at[1] - looked_at[2] or any(p["changed"] > p["comparableRows"] for p in pairs):
                raise RuntimeError("the numbers of rows do not fit together")
        return {
            "stats": {
                "sourceRows": source_rows, "targetRows": target_rows, "sourceDuplicateKeys": len(source_twice), "targetDuplicateKeys": len(target_twice),
                "sourceNullKeys": source_nulls, "targetNullKeys": target_nulls, "onlyInSource": only["-"], "onlyInTarget": only["+"],
            },
            # Rows that still have the old value. When a whole row is the same on both sides, reladiff does not mention it.
            "pairChecks": [{"id": p["id"], "pair": p["pair"], "sourceRows": p["sourceRows"], "comparableRows": p["comparableRows"], "unchangedRows": p["comparableRows"] - p["changed"]} for p in pairs],
            "diffFile": "%s/%s" % (PRIVATE, name), "diffSha256": digest.hexdigest(), "diffLines": lines,
        }


def collect_counts(tree):
    """
    How many rows reladiff looked at. Where the keys of both sides do not begin and end with the same one, it compares several parts,
    and each writes its number over the one before. This keeps all of them.
    """
    counts = []

    class Counted(type(tree.info)):
        @property
        def rowcounts(self):
            return counts[-1] if counts else {}

        @rowcounts.setter
        def rowcounts(self, value):
            counts.append(value)

    # Nothing was compared yet: that starts with the first line that is read.
    object.__setattr__(tree, "info", Counted(tree.info.tables))
    return counts


def cell_of(value):
    if value is None or isinstance(value, str):
        return value
    if isinstance(value, (bytes, bytearray)):
        return bytes(value).decode("utf-8")
    if isinstance(value, decimal.Decimal):
        return format(value, "f")
    return str(value)


def equals(side, pair, value):
    """The rows whose cell is this value of the mapping. A text is never a number, and a number never a text."""
    name = side.name(pair.source.name)
    if value is None:
        return "%s IS NULL" % name
    if pair.family == "number" and not isinstance(value, str):
        column = "CAST(%s AS INTEGER)" % name if pair.source.family == BOOLEAN else name
        return "%s = %s" % (column, format(decimal.Decimal(int(value) if isinstance(value, bool) else value), "f"))
    if pair.family == "text" and isinstance(value, str):
        if side.engine == "mysql":
            return "HEX(CONVERT(%s USING utf8mb4)) = '%s'" % (name, value.encode("utf-8").hex().upper())
        kind = {"oracle": "VARCHAR(1024)", "snowflake": "STRING"}.get(side.engine, "VARCHAR")
        return "CAST(%s AS %s) = %s" % (name, kind, side.text(value))
    return "1 = 0"


def is_value(cell, family, value):
    if value is None or cell is None:
        return cell is None and value is None
    if family == "number":
        return not isinstance(value, str) and decimal.Decimal(cell) == decimal.Decimal(int(value) if isinstance(value, bool) else value)
    return isinstance(value, str) and cell == value


# --- The run ----------------------------------------------------------------------------------------------------------


def now():
    return datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def compare_table(reladiff, plan, plan_sha, table, source, target, folder, private):
    started = now()
    result = {"notCompared": None, "stats": None, "pairChecks": [], "diffFile": None, "diffSha256": None, "diffLines": 0}
    data = Table(table, source, target)
    try:
        data.match_columns()
        data.check_losses()
        data.check_keys()
        result.update(data.compare(reladiff, private))
    except NotCompared as reason:
        result["notCompared"] = str(reason)
    manifest = {
        "completed": True, "version": FORMAT, "mappingSha": plan["mappingSha"], "planSha256": plan_sha, "tableSha": table["tableSha"], "group": table["group"], "from": table["from"], "to": table["to"],
        "sourceEngine": plan["sourceEngine"], "targetEngine": plan["targetEngine"], "run": plan["run"], "cutOff": plan["cutOff"], "started": started, "finished": now(),
        "columnsOrder": [{"source": p.source.name, "target": p.target.name, "family": p.family} for p in data.pairs if p.projected],
        "sourceSchema": describe(data.source_columns), "targetSchema": describe(data.target_columns),
        "lossyColumns": [{"column": c, "because": code} for c, code in sorted(data.lossy.items())], **result,
    }
    stats = result["stats"]
    say = "not compared (%s)" % result["notCompared"] if stats is None else "%d rows and %d rows, %d lines of differences" % (stats["sourceRows"], stats["targetRows"], result["diffLines"])
    print(scrub("%s -> %s: %s" % (table["from"], table["to"], say)))
    return {"slug": table["slug"], "manifestSha256": folder.write_json(table["slug"] + ".manifest.json", manifest)}


def run(folder, private):
    # Invalidate any previous completion marker immediately before fallible argument or plan parsing.
    folder.remove(COMPLETE)
    private.remove(ERROR)
    if len(sys.argv) > 1:
        raise Stop("It takes no arguments. The logins come from %s and %s." % (SOURCE_DSN, TARGET_DSN))
    raw_plan = folder.read(PLAN).decode("utf-8")
    plan = json.loads(raw_plan, parse_float=decimal.Decimal)
    if not isinstance(plan, dict) or plan.get("version") != FORMAT:
        raise Stop("The plan has another version than this script. Write both again with 'reconcile reladiff'.")
    canonical_plan = json.dumps(json.loads(raw_plan), sort_keys=True, separators=(",", ":"), ensure_ascii=False)
    plan_sha = hashlib.sha256(canonical_plan.encode("utf-8")).hexdigest()
    for table in plan["tables"]:
        if not re.fullmatch(r"[a-z0-9][a-z0-9-]*", table["slug"]):
            raise Stop("The plan has a name that is no name of a file.")
        folder.remove(table["slug"] + ".manifest.json")
        private.remove(table["slug"] + ".diff.jsonl")
    logins = [read_dsn(SOURCE_DSN, plan["sourceEngine"]), read_dsn(TARGET_DSN, plan["targetEngine"])]

    # This folder is for results. A program must not be loaded from it.
    sys.path[:] = [p for p in sys.path if os.path.abspath(p or os.curdir) != HERE]
    try:
        import reladiff
    except ImportError:
        raise Stop("reladiff is not installed: pip install 'reladiff==%s'" % RELADIFF) from None
    if getattr(reladiff, "__version__", None) != RELADIFF:
        raise Stop("This script needs reladiff %s: pip install 'reladiff==%s'" % (RELADIFF, RELADIFF))

    started = now()
    sides = []
    try:
        for engine, login in zip((plan["sourceEngine"], plan["targetEngine"]), logins):
            sides.append(Side(reladiff, engine, login))
        done = [compare_table(reladiff, plan, plan_sha, table, sides[0], sides[1], folder, private) for table in plan["tables"] if table["eligible"]]
    finally:
        for side in sides:
            with contextlib.suppress(Exception):
                side.db.close()
    folder.write_json(COMPLETE, {
        "completed": True, "version": FORMAT, "reladiff": RELADIFF, "mappingSha": plan["mappingSha"], "planSha256": plan_sha, "sourceEngine": plan["sourceEngine"], "targetEngine": plan["targetEngine"],
        "run": plan["run"], "cutOff": plan["cutOff"], "started": started, "finished": now(), "tables": done,
    })
    print("Done. Now: reconcile results --reladiff <this folder>%s%s" % (" --run " + plan["run"] if plan["run"] else "", " --cut-off " + plan["cutOff"] if plan["cutOff"] else ""))


def main():
    # Messages of the libraries can have logins and values in them.
    logging.disable(logging.CRITICAL)
    os.umask(0o077)
    private = None
    try:
        folder = Folder(HERE)
        private = Folder(os.path.join(HERE, PRIVATE), private=True)
        run(folder, private)
        return 0
    except Stop as problem:
        print(scrub("reladiff_runner: %s" % problem), file=sys.stderr)
    except BaseException as problem:
        print("reladiff_runner: it failed (%s), and nothing counts as compared. What happened is in %s/%s, which can have values of the data in it." % (type(problem).__name__, PRIVATE, ERROR), file=sys.stderr)
        if private is not None:
            with contextlib.suppress(Exception), private.replace(ERROR) as file:
                file.write(scrub(traceback.format_exc()).encode("utf-8", "backslashreplace"))
    return 1


if __name__ == "__main__":
    code = main()
    sys.stdout.flush()
    sys.stderr.flush()
    # A thread of a library that still waits for a database must not keep a failed run alive.
    os._exit(code)
