from __future__ import annotations

# allow: SIZE_OK - Single-file stdlib server entrypoint retained for this safety slice.
import hashlib
import json
import mimetypes
import os
import shutil
import subprocess
import sys
import threading
import time
import uuid
from http import HTTPStatus
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, unquote, urlparse


APP_DIR = Path(__file__).resolve().parent
STATIC_DIR = APP_DIR / "static"
CONFIG_PATH = Path(os.environ.get("STEM_DJ_CONFIG_PATH", str(APP_DIR / "settings.json"))).expanduser()
DEFAULT_LIBRARY_DIR = Path(
    os.environ.get("STEM_DJ_DEFAULT_LIBRARY", str(Path.home() / "Music" / "DJ Library"))
).expanduser()
LOCAL_DEMUCS = APP_DIR / "tools" / "demucs-env" / "Scripts" / "demucs.exe"
AUDIO_EXTENSIONS = {".mp3", ".wav", ".flac", ".m4a", ".aac", ".ogg"}
STEM_NAMES = ("vocals", "drums", "bass", "other")
SERVER_HOST = "127.0.0.1"
SERVER_PORT = 8765
ALLOWED_ORIGINS = frozenset({
    f"http://{SERVER_HOST}:{SERVER_PORT}",
    f"http://localhost:{SERVER_PORT}",
})
ALLOWED_HOSTNAMES = frozenset({"127.0.0.1", "localhost", "[::1]"})
RESCAN_ON_MISS_SECONDS = 5.0
SCAN_DEADLINE_SECONDS = 20
MAX_SCAN_TRACKS = 20000
CANCEL_MESSAGE = "stem 분리를 취소했습니다."
DEMUCS_TIMEOUT_SECONDS = 3600
MAX_JOB_MESSAGE_CHARS = 2000
JOB_RETENTION_SECONDS = 3600
ACTIVE_JOB_STALE_SECONDS = 3600
STALE_JOB_MESSAGE = "stem 분리 작업이 오래 응답하지 않아 중단된 것으로 표시했습니다. 다시 시도해 주세요."
MAX_JSON_BODY = 64 * 1024

TRACKS: dict[str, Path] = {}
TRACKS_LOCK = threading.Lock()
JOBS: dict[str, dict] = {}
JOBS_LOCK = threading.Lock()
SCAN_STATE = {"limited": False, "message": "", "at": float("-inf")}
DEMUCS_SLOT = threading.Semaphore(1)  # Demucs는 CPU·메모리를 크게 쓰므로 한 번에 하나만 실행한다.
JOB_PROCS: dict[str, subprocess.Popen] = {}  # 실행 중인 Demucs 프로세스 (JOBS_LOCK으로 보호)


def ensure_dirs() -> None:
    library_dir().mkdir(parents=True, exist_ok=True)
    stems_dir().mkdir(parents=True, exist_ok=True)


_CONFIG_CACHE: dict = {"key": None, "data": None}


def load_config() -> dict:
    # 스캔 한 번에 트랙 수만큼 호출되므로 파일이 바뀌지 않았으면 다시 읽지 않는다.
    default = {"library": str(DEFAULT_LIBRARY_DIR)}
    try:
        stat = CONFIG_PATH.stat()
    except OSError:
        return default
    key = (str(CONFIG_PATH), stat.st_mtime_ns, stat.st_size, default["library"])
    if _CONFIG_CACHE["key"] == key:
        return _CONFIG_CACHE["data"]
    try:
        data = json.loads(CONFIG_PATH.read_text(encoding="utf-8"))
        result = {"library": data.get("library") or default["library"]}
    except Exception as exc:
        print(
            f"[stem-dj] 설정 파일을 읽을 수 없어 기본 라이브러리를 사용합니다: {CONFIG_PATH} ({exc})",
            file=sys.stderr,
        )
        result = default
    _CONFIG_CACHE["key"] = key
    _CONFIG_CACHE["data"] = result
    return result


