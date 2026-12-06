#!/usr/bin/env python3
"""ZCode 模型调用轨迹查看器 · 本地启动器

只读地把 ~/.zcode/cli/{rollout,debug}/model-io-*.jsonl 提供给同目录上一级的 index.html，
并从 ~/.zcode/cli/db/db.sqlite 只读联查会话标题与父子关系。

- 只监听 127.0.0.1，地址里带随机令牌；校验 Host 与 Origin，防 DNS 重绑定。
- 只提供启动时登记的那几个目录里、文件名符合 model-io-*.jsonl 的普通文件；路径经 realpath 复核。
- 不改任何 ZCode 数据，也不写任何文件。

为什么用 Python 而不是 Node：启用透明加密（如蓝盾）的办公电脑按进程名解密，Python 通常在白名单里，
轨迹文件只有它能稳定读成明文，再转发给浏览器。

用法：
    python3 script/serve.py [--dir 轨迹目录]... [--port 端口] [--no-open]
    打包成 App 时（App 把它当子进程起）：--no-open --exit-with-parent
"""

import argparse
import json
import os
import re
import secrets
import sqlite3
import stat
import sys
import threading
import time
import webbrowser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
PAGE = os.path.join(ROOT, "index.html")

# 与 index.html 里 core 的 FILE_NAME_PATTERN / sanitizeSessionSegment 保持一致
TRACE_NAME = re.compile(r"^model-io-([A-Za-z0-9_-]{0,80})\.jsonl$")
MAX_RANGE_BYTES = 64 * 1024 * 1024
SQL_CHUNK = 500

# 只放行页面自己：内联脚本与样式、Blob Worker、同源 fetch。轨迹内容一律按纯文本渲染，
# 这条 CSP 是第二道防线——即使哪天渲染出了漏洞，也加载不了外部资源。
CONTENT_SECURITY_POLICY = (
    "default-src 'none'; "
    "script-src 'unsafe-inline'; "
    "style-src 'unsafe-inline'; "
    "connect-src 'self'; "
    "worker-src blob:; "
    "img-src data:; "
    "base-uri 'none'; "
    "form-action 'none'; "
    "frame-ancestors 'none'"
)


class ApiError(Exception):
    def __init__(self, status, message):
        super().__init__(message)
        self.status = status
        self.message = message


def sanitize_session_segment(value):
    """文件名里的会话段清洗；规则与 index.html 的 sanitizeSessionSegment 相同（与官方面板一致）"""
    return re.sub(r"[^a-zA-Z0-9_-]+", "-", str(value or "")).strip("-")[:80]


def make_roots(extra_dirs, zcode_dir):
    """轨迹目录清单。

    默认的 rollout / debug 不存在不算问题（没开过调试落盘就没有 debug），不提示；
    用户用 --dir 指定却不存在才提示。不存在的目录都留在清单里，只是不去扫。
    """
    candidates = [(os.path.join(zcode_dir, "rollout"), True), (os.path.join(zcode_dir, "debug"), True)]
    candidates.extend((directory, False) for directory in extra_dirs)
    roots = []
    seen = set()
    for directory, is_default in candidates:
        real = os.path.realpath(os.path.abspath(os.path.expanduser(directory)))
        if real in seen:
            continue
        seen.add(real)
        roots.append({"dir": real, "exists": os.path.isdir(real), "default": is_default})
    return roots


def list_sessions(roots):
    """扫描各目录下的轨迹文件。返回 (会话列表, 提示)，单条会话先不带标题。"""
    sessions = []
    notes = []
    for root in roots:
        if not root["exists"]:
            if not root["default"]:
                notes.append("轨迹目录不存在，已跳过：%s" % root["dir"])
            continue
        try:
            with os.scandir(root["dir"]) as iterator:
                entries = sorted(iterator, key=lambda entry: entry.name)
        except OSError as error:
            notes.append("轨迹目录读不了，已跳过：%s（%s）" % (root["dir"], error.strerror or error))
            continue
        for entry in entries:
            match = TRACE_NAME.match(entry.name)
            if not match:
                continue
            try:
                # 软链指向哪里不可控（读取时会被 realpath 复核拒掉），干脆不列
                if entry.is_symlink() or not entry.is_file():
                    continue
                stat = entry.stat()
            except OSError:
                continue
            sessions.append({
                "dir": root["dir"],
                "name": entry.name,
                "sessionId": match.group(1),
                "title": None,
                "parent": None,
                "taskType": None,
                "timeCreated": None,
                "size": stat.st_size,
                "mtime": stat.st_mtime,
            })
    return sessions, notes


