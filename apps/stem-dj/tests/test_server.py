from __future__ import annotations

import contextlib
import http.client
import importlib
import io
import json
import os
import socket
import sys
import tempfile
import threading
import time
import unittest
from dataclasses import dataclass
from http.server import ThreadingHTTPServer
from pathlib import Path
from typing import Iterator, Mapping

import server


@dataclass(frozen=True, slots=True)
class ServerFixture:
    root: Path
    library: Path
    config: Path

    @classmethod
    def create(cls) -> "ServerFixture":
        root = Path(tempfile.mkdtemp(prefix="stem-dj-test-"))
        library = root / "library"
        config = root / "settings.json"
        library.mkdir()
        return cls(root=root, library=library, config=config)

    def reset_server(self) -> None:
        server.CONFIG_PATH = self.config
        server.DEFAULT_LIBRARY_DIR = self.library
        server.TRACKS.clear()
        server.JOBS.clear()
        server.SCAN_STATE.update({"limited": False, "message": ""})

    def close(self) -> None:
        for path in sorted(self.root.rglob("*"), reverse=True):
            if path.is_file():
                path.unlink()
            elif path.is_dir():
                path.rmdir()
        self.root.rmdir()

    def assert_inside_root(self, path: Path) -> None:
        path.resolve().relative_to(self.root.resolve())


@contextlib.contextmanager
def temp_fixture() -> Iterator[ServerFixture]:
    fixture = ServerFixture.create()
    try:
        fixture.reset_server()
        yield fixture
    finally:
        fixture.reset_server()
        fixture.close()
        importlib.reload(server)


@dataclass(frozen=True, slots=True)
class HttpResponse:
    status: int
    body: bytes
    headers: dict[str, str]

    def json(self) -> dict:
        return json.loads(self.body.decode("utf-8"))


@dataclass(frozen=True, slots=True)
class HttpRequest:
    method: str
    path: str
    body: Mapping[str, str] | None = None


@contextlib.contextmanager
def running_server() -> Iterator[tuple[ThreadingHTTPServer, str]]:
    httpd = ThreadingHTTPServer(("127.0.0.1", 0), server.StemDJHandler)
    thread = threading.Thread(target=httpd.serve_forever, daemon=True)
    thread.start()
    try:
        host, port = httpd.server_address
        yield httpd, f"{host}:{port}"
    finally:
        httpd.shutdown()
        thread.join(timeout=5)
        httpd.server_close()


def request(address: str, spec: HttpRequest) -> HttpResponse:
    payload = json.dumps(spec.body).encode("utf-8") if spec.body is not None else None
    headers = {"Content-Type": "application/json"} if payload is not None else {}
    conn = http.client.HTTPConnection(address, timeout=5)
    try:
        conn.request(spec.method, spec.path, body=payload, headers=headers)
        res = conn.getresponse()
        return HttpResponse(
            status=res.status,
            body=res.read(),
            headers={name.lower(): value for name, value in res.getheaders()},
        )
    finally:
        conn.close()


def get(address: str, path: str) -> HttpResponse:
    return request(address, HttpRequest(method="GET", path=path))


def post_json(address: str, path: str, body: Mapping[str, str]) -> HttpResponse:
    return request(address, HttpRequest(method="POST", path=path, body=body))


def write_audio(path: Path, content: bytes = b"fake wav") -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(content)
    return path


class TempLibraryHarnessTest(unittest.TestCase):
    def test_harness_keeps_library_and_stems_inside_temp_root(self) -> None:
        # Given
        with temp_fixture() as fixture:
            # When
            server.ensure_dirs()

            # Then
            self.assertEqual(server.library_dir().resolve(), fixture.library.resolve())
            fixture.assert_inside_root(server.stems_dir())
            self.assertTrue(server.stems_dir().exists())

    def test_missing_track_returns_controlled_not_found(self) -> None:
        # Given
        with temp_fixture():
            with running_server() as (_, address):
                # When
                response = get(address, "/media?id=missing")

                # Then
                self.assertEqual(response.status, 404)


