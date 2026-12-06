# -*- coding: utf-8 -*-
"""启动器 script/serve.py 的接口测试。

临时文件一律建在项目内的 tests/.tmp/ 下（不用系统临时目录），跑完即删。

    python3 -m unittest tests/test_serve.py
"""

import http.client
import io
import json
import os
import shutil
import signal
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from contextlib import redirect_stdout
from urllib.parse import parse_qs, quote, urlparse

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
TMP_ROOT = os.path.join(HERE, ".tmp")
TOKEN = "unit-test-token-0123456789"

sys.dont_write_bytecode = True  # 不在 script/ 下留 __pycache__
sys.path.insert(0, os.path.join(ROOT, "script"))
import serve  # noqa: E402

# 这些用例会故意打出大量 4xx，访问日志就不往测试输出里刷了
serve.TraceHandler.log_message = lambda self, fmt, *args: None

MAIN = b'{"type":"model_io","requestId":"r1","note":"alpha"}\n{"type":"model_io","requestId":"r2","note":"beta"}\n'
CHILD = b'{"type":"model_io","requestId":"c1"}\n'
ORPHAN = b'{"type":"model_io","requestId":"o1"}\n'


class Workspace:
    """一处隔离的假环境：轨迹目录、会话库、agents 目录、目录外的密文件。"""

    def __init__(self, base):
        self.base = base
        self.rollout = os.path.join(base, "rollout")
        self.debug = os.path.join(base, "debug")  # 故意不创建：验证缺失目录只是提示
        self.missing = os.path.join(base, "no-such-dir")
        self.agents = os.path.join(base, "agents")
        os.makedirs(self.rollout)
        os.makedirs(os.path.join(self.agents, "sess_main", "agent_orphan"))
        self.write(os.path.join(self.rollout, "model-io-sess_main.jsonl"), MAIN)
        self.write(os.path.join(self.rollout, "model-io-sess_subagent_agent_child.jsonl"), CHILD)
        self.write(os.path.join(self.rollout, "model-io-sess_subagent_agent_orphan.jsonl"), ORPHAN)
        self.write(os.path.join(self.rollout, "model-io-no-session.jsonl"), b'{"type":"model_io"}\n')
        self.write(os.path.join(self.rollout, "notes.txt"), b"not a trace")
        self.write(os.path.join(self.rollout, "other-sess_x.jsonl"), b"wrong prefix")
        os.makedirs(os.path.join(self.rollout, "model-io-dir.jsonl"))  # 同名目录不算
        self.secret = os.path.join(base, "secret.jsonl")
        self.write(self.secret, b"top secret")
        self.link = os.path.join(self.rollout, "model-io-sess_link.jsonl")
        os.symlink(self.secret, self.link)

    @staticmethod
    def write(path, data):
        with open(path, "wb") as handle:
            handle.write(data)

    def make_db(self):
        """最小化的 session 表：只建启动器会读的那几列"""
        path = os.path.join(self.base, "db.sqlite")
        connection = sqlite3.connect(path)
        connection.execute(
            "CREATE TABLE session (id TEXT PRIMARY KEY, title TEXT, parent_id TEXT, task_type TEXT, time_created INTEGER)"
        )
        connection.executemany(
            "INSERT INTO session (id, title, parent_id, task_type, time_created) VALUES (?, ?, ?, ?, ?)",
            [
                ("sess_main", "主会话标题", None, "interactive", 1796356272255),
                ("sess_subagent_agent_child", "子代理首条提示", "sess_main", "subagent_child", 1796356404749),
                ("sess/with odd chars", "不该被匹配到", None, "interactive", 1),
            ],
        )
        connection.commit()
        connection.close()
        return path


class Client:
    def __init__(self, port):
        self.port = port

    def get(self, path, headers=None, method="GET"):
        connection = http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)
        try:
            connection.request(method, path, headers=headers or {})
            response = connection.getresponse()
            return response.status, dict(response.getheaders()), response.read()
        finally:
            connection.close()


class ServeApiTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        os.makedirs(TMP_ROOT, exist_ok=True)
        cls.base = tempfile.mkdtemp(prefix="serve-", dir=TMP_ROOT)
        cls.workspace = Workspace(cls.base)
        cls.db = cls.workspace.make_db()
        roots = serve.make_roots([cls.workspace.missing], cls.base)
        cls.server = serve.TraceServer(
            ("127.0.0.1", 0), roots, cls.db, cls.workspace.agents, TOKEN,
        )
        cls.port = cls.server.server_address[1]
        cls.client = Client(cls.port)
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.server.server_close()
        cls.thread.join(5)
        shutil.rmtree(cls.base, ignore_errors=True)
        try:
            os.rmdir(TMP_ROOT)
        except OSError:
            pass

    def auth(self, **extra):
        headers = {"X-Trace-Token": TOKEN}
        headers.update(extra)
        return headers

    # ──────────────── 令牌 / Host / Origin ────────────────

    def test_page_needs_token(self):
        status, headers, body = self.client.get("/")
        self.assertEqual(status, 403)
        self.assertIn("访问令牌", body.decode("utf-8"))
        status, _, _ = self.client.get("/?token=wrong")
        self.assertEqual(status, 403)
        status, _, _ = self.client.get("/api/sessions")
        self.assertEqual(status, 403)

    def test_page_served_with_token_in_query_or_header(self):
        status, headers, body = self.client.get("/?token=" + TOKEN)
        self.assertEqual(status, 200)
        self.assertTrue(body.startswith(b"<!doctype html>"))
        self.assertIn("text/html", headers["Content-Type"])
        self.assertIn("script-src 'unsafe-inline'", headers["Content-Security-Policy"])
        self.assertIn("default-src 'none'", headers["Content-Security-Policy"])
        self.assertEqual(headers["Cache-Control"], "no-store")
        self.assertEqual(int(headers["Content-Length"]), len(body))
        status, _, body2 = self.client.get("/", headers=self.auth())
        self.assertEqual(status, 200)
        self.assertEqual(body, body2)

    def test_token_must_match_exactly(self):
        status, _, _ = self.client.get("/", headers={"X-Trace-Token": TOKEN[:-1]})
        self.assertEqual(status, 403)
        status, _, _ = self.client.get("/", headers={"X-Trace-Token": TOKEN + "x"})
        self.assertEqual(status, 403)
        # 非 ASCII 令牌不能让比较函数抛异常（HTTP 头只收 Latin-1，所以走查询参数）
        status, _, _ = self.client.get("/?token=%E4%BB%A4%E7%89%8C")
        self.assertEqual(status, 403)

    def test_host_header_is_checked(self):
        status, _, _ = self.client.get("/api/sessions", headers=self.auth(Host="evil.example.com"))
        self.assertEqual(status, 403)
        status, _, body = self.client.get("/api/sessions", headers=self.auth(Host="127.0.0.1:%d" % self.port))
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(body)["sessions"][0]["name"], "model-io-no-session.jsonl")

    def test_origin_is_checked(self):
        status, _, _ = self.client.get("/api/sessions", headers=self.auth(Origin="http://evil.example.com"))
        self.assertEqual(status, 403)
        status, _, _ = self.client.get("/api/sessions", headers=self.auth(Origin="null"))
        self.assertEqual(status, 403)
        status, _, _ = self.client.get(
            "/api/sessions", headers=self.auth(Origin="http://127.0.0.1:%d" % self.port),
        )
        self.assertEqual(status, 200)

    def test_ping_is_the_heartbeat_and_needs_token(self):
        status, _, _ = self.client.get("/api/ping")
        self.assertEqual(status, 403)
        status, headers, body = self.client.get("/api/ping", headers=self.auth())
        self.assertEqual((status, body), (204, b""))

    # ──────────────── 会话列表 ────────────────

    def sessions(self):
        status, _, body = self.client.get("/api/sessions", headers=self.auth())
        self.assertEqual(status, 200)
        return json.loads(body)

    def test_sessions_lists_only_trace_files_with_titles_and_parents(self):
        payload = self.sessions()
        by_id = {session["sessionId"]: session for session in payload["sessions"]}
        self.assertEqual(
            sorted(by_id),
            ["no-session", "sess_main", "sess_subagent_agent_child", "sess_subagent_agent_orphan"],
        )
        main = by_id["sess_main"]
        self.assertEqual(main["title"], "主会话标题")
        self.assertEqual(main["taskType"], "interactive")
        self.assertEqual(main["timeCreated"], 1796356272255)
        self.assertIsNone(main["parent"])
        self.assertEqual(main["size"], len(MAIN))
        self.assertEqual(main["dir"], os.path.realpath(self.workspace.rollout))
        child = by_id["sess_subagent_agent_child"]
        self.assertEqual(child["parent"], "sess_main")
        self.assertEqual(child["title"], "子代理首条提示")
        # 会话库里没有它：标题为空，父子关系退回 agents 目录
        orphan = by_id["sess_subagent_agent_orphan"]
        self.assertIsNone(orphan["title"])
        self.assertEqual(orphan["parent"], "sess_main")
        self.assertIsNone(by_id["no-session"]["title"])
        self.assertNotIn("sess_link", by_id)  # 软链不列
        # 默认目录（base/debug）不存在不提示；--dir 指定的目录不存在才提示
        self.assertEqual(payload["notes"], ["轨迹目录不存在，已跳过：%s" % os.path.realpath(self.workspace.missing)])

    def test_sessions_degrades_without_db(self):
        sessions, notes = serve.list_sessions(serve.make_roots([], self.base))
        titles, note = serve.load_titles(os.path.join(self.base, "absent.sqlite"), [s["sessionId"] for s in sessions])
        self.assertEqual(titles, {})
        self.assertIn("会话库不存在", note)
        self.assertEqual(serve.load_titles(self.db, []), ({}, None))

    # ──────────────── stat / range ────────────────

    def scope(self, name="model-io-sess_main.jsonl", directory=None):
        return "dir=%s&name=%s" % (
            quote(self.workspace.rollout if directory is None else directory, safe=""), quote(name, safe=""),
        )

    def test_stat_reports_size_and_mtime(self):
        status, _, body = self.client.get("/api/stat?" + self.scope(), headers=self.auth())
        self.assertEqual(status, 200)
        stat = json.loads(body)
        self.assertEqual(stat["size"], len(MAIN))
        self.assertGreater(stat["mtime"], 1_600_000_000)

    def test_range_returns_exact_bytes(self):
        cut = MAIN.index(b"\n") + 1
        status, headers, body = self.client.get(
            "/api/range?%s&offset=%d&length=%d" % (self.scope(), cut, len(MAIN) - cut), headers=self.auth(),
        )
        self.assertEqual(status, 206)
        self.assertEqual(body, MAIN[cut:])
        self.assertEqual(headers["Content-Range"], "bytes %d-%d/%d" % (cut, len(MAIN) - 1, len(MAIN)))
        self.assertEqual(int(headers["Content-Length"]), len(MAIN) - cut)
        self.assertEqual(headers["Content-Type"], "application/octet-stream")

    def test_range_is_clamped_to_file_end(self):
        status, _, body = self.client.get("/api/range?%s&offset=10&length=999999" % self.scope(), headers=self.auth())
        self.assertEqual(status, 206)
        self.assertEqual(body, MAIN[10:])

    def test_range_supports_range_header(self):
        status, headers, body = self.client.get("/api/range?" + self.scope(), headers=self.auth(Range="bytes=0-9"))
        self.assertEqual((status, body, headers["Content-Range"]), (206, MAIN[:10], "bytes 0-9/%d" % len(MAIN)))

    def test_range_rejects_bad_requests(self):
        cases = [
            ("/api/range?%s&offset=%d&length=4" % (self.scope(), len(MAIN)), 416),  # 起点等于文件长度
            ("/api/range?%s&offset=99999&length=4" % self.scope(), 416),
            ("/api/range?%s&offset=-1&length=4" % self.scope(), 400),
            ("/api/range?%s&offset=abc&length=4" % self.scope(), 400),
            ("/api/range?" + self.scope(), 400),  # 既无参数也无 Range 头
        ]
        for path, expected in cases:
            status, _, _ = self.client.get(path, headers=self.auth())
            self.assertEqual(status, expected, path)
        # 开放式区间 bytes=5- 合法；单位不是 bytes 的不收
        status, _, body = self.client.get("/api/range?" + self.scope(), headers=self.auth(Range="bytes=5-"))
        self.assertEqual((status, body), (206, MAIN[5:]))
        status, _, body = self.client.get("/api/range?" + self.scope(), headers=self.auth(Range="bytes=-5"))
        self.assertEqual((status, body), (206, MAIN[-5:]))
        status, _, _ = self.client.get("/api/range?" + self.scope(), headers=self.auth(Range="chunks=5-9"))
        self.assertEqual(status, 400)

    # ──────────────── 路径安全 ────────────────

    def test_only_registered_dirs_and_trace_names_are_served(self):
        attempts = [
            "/api/range?" + self.scope("../secret.jsonl"),
            "/api/range?" + self.scope("secret.jsonl"),
            "/api/range?" + self.scope("other-sess_x.jsonl"),
            "/api/range?" + self.scope("notes.txt"),
            "/api/range?" + self.scope("model-io-dir.jsonl"),
            "/api/range?" + self.scope("model-io-sess_main.jsonl", directory=self.base),
            "/api/range?" + self.scope("model-io-sess_main.jsonl", directory=""),
            "/api/range?" + self.scope("model-io-sess_link.jsonl"),  # 软链指向目录外
        ]
        for path in attempts:
            status, _, body = self.client.get(path, headers=self.auth())
            self.assertEqual(status, 404, path)
            self.assertNotIn(b"top secret", body)
        # 目录参数里带路径穿越也不会落到别处
        traversed = "/api/range?" + self.scope("model-io-sess_main.jsonl", directory=self.workspace.rollout + "/../..")
        status, _, _ = self.client.get(traversed, headers=self.auth())
        self.assertEqual(status, 404)

    def test_unknown_route_is_404(self):
        status, _, _ = self.client.get("/api/nothing", headers=self.auth())
        self.assertEqual(status, 404)
        status, _, _ = self.client.get("/index.html", headers=self.auth())
        self.assertEqual(status, 404)

    def test_head_has_no_body(self):
        status, headers, body = self.client.get("/?token=" + TOKEN, method="HEAD")
        self.assertEqual((status, body), (200, b""))
        self.assertEqual(int(headers["Content-Length"]), os.path.getsize(serve.PAGE))

    # ──────────────── 纯函数 ────────────────

    def test_sanitize_session_segment_matches_official(self):
        cases = {
            "sess_00000000-0000-4000-8000-000000000000": "sess_00000000-0000-4000-8000-000000000000",
            "a b/c": "a-b-c",
            "--lead--": "lead",
            "中文": "",
            "": "",
            None: "",
            "x" * 100: "x" * 80,
        }
        for value, expected in cases.items():
            self.assertEqual(serve.sanitize_session_segment(value), expected, repr(value))

    def test_make_roots_dedupes_and_keeps_missing(self):
        roots = serve.make_roots([self.workspace.rollout, self.workspace.rollout + "/"], self.base)
        dirs = [root["dir"] for root in roots]
        self.assertEqual(dirs, [os.path.realpath(self.workspace.rollout), os.path.realpath(self.workspace.debug)])
        self.assertEqual([root["exists"] for root in roots], [True, False])