def save_config(data: dict) -> None:
    # 임시 파일에 쓴 뒤 교체해, 쓰는 도중 읽히거나 중단돼도 설정이 깨지지 않게 한다.
    tmp = CONFIG_PATH.with_name(CONFIG_PATH.name + ".tmp")
    tmp.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
    os.replace(tmp, CONFIG_PATH)


def library_dir() -> Path:
    return Path(load_config()["library"]).expanduser()


def stems_dir() -> Path:
    return library_dir() / ".stems"


def track_id(path: Path) -> str:
    return hashlib.sha1(str(path.resolve()).encode("utf-8")).hexdigest()[:16]


def path_is_inside(path: Path, root: Path) -> bool:
    try:
        path.resolve().relative_to(root.resolve())
    except ValueError:
        return False
    return True


def scan_library() -> list[dict]:
    base_dir = library_dir()
    try:
        ensure_dirs()
    except OSError:
        # 드라이브 분리 등으로 라이브러리에 접근할 수 없으면 빈 목록과 안내 문구로 응답한다.
        with TRACKS_LOCK:
            TRACKS.clear()
        SCAN_STATE["limited"] = False
        SCAN_STATE["message"] = f"라이브러리 폴더에 접근할 수 없습니다: {base_dir}"
        SCAN_STATE["at"] = time.monotonic()
        return []
    stem_root = stems_dir()
    stem_root_resolved = stem_root.resolve()
    deadline = time.monotonic() + SCAN_DEADLINE_SECONDS
    max_tracks = MAX_SCAN_TRACKS
    tracks = []
    # 스캔 중 다른 요청이 빈 TRACKS를 보지 않도록 지역 dict에 모은 뒤 한 번에 교체한다.
    new_tracks: dict[str, Path] = {}
    limited = False
    try:
        for root, dirnames, filenames in os.walk(base_dir):
            root_path = Path(root)
            if time.monotonic() > deadline or len(tracks) >= max_tracks:
                limited = True
                break
            dirnames[:] = [
                name for name in dirnames
                if not name.startswith(".") and (root_path / name).resolve() != stem_root_resolved
            ]
            for filename in sorted(filenames):
                if time.monotonic() > deadline or len(tracks) >= max_tracks:
                    limited = True
                    break
                path = root_path / filename
                if path.suffix.lower() not in AUDIO_EXTENSIONS:
                    continue
                try:
                    stat = path.stat()
                    tid = track_id(path)
                except OSError:
                    continue  # 읽을 수 없는 파일 1건이 전체 목록을 깨뜨리지 않게 건너뛴다.
                new_tracks[tid] = path
                tracks.append(
                    {
                        "id": tid,
                        "title": path.stem,
                        "filename": path.name,
                        "path": str(path),
                        "size": stat.st_size,
                        "modified": int(stat.st_mtime),
                        "stemReady": stems_ready(tid, stem_root),
                        "url": f"/media?id={tid}",
                    }
                )
    finally:
        with TRACKS_LOCK:
            TRACKS.clear()
            TRACKS.update(new_tracks)
        SCAN_STATE["limited"] = limited
        SCAN_STATE["at"] = time.monotonic()
        SCAN_STATE["message"] = (
            f"라이브러리가 커서 먼저 찾은 {len(tracks)}개만 표시했습니다."
            if limited else ""
        )
    return tracks


def safe_track_path(tid: str) -> Path | None:
    if not isinstance(tid, str) or not tid:
        return None
    with TRACKS_LOCK:
        path = TRACKS.get(tid)
    # 모르는 id마다 전체 스캔하면 잘못된 요청만으로 디스크를 계속 훑게 되므로 간격을 둔다.
    if path is None and time.monotonic() - SCAN_STATE["at"] >= RESCAN_ON_MISS_SECONDS:
        scan_library()
        with TRACKS_LOCK:
            path = TRACKS.get(tid)
    if not path:
        return None
    if not path_is_inside(path, library_dir()):
        return None
    return path