class SettingsAndScanTest(unittest.TestCase):
    def test_settings_save_reload_and_scan_skip_stems(self) -> None:
        # Given
        with temp_fixture() as fixture:
            write_audio(fixture.library / "song.wav")
            hidden = server.stems_dir() / "cached.wav"
            write_audio(hidden)

            # When
            with running_server() as (_, address):
                response = get(address, "/api/library")

            # Then
            self.assertEqual(response.status, 200)
            data = response.json()
            self.assertEqual(data["library"], str(fixture.library))
            self.assertEqual([track["filename"] for track in data["tracks"]], ["song.wav"])
            fixture.assert_inside_root(server.CONFIG_PATH)

    def test_empty_settings_payload_leaves_previous_config_unchanged(self) -> None:
        # Given
        with temp_fixture() as fixture:
            server.save_config({"library": str(fixture.library)})

            # When
            with running_server() as (_, address):
                response = post_json(address, "/api/settings", {"library": ""})

            # Then
            self.assertEqual(response.status, 400)
            self.assertEqual(server.library_dir().resolve(), fixture.library.resolve())


class StemRouteSecurityTest(unittest.TestCase):
    def test_valid_stem_streams_from_configured_stem_root(self) -> None:
        # Given
        with temp_fixture() as fixture:
            track = write_audio(fixture.library / "song.wav")
            tid = server.track_id(track)
            write_audio(server.stem_dir(tid) / "vocals.wav", b"vocals")
            for name in ("drums", "bass", "other"):
                write_audio(server.stem_dir(tid) / f"{name}.wav")

            # When
            with running_server() as (_, address):
                response = get(address, f"/stem?id={tid}&name=vocals")

            # Then
            self.assertEqual(response.status, 200)
            self.assertEqual(response.body, b"vocals")

    def test_invalid_stem_inputs_do_not_escape_stem_root(self) -> None:
        # Given
        with temp_fixture() as fixture:
            track = write_audio(fixture.library / "song.wav")
            tid = server.track_id(track)
            write_audio(server.stem_dir(tid) / "vocals.wav")
            outside = fixture.root / "outside.wav"
            write_audio(outside)
            escaped_stem = fixture.library / "outside" / "vocals.wav"
            write_audio(escaped_stem, b"escaped")

            # When
            with running_server() as (_, address):
                invalid_name = get(address, f"/stem?id={tid}&name=../outside")
                missing_id = get(address, "/stem?id=missing&name=vocals")
                traversal_id = get(address, "/stem?id=../outside&name=vocals")

            # Then
            self.assertEqual(invalid_name.status, 400)
            self.assertEqual(missing_id.status, 404)
            self.assertEqual(traversal_id.status, 404)
            self.assertNotEqual(traversal_id.body, b"escaped")


class JobLifecycleTest(unittest.TestCase):
    def test_same_second_job_ids_are_unique(self) -> None:
        # Given
        original_time = server.time.time
        server.time.time = lambda: 1000.0
        try:
            # When
            first = server.new_job_id("track")
            second = server.new_job_id("track")
        finally:
            server.time.time = original_time

        # Then
        self.assertNotEqual(first, second)

    def test_restarting_active_track_reuses_job(self) -> None:
        # Given
        with temp_fixture() as fixture:
            track = write_audio(fixture.library / "song.wav")
            other = write_audio(fixture.library / "other.wav")
            tid, other_tid = server.track_id(track), server.track_id(other)
            original_worker = server.run_demucs_job
            server.run_demucs_job = lambda job_id, track_id: None
            try:
                # When
                with running_server() as (_, address):
                    first = post_json(address, "/api/stems/start", {"id": tid}).json()
                    second = post_json(address, "/api/stems/start", {"id": tid}).json()
                    third = post_json(address, "/api/stems/start", {"id": other_tid}).json()
                    server.set_job(first["job"], status="error")
                    fourth = post_json(address, "/api/stems/start", {"id": tid}).json()
            finally:
                server.run_demucs_job = original_worker

            # Then
            self.assertEqual(first["status"], "queued")
            self.assertEqual(second["job"], first["job"])
            self.assertNotEqual(third["job"], first["job"])
            self.assertNotEqual(fourth["job"], first["job"])
            self.assertEqual(len(server.JOBS), 3)

    def test_purge_old_jobs_removes_terminal_and_errors_stale_active_jobs(self) -> None:
        # Given
        with temp_fixture():
            original_time = server.time.time
            server.time.time = lambda: 10_000.0
            try:
                server.JOBS.update(
                    {
                        "old-done": {"status": "done", "updated": 1.0},
                        "old-error": {"status": "error", "updated": 1.0},
                        "old-queued": {"status": "queued", "updated": 1.0},
                        "old-running": {"status": "running", "updated": 1.0},
                    }
                )

                # When
                server.purge_old_jobs()

                # Then
                self.assertNotIn("old-done", server.JOBS)
                self.assertNotIn("old-error", server.JOBS)
                self.assertEqual(server.JOBS["old-queued"]["status"], "error")
                self.assertEqual(server.JOBS["old-running"]["status"], "error")
            finally:
                server.time.time = original_time

    def test_job_status_read_triggers_stale_cleanup(self) -> None:
        # Given
        with temp_fixture():
            original_time = server.time.time
            server.time.time = lambda: 10_000.0
            try:
                server.JOBS["old-queued"] = {"status": "queued", "updated": 1.0}

                # When
                with running_server() as (_, address):
                    response = get(address, "/api/stems/job?job=old-queued")

                # Then
                self.assertEqual(response.status, 200)
                self.assertEqual(response.json()["status"], "error")
            finally:
                server.time.time = original_time