class StartUpTest(unittest.TestCase):
    """起进程层面的检查：打印的地址能直接用，令牌真的挡住了接口。"""

    @classmethod
    def setUpClass(cls):
        os.makedirs(TMP_ROOT, exist_ok=True)
        cls.base = tempfile.mkdtemp(prefix="startup-", dir=TMP_ROOT)
        cls.workspace = Workspace(cls.base)
        cls.db = cls.workspace.make_db()

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(cls.base, ignore_errors=True)
        try:
            os.rmdir(TMP_ROOT)
        except OSError:
            pass

    def test_serve_prints_a_working_url_and_stays_on_loopback(self):
        captured = io.StringIO()
        with redirect_stdout(captured):
            server, url = serve.serve(serve.make_roots([self.workspace.missing], self.base), self.db, self.workspace.agents)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            self.assertRegex(url, r"^http://127\.0\.0\.1:\d+/\?token=[A-Za-z0-9_-]{32}$")
            self.assertEqual(server.server_address[0], "127.0.0.1")
            self.assertIn(url, captured.getvalue())
            self.assertIn("已跳过", captured.getvalue())
            client = Client(server.server_address[1])
            status, _, _ = client.get("/api/sessions")
            self.assertEqual(status, 403)
            status, _, body = client.get("/api/sessions", headers={"X-Trace-Token": server.token})
            self.assertEqual(status, 200)
            self.assertEqual(len(json.loads(body)["sessions"]), 4)  # 软链不算
        finally:
            server.shutdown()
            thread.join(5)
            server.server_close()

    def test_command_line_starts_and_serves(self):
        process = subprocess.Popen(
            [sys.executable, "-B", os.path.join(ROOT, "script", "serve.py"),
             "--zcode-dir", self.base, "--dir", self.workspace.missing, "--no-open"],
            stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
        )
        try:
            url = ""
            for _ in range(20):
                line = process.stdout.readline()
                if not line:
                    self.fail("启动器提前退出：" + process.stderr.read())
                if line.startswith("打开："):
                    url = line.strip().split("打开：", 1)[1]
                    break
            self.assertRegex(url, r"^http://127\.0\.0\.1:\d+/\?token=\S+$")
            parsed = urlparse(url)
            client = Client(parsed.port)
            status, _, body = client.get(parsed.path + "?" + parsed.query)
            self.assertEqual(status, 200)
            self.assertTrue(body.startswith(b"<!doctype html>"))
            status, _, body = client.get("/api/sessions", headers={"X-Trace-Token": parse_qs(parsed.query)["token"][0]})
            payload = json.loads(body)
            self.assertEqual(status, 200)
            self.assertTrue(any("no-such-dir" in note for note in payload["notes"]))
        finally:
            process.terminate()
            process.wait(5)
            process.stdout.close()
            process.stderr.close()

    def test_exit_with_parent_ends_server_once_the_launcher_disappears(self):
        """App 把服务当子进程起并带 --exit-with-parent：App 退出（包括被强杀）之后，服务不能留在后台。"""
        # 启动它的进程把一根管道接到服务的标准输入上（写端只有它持有）：它一退出，服务读到文件结束就退出
        launcher = "\n".join([
            "import subprocess, sys",
            "server = subprocess.Popen(sys.argv[1:], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True)",
            "for line in server.stdout:",
            "    if line.startswith('打开：'):",
            "        print(server.pid, line.strip().split('打开：', 1)[1], flush=True)",
            "        break",
        ])

        def start(*options):
            # 起服务的那个进程读到地址就退出，服务被过继给 launchd；返回 (服务的 pid, 地址)
            process = subprocess.Popen(
                [sys.executable, "-c", launcher, sys.executable, "-B", os.path.join(ROOT, "script", "serve.py"),
                 "--zcode-dir", self.base, "--no-open", *options],
                stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
            )
            try:
                output, errors = process.communicate(timeout=20)
            finally:
                if process.poll() is None:
                    process.kill()
            fields = output.split()
            self.assertEqual(process.returncode, 0, output + errors)
            self.assertEqual(len(fields), 2, output + errors)
            return int(fields[0]), fields[1]

        def alive(pid):
            try:
                os.kill(pid, 0)
            except ProcessLookupError:
                return False
            return True

        # 对照组：不带这个参数，同样的方式起的服务一直留着
        pid, url = start()
        try:
            status, _, _ = Client(urlparse(url).port).get("/api/ping")
            self.assertEqual(status, 403)  # 还在服务（没带令牌，所以是 403）
            time.sleep(1.5)
            self.assertTrue(alive(pid), "对照组的服务不该自己退出")
        finally:
            if alive(pid):
                os.kill(pid, signal.SIGTERM)

        pid, url = start("--exit-with-parent")
        deadline = time.monotonic() + 5
        while alive(pid) and time.monotonic() < deadline:
            time.sleep(0.1)
        self.assertFalse(alive(pid), "启动它的进程已经退出，带 --exit-with-parent 的服务 5 秒后还在")


if __name__ == "__main__":
    unittest.main()