def load_titles(db_path, session_ids):
    """只读联查会话库。库不可用时降级为只显示 ID，返回 (标题映射, 提示)。"""
    titles = {}
    if not session_ids:
        return titles, None
    if not os.path.isfile(db_path):
        return titles, "会话库不存在，暂只显示会话 ID：%s" % db_path
    wanted = set(session_ids)
    try:
        connection = sqlite3.connect(Path(db_path).as_uri() + "?mode=ro", uri=True, timeout=3)
    except sqlite3.Error as error:
        return titles, "会话库打不开，暂只显示会话 ID（%s）" % error
    try:
        ids = list(wanted)
        for start in range(0, len(ids), SQL_CHUNK):
            chunk = ids[start:start + SQL_CHUNK]
            placeholders = ",".join("?" * len(chunk))
            # directory 是会话所属的项目目录（界面按它分组）；旧版库没有这些列时退回基础字段
            try:
                cursor = connection.execute(
                    "SELECT id, title, parent_id, task_type, time_created, directory, time_updated"
                    " FROM session WHERE id IN (%s)" % placeholders,
                    chunk,
                )
            except sqlite3.OperationalError:
                cursor = connection.execute(
                    "SELECT id, title, parent_id, task_type, time_created, NULL, NULL"
                    " FROM session WHERE id IN (%s)" % placeholders,
                    chunk,
                )
            for session_id, title, parent, task_type, created, directory, updated in cursor.fetchall():
                key = sanitize_session_segment(session_id)
                if key not in wanted:
                    continue
                titles[key] = {
                    "title": title,
                    "parent": parent or None,
                    "taskType": task_type,
                    "timeCreated": created,
                    "project": directory or None,
                    "timeUpdated": updated,
                }
    except sqlite3.Error as error:
        return titles, "会话库读不了，暂只显示会话 ID（%s）" % error
    finally:
        connection.close()
    return titles, None


def parents_from_agents_dir(agents_dir):
    """会话库里查不到父子关系时的后备：~/.zcode/cli/agents/sess_<父>/agent_<id>/ 对应文件 sess_subagent_agent_<id>。"""
    mapping = {}
    try:
        with os.scandir(agents_dir) as parents:
            for parent in parents:
                if not parent.is_dir() or not parent.name.startswith("sess_"):
                    continue
                try:
                    with os.scandir(parent.path) as agents:
                        for agent in agents:
                            if agent.is_dir() and agent.name.startswith("agent_"):
                                mapping["sess_subagent_" + agent.name] = parent.name
                except OSError:
                    continue
    except OSError:
        pass
    return mapping


class TraceServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True

    def __init__(self, address, roots, db_path, agents_dir, token):
        self.roots = roots
        self.root_by_dir = {root["dir"]: root for root in roots if root["exists"]}
        self.db_path = db_path
        self.agents_dir = agents_dir
        self.token = token
        self.last_activity = time.monotonic()  # 最近一次通过校验的请求；--idle-exit 据此判断还有没有页面开着
        super().__init__(address, TraceHandler)
        port = self.server_address[1]
        self.allowed_hosts = {"127.0.0.1:%d" % port, "localhost:%d" % port}
        self.allowed_origins = {"http://127.0.0.1:%d" % port, "http://localhost:%d" % port}

    def sessions_payload(self):
        sessions, notes = list_sessions(self.roots)
        fallback = parents_from_agents_dir(self.agents_dir) if sessions else {}
        # 父会话的轨迹文件可能已被轮转掉，但库里还有它的项目目录：一并查出来给子代理继承
        titles, note = load_titles(self.db_path, [session["sessionId"] for session in sessions] + list(fallback.values()))
        if note:
            notes.append(note)
        for session in sessions:
            info = titles.get(session["sessionId"])
            if info:
                session.update(info)
            session["parent"] = session["parent"] or fallback.get(session["sessionId"])
            if not session.get("project") and session["parent"]:
                parent_info = titles.get(session["parent"])
                if parent_info:
                    session["project"] = parent_info.get("project")
        return {"sessions": sessions, "notes": notes}

    def resolve_trace(self, directory, name):
        """dir 必须是启动器登记过的目录，name 必须像轨迹文件名；再用 realpath 复核确实落在该目录里。"""
        root = self.root_by_dir.get(directory or "")
        match = TRACE_NAME.match(name or "")
        if root is None or not match:
            raise ApiError(404, "轨迹文件不存在（只提供启动时登记的轨迹目录里的 model-io-*.jsonl）")
        real = os.path.realpath(os.path.join(root["dir"], name))
        if not real.startswith(root["dir"] + os.sep) or not os.path.isfile(real):
            raise ApiError(404, "轨迹文件不存在（可能已被轮转或清理）")
        return real


