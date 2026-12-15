"""Pipeline CLI: ingest -> serve -> app, optionally followed by a read-only local server."""

import argparse
import sys
import time
from datetime import datetime, timezone
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from lviv_weather.app import render_dashboard
from lviv_weather.ingest import default_fetcher, fetch_daily, resolve_reference_date, write_raw
from lviv_weather.redact import redact
from lviv_weather.serve import build_marts


class ReadOnlyHandler(SimpleHTTPRequestHandler):
    """Static GET/HEAD only; every other method is rejected with 501."""


def make_server(directory, port=8000, host="127.0.0.1"):
    return ThreadingHTTPServer((host, port), partial(ReadOnlyHandler, directory=str(directory)))


def run(reference_date, warehouse_dir, sqlite_path, html_path,
        fetcher=default_fetcher, clock=lambda: datetime.now(timezone.utc)):
    reference_date = resolve_reference_date(reference_date)
    Path(warehouse_dir).mkdir(parents=True, exist_ok=True)
    Path(sqlite_path).parent.mkdir(parents=True, exist_ok=True)
    write_raw(fetch_daily(fetcher), reference_date, warehouse_dir, clock=clock)
    summary = build_marts(warehouse_dir, sqlite_path, reference_date, clock=clock)
    render_dashboard(sqlite_path, html_path, clock=clock)
    return summary


def main(argv=None, fetcher=default_fetcher, clock=lambda: datetime.now(timezone.utc)):
    parser = argparse.ArgumentParser(prog="lviv_weather.pipeline")
    parser.add_argument("--reference-date", default=None, help="ISO date splitting history/forecast (default: today in Europe/Kyiv)")
    parser.add_argument("--warehouse-dir", default="data/iceberg",
                        help="Iceberg root: catalog.db plus table files")
    parser.add_argument("--sqlite-path", default="data/serving.sqlite")
    parser.add_argument("--html-path", default="app/index.html")
    parser.add_argument("--serve", action="store_true", help="serve the dashboard read-only after the run")
    parser.add_argument("--port", type=int, default=8000)
    args = parser.parse_args(argv)

    try:
        reference_date = resolve_reference_date(args.reference_date, clock())
        started = time.monotonic()
        summary = run(reference_date, args.warehouse_dir, args.sqlite_path, args.html_path, fetcher, clock)
        duration_ms = round((time.monotonic() - started) * 1000)
    except Exception as exc:
        print(f"pipeline failed: {type(exc).__name__}: {redact(exc)}", file=sys.stderr)
        return 1
    print(f"ok run_id={summary.run_id} snapshot={summary.iceberg_snapshot_id} rows={summary.daily_rows} "
          f"duration_ms={duration_ms} freshness_max={clock().isoformat(timespec='seconds')}")

    if args.serve:
        server = make_server(Path(args.html_path).parent, args.port)
        print(f"serving http://127.0.0.1:{server.server_address[1]}/index.html (read-only)")
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass
        finally:
            server.server_close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
