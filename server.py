#!/usr/bin/env python3
"""一键本地/容器服务器：托管 dist 静态发布件，并为值班发布端提供模拟发布 API。

- GET  /                         公众看图页（dist/index.html）
- GET  /publisher.html           值班发布端
- GET  /data/...                 两个批次的发布数据（构建产物）
- POST /api/login                模拟值班登录（测试账号 duty / Duty@2026）
- GET  /api/state                当前生效指针、发布事件、关键文件字节数
- POST /api/publish              值班员签发批次 {batch: open|closed}（需登录令牌）
- GET  /api/ramp                 观众只读：二楼活动坡板公布状态（no-store，免登录）
- POST /api/ramp                 值班员公布坡板 {rampDeployed: bool}（需登录令牌）
- GET  /api/handover             完整制图交接与审定台账（需登录令牌；读 materials/，不在 dist）

纯静态托管（如 `vite preview` 或任意静态站点）下没有这些 API，发布端会降级为
“查看两批次清单 + 按 README 用构建脚本切换目录”，公众看图页本身不依赖 API。
"""
from __future__ import annotations

import argparse
import json
import sys
import threading
from datetime import datetime, timezone, timedelta
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlparse

ROOT = Path(__file__).resolve().parent
sys.path.insert(0, str(ROOT / "scripts"))
from release_lib import handover_report, dumps  # noqa: E402

TEST_ACCOUNT = {"username": "duty", "password": "Duty@2026"}
DUTY_TOKEN = "venue-duty-sim-token-2026"
TZ = timezone(timedelta(hours=8))

MIME = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".mjs": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".ico": "image/x-icon",
    ".woff2": "font/woff2",
    ".txt": "text/plain; charset=utf-8",
}

STATE_LOCK = threading.Lock()
EVENTS: list[dict] = [{
    "at": datetime.now(TZ).isoformat(timespec="seconds"),
    "action": "server-start",
    "batch": "open",
    "message": "静态发布服务器启动，当前指针为构建默认批次",
}]

# 202-2：二楼活动坡板公布状态。初始为“放好”（与验收问路单初始状态一致），
# 值班员可在验收环境通过 POST /api/ramp 公布放好/收起；观众端只读。
RAMP_STATE: dict = {
    "rampDeployed": True,
    "updatedAt": datetime.now(TZ).isoformat(timespec="seconds"),
    "source": "duty",
}
RAMP_EVENTS: list[dict] = [{
    "at": RAMP_STATE["updatedAt"],
    "action": "ramp-init",
    "rampDeployed": True,
    "message": "服务器启动，活动坡板初始状态为放好",
}]


def now_iso() -> str:
    return datetime.now(TZ).isoformat(timespec="seconds")