class TraceHandler(BaseHTTPRequestHandler):
    server_version = "ZTrace/1.0"
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):  # noqa: A002 - BaseHTTPRequestHandler 的固定签名
        # 页面会按 8MB 一块轮询着读，全打出来太吵；只记非 2xx 的
        if len(args) > 1 and not str(args[1]).startswith("2"):
            super().log_message(fmt, *args)

    # ──────────────── 安全检查 ────────────────

    def _token_ok(self, query):
        supplied = self.headers.get("X-Trace-Token") or (query.get("token") or [""])[0]
        return bool(supplied) and secrets.compare_digest(supplied.encode("utf-8"), self.server.token.encode("utf-8"))

    def _peer_ok(self):
        host = (self.headers.get("Host") or "").strip().lower()
        origin = (self.headers.get("Origin") or "").strip().lower()
        return host in self.server.allowed_hosts and (not origin or origin in self.server.allowed_origins)

    # ──────────────── 发送 ────────────────

    def _send_bytes(self, status, body, content_type, extra=None):
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        for key, value in (extra or {}).items():
            self.send_header(key, value)
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def _send_json(self, payload, status=200):
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self._send_bytes(status, body, "application/json; charset=utf-8")

    def _send_no_content(self):
        """心跳应答：没有正文。"""
        self.send_response(204)
        self.end_headers()

    def _send_page(self):
        try:
            with open(PAGE, "rb") as page:
                body = page.read()
        except OSError as error:
            message = "找不到页面文件 %s（%s）" % (PAGE, error.strerror or error)
            return self._send_bytes(500, message.encode("utf-8"), "text/plain; charset=utf-8")
        self._send_bytes(200, body, "text/html; charset=utf-8", {"Content-Security-Policy": CONTENT_SECURITY_POLICY})

    # ──────────────── 路由 ────────────────

    def do_GET(self):
        parsed = urlparse(self.path)
        query = parse_qs(parsed.query)
        try:
            if not self._peer_ok():
                return self._send_json({"error": "forbidden", "message": "只接受通过 127.0.0.1 / localhost 发起的同源请求"}, 403)
            if not self._token_ok(query):
                return self._send_bytes(403, FORBIDDEN_PAGE.encode("utf-8"), "text/html; charset=utf-8")
            self.server.last_activity = time.monotonic()
            if parsed.path == "/api/ping":
                return self._send_no_content()
            if parsed.path == "/":
                return self._send_page()
            if parsed.path == "/api/sessions":
                return self._send_json(self.server.sessions_payload())
            if parsed.path == "/api/stat":
                return self._send_json(self._stat(query))
            if parsed.path == "/api/range":
                return self._range(query)
            return self._send_json({"error": "not_found"}, 404)
        except ApiError as error:
            return self._send_json({"error": "error", "message": error.message}, error.status)
        except (BrokenPipeError, ConnectionResetError):
            # 客户端中途断开（取消加载、切会话）属于正常情况
            return None
        except Exception as error:  # noqa: BLE001 - 单个请求出错不能拖垮服务
            return self._send_json({"error": "internal", "message": str(error)}, 500)

    def do_HEAD(self):
        self.do_GET()

    def _stat(self, query):
        real = self.server.resolve_trace((query.get("dir") or [""])[0], (query.get("name") or [""])[0])
        try:
            stat = os.stat(real)
        except OSError:
            raise ApiError(404, "轨迹文件不存在（可能已被轮转或清理）")
        return {"size": stat.st_size, "mtime": stat.st_mtime}

    def _range(self, query):
        real = self.server.resolve_trace((query.get("dir") or [""])[0], (query.get("name") or [""])[0])
        try:
            size = os.stat(real).st_size
        except OSError:
            raise ApiError(404, "轨迹文件不存在（可能已被轮转或清理）")
        if "offset" in query or "length" in query:
            try:
                offset = int((query.get("offset") or ["0"])[0])
                length = int((query.get("length") or [str(MAX_RANGE_BYTES)])[0])
            except ValueError:
                raise ApiError(400, "offset 与 length 必须是整数")
            if offset < 0 or length < 0:
                raise ApiError(400, "offset 与 length 不能为负")
        else:
            offset, length = self._parse_range_header(size)
        if offset >= size:
            return self._send_json({"error": "range_not_satisfiable", "size": size}, 416)
        end = min(size, offset + min(length, MAX_RANGE_BYTES))
        headers = {
            "Content-Range": "bytes %d-%d/%d" % (offset, end - 1, size),
            "Accept-Ranges": "bytes",
        }
        self.send_response(206)
        self.send_header("Content-Type", "application/octet-stream")
        self.send_header("Content-Length", str(end - offset))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        for key, value in headers.items():
            self.send_header(key, value)
        self.end_headers()
        if self.command == "HEAD":
            return None
        # 分块读写，单次上限 64MB 也不必 whole 进内存
        with open(real, "rb") as handle:
            handle.seek(offset)
            remaining = end - offset
            while remaining > 0:
                chunk = handle.read(min(1024 * 1024, remaining))
                if not chunk:
                    break  # 文件在读取途中被截断：按已读到的算
                self.wfile.write(chunk)
                remaining -= len(chunk)
        return None

    def _parse_range_header(self, size):
        value = self.headers.get("Range")
        match = re.match(r"^bytes=(\d*)-(\d*)$", value or "")
        if not match:
            raise ApiError(400, "需要 offset / length 参数，或 Range: bytes=<起>-<止> 请求头")
        first, last = match.group(1), match.group(2)
        if first == "" and last == "":
            raise ApiError(400, "Range 请求头格式不对")
        if first == "":
            # 后缀形式 bytes=-N：最后 N 个字节
            suffix = min(int(last), size)
            return max(0, size - suffix), suffix
        offset = int(first)
        length = MAX_RANGE_BYTES if last == "" else max(0, int(last) - offset + 1)
        return offset, min(length, MAX_RANGE_BYTES)


FORBIDDEN_PAGE = """<!doctype html>
<html lang="zh-CN"><meta charset="utf-8"><title>需要访问令牌</title>
<body style="font:15px/1.7 -apple-system,'PingFang SC',sans-serif;max-width:34em;margin:12vh auto;padding:0 24px;color:#1a1b1e">
<h1 style="font-size:18px">这个页面需要访问令牌</h1>
<p>轨迹里有你发给模型的全部内容，所以本工具只认启动器打印出来的那条带 <code>token</code> 的地址。</p>
<p>回到终端，用启动器输出的完整地址打开；或者重新运行：</p>
<pre style="background:#f3f4f5;padding:10px 12px;border-radius:8px;overflow:auto">python3 script/serve.py</pre>
</body></html>
"""