def stem_dir(tid: str, root: Path | None = None) -> Path:
    return (root if root is not None else stems_dir()) / tid


def stems_ready(tid: str, root: Path | None = None) -> bool:
    base = stem_dir(tid, root)
    try:
        return all((base / f"{name}.wav").stat().st_size > 0 for name in STEM_NAMES)
    except OSError:
        return False


def safe_stem_path(tid: str, name: str) -> Path | None:
    if name not in STEM_NAMES or not safe_track_path(tid):
        return None
    path = stem_dir(tid) / f"{name}.wav"
    if not path_is_inside(path, stems_dir()):
        return None
    return path


def stem_payload(tid: str) -> dict:
    ready = stems_ready(tid)
    return {
        "ready": ready,
        "stems": {
            name: f"/stem?id={tid}&name={name}" if ready else None
            for name in STEM_NAMES
        },
    }


def find_demucs() -> str | None:
    if LOCAL_DEMUCS.exists():
        return str(LOCAL_DEMUCS)
    return shutil.which("demucs")


def write_json(handler: SimpleHTTPRequestHandler, data: dict | list, status: int = 200) -> None:
    body = json.dumps(data, ensure_ascii=False).encode("utf-8")
    handler.send_response(status)
    handler.send_header("Content-Type", "application/json; charset=utf-8")
    handler.send_header("Content-Length", str(len(body)))
    handler.end_headers()
    handler.wfile.write(body)


def stream_file(handler: SimpleHTTPRequestHandler, path: Path) -> None:
    if not path.exists() or not path.is_file():
        handler.send_error(HTTPStatus.NOT_FOUND, "file not found")
        return
    ctype = mimetypes.guess_type(str(path))[0] or "application/octet-stream"
    size = path.stat().st_size
    start = 0
    end = size - 1
    range_header = handler.headers.get("Range")
    if range_header and range_header.startswith("bytes="):
        chunk = range_header.split("=", 1)[1].split(",", 1)[0].strip()
        left, _, right = chunk.partition("-")
        # isdigit()만으로는 '²' 같은 유니코드 숫자가 통과해 int()에서 예외가 나므로 ASCII로 제한한다.
        is_num = lambda x: x.isascii() and x.isdigit()
        valid = (is_num(left) or not left) and (is_num(right) or not right) and bool(left or right)
        if valid and not left:
            # suffix range: bytes=-N → 마지막 N바이트
            start = max(0, size - int(right))
        elif valid:
            start = int(left)
            if right:
                end = min(int(right), size - 1)
        if not valid or start > end or start >= size:
            handler.send_response(HTTPStatus.REQUESTED_RANGE_NOT_SATISFIABLE)
            handler.send_header("Content-Range", f"bytes */{size}")
            handler.send_header("Content-Length", "0")
            handler.end_headers()
            return
        handler.send_response(HTTPStatus.PARTIAL_CONTENT)
        handler.send_header("Content-Range", f"bytes {start}-{end}/{size}")
    else:
        handler.send_response(HTTPStatus.OK)
    length = max(0, end - start + 1)
    handler.send_header("Content-Type", ctype)
    handler.send_header("Accept-Ranges", "bytes")
    handler.send_header("Content-Length", str(length))
    handler.end_headers()
    if handler.command == "HEAD":
        return
    try:
        with path.open("rb") as fh:
            fh.seek(start)
            remaining = length
            while remaining > 0:
                data = fh.read(min(1024 * 512, remaining))
                if not data:
                    break
                handler.wfile.write(data)
                remaining -= len(data)
    except ConnectionError:
        pass  # 재생 위치를 옮기면 브라우저가 진행 중인 요청을 끊는다. 정상 동작이므로 조용히 끝낸다.