def raw_request(address: str, method: str, path: str, body: bytes | None = None,
                headers: Mapping[str, str] | None = None) -> HttpResponse:
    conn = http.client.HTTPConnection(address, timeout=5)
    try:
        conn.request(method, path, body=body, headers=dict(headers or {}))
        res = conn.getresponse()
        return HttpResponse(
            status=res.status,
            body=res.read(),
            headers={name.lower(): value for name, value in res.getheaders()},
        )
    finally:
        conn.close()


class RangeRequestTest(unittest.TestCase):
    def _media(self, fixture: ServerFixture, range_header: str) -> HttpResponse:
        track = write_audio(fixture.library / "song.wav", b"0123456789")
        tid = server.track_id(track)
        with running_server() as (_, address):
            return raw_request(address, "GET", f"/media?id={tid}", headers={"Range": range_header})

    def test_suffix_range_returns_last_bytes(self) -> None:
        # Given / When
        with temp_fixture() as fixture:
            response = self._media(fixture, "bytes=-3")

            # Then
            self.assertEqual(response.status, 206)
            self.assertEqual(response.body, b"789")
            self.assertEqual(response.headers["content-range"], "bytes 7-9/10")

    def test_invalid_or_unsatisfiable_ranges_return_416(self) -> None:
        # Given
        with temp_fixture() as fixture:
            for header in ("bytes=abc-def", "bytes=5-2", "bytes=10-", "bytes=-", "bytes=²-"):
                with self.subTest(header=header):
                    # When
                    response = self._media(fixture, header)

                    # Then
                    self.assertEqual(response.status, 416)
                    self.assertEqual(response.headers["content-range"], "bytes */10")


class PostBodyValidationTest(unittest.TestCase):
    def _post(self, address: str, path: str, body: bytes, extra: Mapping[str, str] | None = None) -> HttpResponse:
        headers = {"Content-Type": "application/json", **(extra or {})}
        return raw_request(address, "POST", path, body=body, headers=headers)

    def test_malformed_and_non_object_json_return_400(self) -> None:
        # Given
        with temp_fixture():
            with running_server() as (_, address):
                for path in ("/api/settings", "/api/stems/start"):
                    for body in (b"{not json", b"[]", bytes([0xFF, 0xFE]), b'{"id": [1]}'):
                        with self.subTest(path=path, body=body):
                            # When
                            response = self._post(address, path, body)

                            # Then
                            self.assertIn(response.status, (400, 404))
                            self.assertNotEqual(response.status, 500)

    def test_oversized_body_returns_413(self) -> None:
        # Given
        with temp_fixture():
            with running_server() as (_, address):
                # When
                response = self._post(address, "/api/settings", b"", {"Content-Length": str(server.MAX_JSON_BODY + 1)})

                # Then
                self.assertEqual(response.status, 413)


class TrackIndexSwapTest(unittest.TestCase):
    def test_rescan_keeps_existing_tracks_visible(self) -> None:
        # Given
        with temp_fixture() as fixture:
            track = write_audio(fixture.library / "song.wav")
            tid = server.track_id(track)
            server.scan_library()
            seen_missing = []

            def reader() -> None:
                for _ in range(200):
                    with server.TRACKS_LOCK:
                        if tid not in server.TRACKS:
                            seen_missing.append(True)

            # When
            thread = threading.Thread(target=reader)
            thread.start()
            for _ in range(20):
                server.scan_library()
            thread.join(timeout=5)

            # Then
            self.assertEqual(seen_missing, [])