def watch_parent(server):
    """启动它的那个进程（查看器 App）一退出，服务就跟着退出，不在后台留进程——哪怕 App 是被强杀的。

    靠的是标准输入上那根管道：写端只有启动它的进程持有，它一退出内核就关掉写端，这里的 read 读到文件结束。
    比盯着进程号可靠：不存在「还没登记，进程就先没了」的空档。"""
    try:
        if stat.S_ISFIFO(os.fstat(0).st_mode):
            os.read(0, 1)  # 阻塞到启动它的进程退出；管道里不该有内容，读到什么都算结束
        else:
            print("--exit-with-parent：启动它的进程要把一根管道接到本进程的标准输入上，现在没有，服务不启动",
                  file=sys.stderr)
            sys.stderr.flush()
            return
        try:
            print("启动它的进程已经退出，服务随之退出")
            sys.stdout.flush()
        except OSError:
            pass  # 读这根管道的 App 已经没了
    finally:
        server.shutdown()


def watch_idle(server, idle_seconds):
    """连续 idle_seconds 秒没有任何通过校验的请求就关掉服务（--idle-exit：没有页面开着时不留后台进程）。"""
    while True:
        time.sleep(max(0.05, min(5, idle_seconds / 4)))
        if time.monotonic() - server.last_activity >= idle_seconds:
            break
    print("已有 %d 秒没有任何请求，服务自动退出" % idle_seconds)
    sys.stdout.flush()
    server.shutdown()


def serve(roots, db_path, agents_dir, port=0, token=None):
    """起服务并返回 (server, url)，调用方负责 serve_forever。"""
    token = token or secrets.token_urlsafe(24)
    server = TraceServer(("127.0.0.1", port), roots, db_path, agents_dir, token)
    url = "http://127.0.0.1:%d/?token=%s" % (server.server_address[1], token)
    missing = [root["dir"] for root in roots if not root["exists"] and not root["default"]]
    print("模型调用轨迹查看器已启动（只读，只监听本机回环地址）")
    if missing:
        print("提示：以下轨迹目录不存在，已跳过：")
        for directory in missing:
            print("  " + directory)
    print("打开：" + url)
    print("停止：按 Ctrl+C")
    sys.stdout.flush()
    return server, url


def main(argv=None):
    parser = argparse.ArgumentParser(description="ZCode 模型调用轨迹查看器的本地只读启动器")
    parser.add_argument("--dir", action="append", default=[], metavar="目录",
                        help="额外加入一个轨迹目录，可以重复（默认只有 ~/.zcode/cli/rollout 与 debug）")
    parser.add_argument("--zcode-dir", default=os.path.join("~", ".zcode", "cli"), metavar="目录",
                        help="ZCode CLI 数据目录（默认 ~/.zcode/cli）")
    parser.add_argument("--port", type=int, default=0, metavar="端口", help="监听端口，默认由系统分配空闲端口")
    parser.add_argument("--no-open", action="store_true", help="不自动打开浏览器")
    parser.add_argument("--idle-exit", type=float, default=0, metavar="秒",
                        help="连续这么多秒没有任何请求就自动退出，0 表示不自动退出")
    parser.add_argument("--exit-with-parent", action="store_true",
                        help="启动它的进程一退出，服务就跟着退出（打包成 App 时用）")
    args = parser.parse_args(argv)
    zcode_dir = os.path.abspath(os.path.expanduser(args.zcode_dir))
    roots = make_roots(args.dir, zcode_dir)
    db_path = os.path.join(zcode_dir, "db", "db.sqlite")
    agents_dir = os.path.join(zcode_dir, "agents")
    server, url = serve(roots, db_path, agents_dir, args.port)
    try:
        if not args.no_open:
            threading.Timer(0.4, lambda: webbrowser.open(url)).start()
        if args.idle_exit > 0:
            threading.Thread(target=watch_idle, args=(server, args.idle_exit), daemon=True).start()
        if args.exit_with_parent:
            threading.Thread(target=watch_parent, args=(server,), daemon=True).start()
        server.serve_forever()
    except KeyboardInterrupt:
        print("\n已停止")
    finally:
        server.server_close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