def kill_process_tree(proc: subprocess.Popen) -> None:
    # Windows의 demucs.exe는 실제 작업을 자식 python 프로세스에 맡기므로 트리 전체를 끝내야 한다.
    if proc.poll() is not None:
        return
    if os.name == "nt":
        subprocess.run(["taskkill", "/PID", str(proc.pid), "/T", "/F"], capture_output=True, check=False)
    else:
        proc.terminate()


def job_cancelled(job_id: str) -> bool:
    with JOBS_LOCK:
        return bool(JOBS.get(job_id, {}).get("cancel"))


def cancel_job(job_id: str) -> bool:
    with JOBS_LOCK:
        job = JOBS.get(job_id)
        if not job or job.get("status") not in ("queued", "running"):
            return False
        job.update(cancel=True, status="error", message=CANCEL_MESSAGE, updated=time.time())
        proc = JOB_PROCS.get(job_id)
    if proc:
        kill_process_tree(proc)
    return True


def stop_all_jobs() -> None:
    with JOBS_LOCK:
        procs = list(JOB_PROCS.values())
    for proc in procs:
        kill_process_tree(proc)


def start_running_job(job_id: str, message: str) -> bool:
    with JOBS_LOCK:
        job = JOBS.get(job_id)
        if not job or job.get("cancel"):
            if job and job.get("cancel"):
                job.update(status="error", message=CANCEL_MESSAGE, updated=time.time())
            return False
        job.update(status="running", message=message, updated=time.time())
        return True


def run_demucs_job(job_id: str, tid: str) -> None:
    purge_old_jobs()  # 오래된 job 정리
    source = safe_track_path(tid)
    if not source:
        set_job(job_id, status="error", message="트랙을 찾을 수 없습니다.")
        return
    demucs = find_demucs()
    if not demucs:
        set_job(
            job_id,
            status="error",
            message="Demucs가 설치되어 있지 않습니다. Python 3.10/3.11 환경에 demucs를 설치한 뒤 다시 실행하세요.",
        )
        return
    out_root = stems_dir() / "_jobs" / job_id
    target = stem_dir(tid)
    target.mkdir(parents=True, exist_ok=True)
    DEMUCS_SLOT.acquire()  # 앞선 작업이 끝날 때까지 queued 상태로 대기
    try:
        if not start_running_job(job_id, "stem 분리 중입니다. 곡 길이에 따라 몇 분 걸릴 수 있습니다."):
            return
        cmd = [demucs, "-n", "htdemucs", "--out", str(out_root), str(source)]
        proc = subprocess.Popen(
            cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            text=True, encoding="utf-8", errors="replace",
            env={**os.environ, "PYTHONIOENCODING": "utf-8"},  # 한글 경로가 든 오류 메시지가 깨지지 않게
        )
        cancelled_on_spawn = False
        with JOBS_LOCK:
            if JOBS.get(job_id, {}).get("cancel"):
                cancelled_on_spawn = True
            else:
                JOB_PROCS[job_id] = proc
        try:
            if cancelled_on_spawn or job_cancelled(job_id):  # 프로세스를 띄우는 사이에 취소됨
                kill_process_tree(proc)
            stdout, stderr = proc.communicate(timeout=DEMUCS_TIMEOUT_SECONDS)
        except subprocess.TimeoutExpired:
            kill_process_tree(proc)
            proc.communicate()
            raise
        finally:
            with JOBS_LOCK:
                JOB_PROCS.pop(job_id, None)
        if job_cancelled(job_id):
            set_job(job_id, status="error", message=CANCEL_MESSAGE)
            return
        if proc.returncode != 0:
            detail = (stderr or stdout or "Demucs 실행 실패").strip()
            set_job(job_id, status="error", message=detail[-MAX_JOB_MESSAGE_CHARS:])
            return
        produced = out_root / "htdemucs" / source.stem
        missing = [name for name in STEM_NAMES if not (produced / f"{name}.wav").exists()]
        if missing:
            set_job(job_id, status="error", message=f"분리 결과 파일 누락: {', '.join(missing)}")
            return
        # 임시 이름으로 모두 복사한 뒤 교체한다. 복사 중이거나 중단된 파일이
        # stems_ready()에 완성본으로 보이지 않게 하기 위함.
        for name in STEM_NAMES:
            shutil.copy2(produced / f"{name}.wav", target / f"{name}.wav.part")
        for name in STEM_NAMES:
            os.replace(target / f"{name}.wav.part", target / f"{name}.wav")
        set_job(job_id, status="done", message="stem 분리가 완료되었습니다.", stems=stem_payload(tid)["stems"])
    except subprocess.TimeoutExpired:
        set_job(job_id, status="error", message="stem 분리가 제한 시간을 넘겨 중단했습니다.")
    except Exception as exc:
        set_job(job_id, status="error", message=str(exc)[-MAX_JOB_MESSAGE_CHARS:])
    finally:
        DEMUCS_SLOT.release()
        shutil.rmtree(out_root, ignore_errors=True)