class ScanResilienceTest(unittest.TestCase):
    def test_empty_stem_files_are_not_ready(self) -> None:
        with temp_fixture() as fixture:
            track = write_audio(fixture.library / "song.wav")
            tid = server.track_id(track)
            for name in server.STEM_NAMES:
                write_audio(server.stem_dir(tid) / f"{name}.wav", b"")
            self.assertFalse(server.stems_ready(tid))

    def test_unreadable_file_is_skipped_not_fatal(self) -> None:
        with temp_fixture() as fixture:
            write_audio(fixture.library / "bad.wav")
            write_audio(fixture.library / "good.wav")
            original = Path.stat

            def flaky(self, *args, **kwargs):
                if self.name == "bad.wav":
                    raise PermissionError("denied")
                return original(self, *args, **kwargs)

            Path.stat = flaky
            try:
                with running_server() as (_, address):
                    response = get(address, "/api/library")
            finally:
                Path.stat = original
            self.assertEqual(response.status, 200)
            self.assertEqual([t["filename"] for t in response.json()["tracks"]], ["good.wav"])

    def test_inaccessible_library_returns_message_instead_of_dropping(self) -> None:
        with temp_fixture() as fixture:
            blocker = write_audio(fixture.root / "blocker")
            fixture.config.write_text(
                json.dumps({"library": str(blocker / "library")}), encoding="utf-8"
            )
            with running_server() as (_, address):
                response = get(address, "/api/library")
            self.assertEqual(response.status, 200)
            data = response.json()
            self.assertEqual(data["tracks"], [])
            self.assertIn("접근할 수 없습니다", data["scanMessage"])


class HardeningTest(unittest.TestCase):
    def test_unknown_ids_do_not_trigger_a_rescan_each_time(self) -> None:
        with temp_fixture() as fixture:
            write_audio(fixture.library / "song.wav")
            calls = []
            original = server.scan_library

            def counting():
                calls.append(1)
                return original()

            server.scan_library = counting
            with running_server() as (_, address):
                for index in range(5):
                    self.assertEqual(get(address, f"/media?id=unknown{index}").status, 404)
            self.assertEqual(len(calls), 1)

    def test_foreign_host_header_is_rejected(self) -> None:
        with temp_fixture():
            with running_server() as (_, address):
                conn = http.client.HTTPConnection(address, timeout=5)
                try:
                    conn.putrequest("GET", "/api/library", skip_host=True)
                    conn.putheader("Host", "evil.example:8765")
                    conn.endheaders()
                    status = conn.getresponse().status
                finally:
                    conn.close()
                self.assertEqual(status, 403)
                self.assertEqual(get(address, "/api/library").status, 200)

    def test_settings_accepts_only_existing_absolute_folder(self) -> None:
        with temp_fixture() as fixture:
            server.save_config({"library": str(fixture.library)})
            missing = fixture.root / "Muisc" / "typo"
            existing = fixture.root / "other"
            existing.mkdir()
            with running_server() as (_, address):
                for bad in (str(missing), "relmusic", None, 123):
                    response = post_json(address, "/api/settings", {"library": bad})
                    self.assertEqual(response.status, 400, bad)
                self.assertFalse(missing.exists())
                self.assertEqual(server.library_dir().resolve(), fixture.library.resolve())
                response = post_json(address, "/api/settings", {"library": str(existing)})
                self.assertEqual(response.status, 200)
                self.assertEqual(server.library_dir().resolve(), existing.resolve())