class Handler(BaseHTTPRequestHandler):
    server_version = "VenuePublish/1.0"

    # ---- 工具 -------------------------------------------------------------
    def _send_json(self, obj, status: int = 200, headers: dict | None = None) -> None:
        body = dumps(obj).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        for k, v in (headers or {}).items():
            self.send_header(k, v)
        self.end_headers()
        self.wfile.write(body)

    def _read_json_body(self) -> dict:
        length = int(self.headers.get("Content-Length", 0) or 0)
        if length <= 0:
            return {}
        raw = self.rfile.read(length)
        try:
            data = json.loads(raw.decode("utf-8"))
            return data if isinstance(data, dict) else {}
        except json.JSONDecodeError:
            return {}

    def _authorized(self) -> bool:
        return self.headers.get("Authorization", "") == f"Bearer {DUTY_TOKEN}"

    def log_message(self, fmt: str, *args) -> None:  # 简洁日志
        sys.stderr.write("[server] %s - %s\n" % (self.address_string(), fmt % args))

    # ---- 路由 -------------------------------------------------------------
    def do_GET(self) -> None:  # noqa: N802
        path = urlparse(self.path).path
        if path == "/api/state":
            return self.api_state()
        if path == "/api/ramp":
            return self.api_ramp_get()
        if path == "/api/handover":
            if not self._authorized():
                return self._send_json({"error": "unauthorized"}, 401)
            try:
                return self._send_json(handover_report(ROOT / "materials"))
            except Exception as exc:  # noqa: BLE001
                return self._send_json({"error": f"handover unavailable: {exc}"}, 500)
        return self.serve_static(path)

    def do_POST(self) -> None:  # noqa: N802
        path = urlparse(self.path).path
        if path == "/api/login":
            body = self._read_json_body()
            if body.get("username") == TEST_ACCOUNT["username"] and body.get("password") == TEST_ACCOUNT["password"]:
                return self._send_json({"ok": True, "token": DUTY_TOKEN, "account": TEST_ACCOUNT["username"]})
            return self._send_json({"ok": False, "error": "账号或密码错误"}, 401)
        if path == "/api/publish":
            if not self._authorized():
                return self._send_json({"error": "unauthorized"}, 401)
            return self.api_publish()
        if path == "/api/ramp":
            if not self._authorized():
                return self._send_json({"error": "unauthorized"}, 401)
            return self.api_ramp_set()
        return self._send_json({"error": "not found"}, 404)

    # ---- API 实现 ---------------------------------------------------------
    def dist_root(self) -> Path:
        return Path(self.server.dist_root)  # type: ignore[attr-defined]

    def api_state(self) -> None:
        root = self.dist_root()
        current_path = root / "data" / "current.json"
        current = json.loads(current_path.read_text(encoding="utf-8")) if current_path.exists() else None
        sizes = {}
        data_dir = root / "data"
        if data_dir.exists():
            for f in sorted(data_dir.rglob("*.json")):
                sizes[str(f.relative_to(data_dir))] = f.stat().st_size
        with STATE_LOCK:
            events = list(EVENTS[-30:])
        self._send_json({"current": current, "fileBytes": sizes, "events": events,
                         "testAccount": TEST_ACCOUNT["username"]})

    def api_publish(self) -> None:
        body = self._read_json_body()
        batch = str(body.get("batch", "")).strip().lower()
        if batch not in ("open", "closed"):
            return self._send_json({"error": "batch must be open or closed"}, 400)
        root = self.dist_root()
        pointer_src = root / "data" / batch / "pointer.json"
        current_path = root / "data" / "current.json"
        if not pointer_src.exists():
            return self._send_json({"error": f"批次 {batch} 的 pointer.json 不存在，请先构建"}, 409)
        pointer = json.loads(pointer_src.read_text(encoding="utf-8"))
        current_path.write_text(dumps(pointer), encoding="utf-8")
        with STATE_LOCK:
            EVENTS.append({"at": now_iso(), "action": "publish", "batch": batch,
                           "seq": pointer.get("seq"),
                           "message": f"值班员签发 {batch} 批次（seq={pointer.get('seq')}）"})
            events = list(EVENTS[-30:])
        self._send_json({"ok": True, "current": pointer, "events": events})

    # ---- 坡板公布（202-2） -------------------------------------------------
    def api_ramp_get(self) -> None:
        """观众端只读：当前已公布的坡板状态，no-store，不要求登录。

        观众端只需要状态本身；事件流留在 /api/state（值班端）以控制问路字节预算。
        """
        with STATE_LOCK:
            payload = dict(RAMP_STATE)
        self._send_json(payload)

    def api_ramp_set(self) -> None:
        """值班端签发：{rampDeployed: true|false}，立即对观众端下一次询问生效。"""
        body = self._read_json_body()
        deployed = body.get("rampDeployed")
        if not isinstance(deployed, bool):
            return self._send_json({"error": "rampDeployed 必须为布尔值"}, 400)
        stamp = now_iso()
        with STATE_LOCK:
            changed = RAMP_STATE["rampDeployed"] != deployed
            RAMP_STATE["rampDeployed"] = deployed
            RAMP_STATE["updatedAt"] = stamp
            RAMP_STATE["source"] = "duty"
            event = {
                "at": stamp,
                "action": "ramp-publish",
                "rampDeployed": deployed,
                "message": f"值班员公布活动坡板{'放好' if deployed else '收起'}",
            }
            RAMP_EVENTS.append(event)
            EVENTS.append(event)
            events = list(RAMP_EVENTS[-20:])
            payload = dict(RAMP_STATE)
        self._send_json({"ok": True, **payload, "changed": changed, "events": events})

    # ---- 静态文件 ---------------------------------------------------------
    def serve_static(self, url_path: str) -> None:
        root = self.dist_root().resolve()
        rel = url_path.lstrip("/")
        if rel == "" or rel.endswith("/"):
            rel = "index.html" if rel in ("",) else rel + "index.html"
        target = (root / rel).resolve()
        try:
            target.relative_to(root)
        except ValueError:
            return self._send_json({"error": "forbidden"}, 403)
        if target.is_dir():
            target = target / "index.html"
        if not target.is_file():
            # 单页应用兜底（本项目两个入口均为真实 html，主要兜底 /publisher 之类）。
            fallback = root / "index.html"
            if fallback.is_file() and not rel.startswith("data/") and not rel.startswith("assets/"):
                target = fallback
            else:
                self.send_error(404, "Not Found")
                return
        ctype = MIME.get(target.suffix.lower(), "application/octet-stream")
        data = target.read_bytes()
        self.send_response(200)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        if str(target.relative_to(root)).replace("\\", "/").startswith("assets/"):
            self.send_header("Cache-Control", "public, max-age=31536000, immutable")
        elif target.name == "current.json" or target.suffix == ".json" and "/data/" in str(target).replace("\\", "/"):
            self.send_header("Cache-Control", "no-store")
        else:
            self.send_header("Cache-Control", "no-cache")
        self.end_headers()
        self.wfile.write(data)


def main() -> int:
    parser = argparse.ArgumentParser(description="场馆公众疏散图静态发布 + 值班发布 API 服务器")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8080)
    parser.add_argument("--root", default=str(ROOT / "dist"), help="静态发布目录（默认 dist）")
    args = parser.parse_args()

    root = Path(args.root).resolve()
    if not (root / "index.html").exists():
        print(f"[server] 发布目录 {root} 中没有 index.html，请先运行 npm run build", file=sys.stderr)
        return 1

    server = ThreadingHTTPServer((args.host, args.port), Handler)
    server.dist_root = str(root)  # type: ignore[attr-defined]
    print(f"[server] 公众看图页: http://{args.host}:{args.port}/")
    print(f"[server] 值班发布端: http://{args.host}:{args.port}/publisher.html")
    print(f"[server] 静态目录: {root}")
    print(f"[server] 测试账号: {TEST_ACCOUNT['username']} / {TEST_ACCOUNT['password']}")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\n[server] 已停止")
    finally:
        server.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