def set_job(job_id: str, **updates) -> None:
    with JOBS_LOCK:
        job = JOBS.setdefault(job_id, {})
        if job.get("cancel"):
            job.update(status="error", message=CANCEL_MESSAGE, updated=time.time())
            return
        job.update(updates)
        job["updated"] = time.time()


def new_job_id(tid: str) -> str:
    return f"{tid}-{uuid.uuid4().hex}"


def purge_old_jobs() -> None:
    now = time.time()
    terminal_cutoff = now - JOB_RETENTION_SECONDS
    active_cutoff = now - ACTIVE_JOB_STALE_SECONDS
    with JOBS_LOCK:
        stale_terminal = [
            jid for jid, job in JOBS.items()
            if job.get("status") in ("done", "error") and job.get("updated", 0) < terminal_cutoff
        ]
        stale_active = [
            jid for jid, job in JOBS.items()
            if job.get("status") in ("queued", "running") and job.get("updated", 0) < active_cutoff
        ]
        for jid in stale_terminal:
            del JOBS[jid]
        for jid in stale_active:
            job = JOBS[jid]
            job["status"] = "error"
            job["message"] = STALE_JOB_MESSAGE
            job["updated"] = now


class StemDJHandler(SimpleHTTPRequestHandler):
    server_version = "StemDJ/0.1"

    def log_request(self, code="-", size="-") -> None:
        # 재생 중 수없이 나오는 정상 응답은 기록하지 않고 오류(4xx·5xx)만 남긴다.
        status = code.value if isinstance(code, HTTPStatus) else code
        if isinstance(status, int) and status < 400:
            return
        super().log_request(code, size)

    def end_headers(self) -> None:
        # 브라우저가 묵은 JS 모듈을 새 모듈과 섞어 쓰지 않도록 매번 서버에 재확인하게 한다.
        self.send_header("Cache-Control", "no-cache")
        super().end_headers()

    def translate_path(self, path: str) -> str:
        parsed = urlparse(path)
        clean = unquote(parsed.path).lstrip("/")
        if not clean:
            clean = "index.html"
        resolved = (STATIC_DIR / clean).resolve()
        if not resolved.is_relative_to(STATIC_DIR):
            return str(STATIC_DIR / "__traversal_blocked__")  # 존재하지 않는 경로 → 404
        return str(resolved)

    # DNS rebinding 방어: 외부 도메인 이름으로 접근한 요청(Host가 로컬 이름이 아님)을 거부한다.
    def _reject_bad_host(self) -> bool:
        host = (self.headers.get("Host") or "").strip().lower()
        hostname = host if host.endswith("]") else host.rsplit(":", 1)[0]
        if hostname in ALLOWED_HOSTNAMES:
            return False
        self.send_error(HTTPStatus.FORBIDDEN, "host not allowed")
        return True

    def do_HEAD(self) -> None:
        if urlparse(self.path).path in ("/media", "/stem"):
            self.do_GET()  # stream_file이 HEAD 요청에는 본문 없이 헤더만 보낸다
            return
        if self._reject_bad_host():
            return
        super().do_HEAD()

    def do_GET(self) -> None:
        if self._reject_bad_host():
            return
        parsed = urlparse(self.path)
        qs = parse_qs(parsed.query)
        if parsed.path == "/api/library":
            tracks = scan_library()
            write_json(
                self,
                {
                    "library": str(library_dir()),
                    "tracks": tracks,
                    "demucs": bool(find_demucs()),
                    "scanLimited": SCAN_STATE["limited"],
                    "scanMessage": SCAN_STATE["message"],
                },
            )
            return
        if parsed.path == "/api/settings":
            write_json(self, {"library": str(library_dir()), "defaultLibrary": str(DEFAULT_LIBRARY_DIR)})
            return
        if parsed.path == "/api/stems":
            tid = qs.get("id", [""])[0]
            write_json(self, stem_payload(tid) if safe_track_path(tid) else {"ready": False, "stems": {}})
            return
        if parsed.path == "/api/stems/job":
            purge_old_jobs()
            job_id = qs.get("job", [""])[0]
            with JOBS_LOCK:
                job = JOBS.get(job_id, {"status": "missing", "message": "작업을 찾을 수 없습니다."})
            write_json(self, job)
            return
        if parsed.path == "/media":
            path = safe_track_path(qs.get("id", [""])[0])
            stream_file(self, path) if path else self.send_error(HTTPStatus.NOT_FOUND, "track not found")
            return
        if parsed.path == "/stem":
            tid = qs.get("id", [""])[0]
            name = qs.get("name", [""])[0]
            if name not in STEM_NAMES:
                self.send_error(HTTPStatus.BAD_REQUEST, "invalid stem name")
                return
            path = safe_stem_path(tid, name)
            stream_file(self, path) if path else self.send_error(HTTPStatus.NOT_FOUND, "stem not found")
            return
        super().do_GET()

    def _allowed_origins(self) -> set[str]:
        port = getattr(self.server, "server_port", None) or self.server.server_address[1]
        return {
            f"http://127.0.0.1:{port}",
            f"http://localhost:{port}",
            f"http://[::1]:{port}",
        }

    # 상태 변경 POST에 대한 CSRF 방어.
    # 악성 웹페이지가 Content-Type: text/plain(프리플라이트 미유발)으로 로컬 서버에
    # JSON 본문을 보내 설정을 바꾸는 것을 막는다. 정식 UI(동일 출처) 요청만 허용한다.
    def _reject_csrf(self) -> bool:
        origin = self.headers.get("Origin")
        if origin is not None and origin not in self._allowed_origins():
            write_json(self, {"status": "error", "message": "허용되지 않은 출처의 요청입니다."}, 403)
            return True
        ctype = (self.headers.get("Content-Type") or "").split(";", 1)[0].strip().lower()
        if ctype != "application/json":
            write_json(self, {"status": "error", "message": "Content-Type은 application/json이어야 합니다."}, 415)
            return True
        return False

    def _read_json_object(self) -> dict | None:
        """JSON 객체 본문을 읽는다. 실패 시 오류 응답을 보내고 None을 반환한다."""
        try:
            length = int(self.headers.get("Content-Length", "0") or 0)
        except ValueError:
            length = -1
        if length < 0:
            write_json(self, {"status": "error", "message": "Content-Length가 올바르지 않습니다."}, 400)
            return None
        if length > MAX_JSON_BODY:
            write_json(self, {"status": "error", "message": "요청 본문이 너무 큽니다."}, 413)
            return None
        try:
            payload = json.loads(self.rfile.read(length).decode("utf-8") or "{}")
        except (UnicodeDecodeError, json.JSONDecodeError):
            write_json(self, {"status": "error", "message": "JSON 본문을 해석할 수 없습니다."}, 400)
            return None
        if not isinstance(payload, dict):
            write_json(self, {"status": "error", "message": "JSON 객체 본문이 필요합니다."}, 400)
            return None
        return payload

    def do_POST(self) -> None:
        parsed = urlparse(self.path)
        if self._reject_bad_host() or self._reject_csrf():
            return
        if parsed.path == "/api/settings":
            payload = self._read_json_object()
            if payload is None:
                return
            library = payload.get("library")
            if not isinstance(library, str) or not library.strip():
                write_json(self, {"status": "error", "message": "라이브러리 경로가 비어 있습니다."}, 400)
                return
            target = Path(library.strip()).expanduser()
            # 오타·상대 경로로 엉뚱한 곳에 폴더가 생기지 않도록 이미 있는 절대 경로 폴더만 받는다.
            if not target.is_absolute() or not target.is_dir():
                write_json(self, {"status": "error", "message": "존재하는 폴더의 전체 경로를 입력하세요."}, 400)
                return
            try:
                save_config({"library": str(target)})
                ensure_dirs()
            except Exception as exc:
                write_json(self, {"status": "error", "message": str(exc)}, 400)
                return
            write_json(self, {"status": "ok", "library": str(target), "tracks": scan_library()})
            return
        if parsed.path == "/api/stems/cancel":
            payload = self._read_json_object()
            if payload is None:
                return
            job_id = payload.get("job")
            cancelled = isinstance(job_id, str) and cancel_job(job_id)
            write_json(self, {"status": "ok" if cancelled else "missing"})
            return
        if parsed.path != "/api/stems/start":
            self.send_error(HTTPStatus.NOT_FOUND, "not found")
            return
        purge_old_jobs()
        payload = self._read_json_object()
        if payload is None:
            return
        tid = payload.get("id", "")
        if not safe_track_path(tid):
            write_json(self, {"status": "error", "message": "트랙을 찾을 수 없습니다."}, 404)
            return
        if stems_ready(tid):
            write_json(self, {"status": "done", "message": "이미 분리된 stem이 있습니다.", **stem_payload(tid)})
            return
        # 같은 트랙의 작업이 이미 대기·진행 중이면 새로 띄우지 않고 그 작업을 돌려준다
        # (덱에서 곡을 바꿨다 돌아와 다시 누르면 같은 대상 폴더에 중복 복사되는 것을 막음).
        with JOBS_LOCK:
            active = next(
                (
                    (jid, job) for jid, job in JOBS.items()
                    if job.get("track") == tid and job.get("status") in ("queued", "running")
                ),
                None,
            )
            if active:
                job_id, status = active[0], active[1]["status"]
            else:
                job_id, status = new_job_id(tid), "queued"
                JOBS[job_id] = {
                    "status": status, "track": tid,
                    "message": "stem 분리 대기 중입니다.", "updated": time.time(),
                }
        if not active:
            thread = threading.Thread(target=run_demucs_job, args=(job_id, tid), daemon=True)
            thread.start()
        write_json(self, {"status": status, "job": job_id})


class StemDJServer(ThreadingHTTPServer):
    # Windows에서 주소 재사용을 켜면 같은 포트에 서버가 두 개 떠도 오류가 나지 않는다.
    allow_reuse_address = os.name != "nt"


def main() -> None:
    ensure_dirs()
    shutil.rmtree(stems_dir() / "_jobs", ignore_errors=True)  # 이전 실행이 남긴 분리 임시 폴더 정리
    os.chdir(STATIC_DIR)
    try:
        server = StemDJServer((SERVER_HOST, SERVER_PORT), StemDJHandler)
    except OSError as exc:
        print(f"포트 {SERVER_PORT}을 열 수 없습니다. Stem DJ가 이미 실행 중인지 확인하세요. ({exc})", file=sys.stderr)
        raise SystemExit(1)
    print(f"Stem DJ running at http://{SERVER_HOST}:{SERVER_PORT}")
    print(f"Library: {library_dir()}")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        stop_all_jobs()  # 서버를 끄면 실행 중이던 Demucs도 함께 끝낸다


if __name__ == "__main__":
    main()