class RobustnessTest(unittest.TestCase):
    def test_config_is_cached_until_file_changes_and_saved_atomically(self) -> None:
        with temp_fixture() as fixture:
            other = fixture.root / "other"
            other.mkdir()
            server.save_config({"library": str(fixture.library)})
            self.assertEqual(server.library_dir(), fixture.library)
            self.assertIs(server.load_config(), server.load_config())
            server.save_config({"library": str(other)})
            self.assertEqual(server.library_dir(), other)
            self.assertEqual([p.name for p in fixture.root.glob("*.tmp")], [])

    def test_broken_config_falls_back_with_warning(self) -> None:
        with temp_fixture() as fixture:
            fixture.config.write_text("{ broken", encoding="utf-8")
            with contextlib.redirect_stderr(io.StringIO()) as captured:
                self.assertEqual(server.library_dir(), fixture.library)
            self.assertIn("설정 파일을 읽을 수 없어", captured.getvalue())

    def test_client_disconnect_during_stream_is_not_an_error(self) -> None:
        with temp_fixture() as fixture:
            track = write_audio(fixture.library / "big.wav", b"\0" * (8 * 1024 * 1024))
            tid = server.track_id(track)
            with running_server() as (httpd, address):
                errors = []
                httpd.handle_error = lambda request, client: errors.append(client)
                host, port = address.split(":")
                for _ in range(3):
                    sock = socket.create_connection((host, int(port)))
                    sock.sendall(f"GET /media?id={tid} HTTP/1.1\r\nHost: {address}\r\n\r\n".encode())
                    sock.recv(1024)
                    sock.close()
                time.sleep(1)
            self.assertEqual(errors, [])

    @unittest.skipUnless(os.name == "nt", "Windows 전용 동작")
    def test_second_server_on_same_port_is_refused(self) -> None:
        first = server.StemDJServer(("127.0.0.1", 0), server.StemDJHandler)
        try:
            with self.assertRaises(OSError):
                server.StemDJServer(first.server_address, server.StemDJHandler).server_close()
        finally:
            first.server_close()


class RemainingItemsTest(unittest.TestCase):
    def test_head_media_returns_headers_without_body(self) -> None:
        with temp_fixture() as fixture:
            track = write_audio(fixture.library / "song.wav", b"0123456789")
            tid = server.track_id(track)
            with running_server() as (_, address):
                response = request(address, HttpRequest(method="HEAD", path=f"/media?id={tid}"))
                missing = request(address, HttpRequest(method="HEAD", path="/media?id=missing"))
            self.assertEqual(response.status, 200)
            self.assertEqual(response.headers["content-length"], "10")
            self.assertEqual(response.body, b"")
            self.assertEqual(missing.status, 404)

    def test_scan_is_not_cut_off_at_the_old_2000_track_limit(self) -> None:
        with temp_fixture() as fixture:
            for index in range(2050):
                write_audio(fixture.library / f"t{index:04d}.mp3", b"x")
            tracks = server.scan_library()
            self.assertEqual(len(tracks), 2050)
            self.assertFalse(server.SCAN_STATE["limited"])

    def test_cancel_unknown_or_finished_job_reports_missing(self) -> None:
        with temp_fixture():
            server.JOBS["done-job"] = {"status": "done", "updated": time.time()}
            with running_server() as (_, address):
                unknown = post_json(address, "/api/stems/cancel", {"job": "nope"})
                finished = post_json(address, "/api/stems/cancel", {"job": "done-job"})
            self.assertEqual(unknown.json()["status"], "missing")
            self.assertEqual(finished.json()["status"], "missing")
            self.assertEqual(server.JOBS["done-job"]["status"], "done")

    @unittest.skipUnless(os.name == "nt", "가짜 Demucs를 .cmd로 만든다")
    def test_cancel_stops_running_demucs_process_tree(self) -> None:
        with temp_fixture() as fixture:
            track = write_audio(fixture.library / "song.wav")
            tid = server.track_id(track)
            # 콘솔 코드페이지(CP949/CP65001)와 무관하게 한글 사용자 경로의 python을 실행하도록
            # 경로는 환경변수로 넘기고 배치 파일 본문은 순수 ASCII로 작성한다.
            fake = fixture.root / "fake-demucs.cmd"
            fake.write_text(
                '@echo off\r\n"%STEM_DJ_TEST_PYTHON%" -c "import time; time.sleep(60)"\r\n',
                encoding="ascii",
            )
            prev_env = os.environ.get("STEM_DJ_TEST_PYTHON")
            os.environ["STEM_DJ_TEST_PYTHON"] = sys.executable
            server.find_demucs = lambda: str(fake)
            try:
                with running_server() as (_, address):
                    job_id = post_json(address, "/api/stems/start", {"id": tid}).json()["job"]
                    deadline = time.time() + 10
                    while time.time() < deadline and job_id not in server.JOB_PROCS:
                        time.sleep(0.05)
                    self.assertIn(job_id, server.JOB_PROCS)
                    time.sleep(1.5)  # 가짜 Demucs가 즉시 죽지 않고 실제로 돌고 있어야 취소 검증이 의미 있다
                    self.assertIsNone(server.JOB_PROCS[job_id].poll())
                    started = time.time()
                    cancelled = post_json(address, "/api/stems/cancel", {"job": job_id})
                    self.assertEqual(cancelled.json()["status"], "ok")
                    # 자식 python까지 끝나야 작업 스레드가 슬롯을 놓는다(60초 sleep을 기다리지 않음).
                    self.assertTrue(server.DEMUCS_SLOT.acquire(timeout=15))
                    server.DEMUCS_SLOT.release()
                    self.assertLess(time.time() - started, 15)
                    state = get(address, f"/api/stems/job?job={job_id}").json()
                self.assertEqual(state["status"], "error")
                self.assertEqual(state["message"], server.CANCEL_MESSAGE)
                self.assertFalse(server.stems_ready(tid))
            finally:
                if prev_env is None:
                    os.environ.pop("STEM_DJ_TEST_PYTHON", None)
                else:
                    os.environ["STEM_DJ_TEST_PYTHON"] = prev_env

    def test_cancel_race_never_reverts_job_to_running(self) -> None:
        with temp_fixture() as fixture:
            track = write_audio(fixture.library / "song.wav")
            tid = server.track_id(track)
            job_id = server.new_job_id(tid)
            server.JOBS[job_id] = {
                "status": "queued",
                "track": tid,
                "message": "대기 중",
                "updated": time.time(),
            }
            self.assertTrue(server.cancel_job(job_id))
            # 취소 직후 뒤늦게 시작 전이나 set_job 갱신이 들어와도 running으로 되살아나지 않아야 한다.
            self.assertFalse(server.start_running_job(job_id, "stem 분리 중"))
            server.set_job(job_id, status="running", message="덮어쓰기 시도")
            self.assertEqual(server.JOBS[job_id]["status"], "error")
            self.assertEqual(server.JOBS[job_id]["message"], server.CANCEL_MESSAGE)

            # 죽은 작업이 재사용되지 않고 새 작업이 발급되는지 확인
            original_worker = server.run_demucs_job
            server.run_demucs_job = lambda jid, track_id: None
            try:
                with running_server() as (_, address):
                    restarted = post_json(address, "/api/stems/start", {"id": tid}).json()
            finally:
                server.run_demucs_job = original_worker
            self.assertNotEqual(restarted["job"], job_id)
            self.assertEqual(restarted["status"], "queued")

    def test_csrf_allows_matching_server_port_origin_and_blocks_mismatched_origins(self) -> None:
        with temp_fixture():
            with running_server() as (httpd, address):
                port = httpd.server_address[1]
                payload = json.dumps({"job": "none"}).encode("utf-8")
                for allowed in (f"http://127.0.0.1:{port}", f"http://localhost:{port}", f"http://[::1]:{port}"):
                    res = raw_request(
                        address, "POST", "/api/stems/cancel", body=payload,
                        headers={"Content-Type": "application/json", "Origin": allowed},
                    )
                    self.assertEqual(res.status, 200, allowed)
                for blocked in (f"http://127.0.0.1:{port + 1}", "http://evil.example"):
                    res = raw_request(
                        address, "POST", "/api/stems/cancel", body=payload,
                        headers={"Content-Type": "application/json", "Origin": blocked},
                    )
                    self.assertEqual(res.status, 403, blocked)

    def test_scan_library_does_not_stat_config_per_track(self) -> None:
        with temp_fixture() as fixture:
            server.save_config({"library": str(fixture.library)})
            for index in range(40):
                write_audio(fixture.library / f"track-{index:02d}.mp3", b"audio")
            config_stats = 0
            original_stat = Path.stat
            config_resolved = fixture.config.resolve()

            def counting_stat(path_obj: Path, *args, **kwargs):
                nonlocal config_stats
                if path_obj == fixture.config or path_obj == config_resolved:
                    config_stats += 1
                return original_stat(path_obj, *args, **kwargs)

            Path.stat = counting_stat
            try:
                tracks = server.scan_library()
            finally:
                Path.stat = original_stat
            self.assertEqual(len(tracks), 40)
            self.assertLessEqual(config_stats, 4)


if __name__ == "__main__":
    unittest.main()
