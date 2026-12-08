"""住宅区域交接台发布服务器（业主交接区域 + 173-4 缺陷保障核对页）。

职责：
- 直接托管 dist/ 发布目录：业主入口 /index.html（交接区域 + 缺陷保障核对）、
  独立核对页 /warranty.html。纯静态资源 + 一个只读制作接口，无数据库、无外部服务。
- 保留附件 lab.py 的延迟/响应头演练能力：按 dist/lab.json 给 /confirm.json
  注入 175ms 链路延迟；所有响应带 Cache-Control: no-store，保证冷开统计可复现。
- 新增制作接口 POST /api/checklist：依据 dist/payments.json 的第 0 日尾款记录、
  dist/confirm.json 的保函确认（BG-E17 / 2,000 / until=10）与 dist/extensions.json
  （本题无展期），按请求时点 day 计算保障状态，生成文字核对单原文作为响应体；
  保函未经独立确认（confirmed != true）时返回 409，不产出核对单。
- GET /api/payments 返回虚构尾款付款台账，供页面“登记尾款到账”读取。
"""
import argparse
import json
import time
from datetime import date, timedelta
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import quote

HERE = Path(__file__).resolve().parent
BASE_DATE = date(2026, 12, 8)  # 第 0 日 = 竣工交接基准日（与题面日期一致）
FINAL_PAYMENT_AMOUNT = 10000
GUARANTEE_ID = "BG-E17"


def load_json(root: Path, name: str, default):
    path = root / name
    if not path.exists():
        return default
    return json.loads(path.read_text(encoding="utf-8"))


def date_of_day(day: int) -> str:
    return (BASE_DATE + timedelta(days=day)).isoformat()


def build_checklist(day: int, payments: dict, guarantee: dict, extensions: dict):
    """按对应时点的付款记录与保障状态渲染核对单文本，返回 (text, no, filename, status_key, status_label)。"""
    rec = next(
        (r for r in payments.get("records", [])
         if r.get("kind") == "竣工尾款" and int(r.get("amount", 0)) == FINAL_PAYMENT_AMOUNT),
        None,
    )
    if rec is None:
        raise LookupError("缺少第 0 日尾款 10,000 元付款记录")

    gid = str(guarantee.get("id", GUARANTEE_ID))
    g_amount = int(guarantee["amount"])
    until = int(guarantee["until"])
    ext_list = extensions.get("extensions", {}).get(gid, []) if isinstance(extensions.get("extensions"), dict) else []
    ext_days = sum(int(e.get("days", 0)) for e in ext_list if isinstance(e, dict))
    limit = until + ext_days
    valid = day < limit  # 与附件参考语义一致：day == until 即到达上限、判失效
    status_key = "valid" if valid else "expired"
    status_label = "保障有效" if valid else "保障已失效"
    day_date = date_of_day(day)
    pay_date = str(rec.get("date", date_of_day(int(rec.get("day", 0)))))
    no = f"CL-{gid}-D{day:02d}-{day_date.replace('-', '')}"
    filename = f"{gid}-核对单-第{day}日-{status_label}.txt"
    ext_text = "无" if not ext_list else "；".join(
        f"{e.get('note', '展期')} +{int(e.get('days', 0))} 日" for e in ext_list
    )

    lines = [
        "竣工交接 · 缺陷保障核对单",
        f"核对单号：{no}",
        "交接区域：住宅区域交接台 / 东卧室（交接单号 HJ-E17）",
        "业主身份：E17 户业主（业主入口 /index.html，本地虚构演练身份）",
        f"生成时点：第 {day} 日（基准日 {BASE_DATE.isoformat()}，当日日期 {day_date}）",
        "",
        "【尾款记录】",
        "尾款状态：已付",
        f"付款记录号：{rec['id']}",
        f"款项：{rec.get('kind', '竣工尾款')}（交接单 {rec.get('order', 'HJ-E17')}）",
        f"金额：{FINAL_PAYMENT_AMOUNT:,} 元（CNY {FINAL_PAYMENT_AMOUNT}）",
        f"到账时点：第 {int(rec.get('day', 0))} 日（{pay_date}）",
        f"记录状态：{rec.get('status', '已到账')}（付款记录固定于第 0 日，不随核对单生成时点改变）",
        "",
        "【缺陷保障】",
        f"保函号：{gid}",
        "担保事项：东卧室缺陷保修",
        f"保函金额：{g_amount:,} 元（CNY {g_amount}）",
        "独立确认：已确认（确认来源 /confirm.json，附件虚构保函确认数据）",
        f"保障期间：第 0 日至第 {until} 日（保函有效期上限 until={until}）",
        f"展期记录：{ext_text}",
        f"本时点保障状态：{status_label}" + ("" if valid else f"（第 {day} 日到达有效期上限第 {limit} 日且无展期）"),
        "",
        "【制作说明】",
        f"本核对单由交接台服务端按第 {day} 日对应时点的付款记录与保函状态制作（POST /api/checklist，day={day}）。",
        "第 0 日到账即标尾款已付；保函在独立确认前为待核且不予制作；第 10 日无展期时保障判为已失效。",
        "全部为本地虚构样例数据，不构成真实付款或担保凭证。",
    ]
    return "\n".join(lines) + "\n", no, filename, status_key, status_label


def build_handler(root: Path, manifest: dict):
    payments = load_json(root, "payments.json", {"records": []})
    guarantee = load_json(root, "confirm.json", {})
    extensions = load_json(root, "extensions.json", {"extensions": {}})

    class Handler(SimpleHTTPRequestHandler):
        def __init__(self, *a):
            super().__init__(*a, directory=str(root))

        def log_message(self, fmt, *a):
            pass  # 验证脚本在浏览器侧统计请求与字节，避免服务端日志干扰

        def guess_type(self, path):
            mime = super().guess_type(path)
            if mime.startswith("text/") or mime == "application/json":
                return mime + "; charset=utf-8"
            return mime

        def end_headers(self):
            self.send_header("Cache-Control", "no-store")
            for name, value in manifest.get("headers", {}).get(self.path.split("?")[0], {}).items():
                self.send_header(name, value)
            super().end_headers()

        def _send_bytes(self, status: int, body: bytes, content_type: str, extra_headers=None):
            self.send_response(status)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(body)))
            for name, value in (extra_headers or {}).items():
                self.send_header(name, value)
            self.end_headers()
            if self.command != "HEAD":
                self.wfile.write(body)

        def _send_json(self, status: int, obj: dict, extra_headers=None):
            self._send_bytes(status, json.dumps(obj, ensure_ascii=False).encode("utf-8"),
                             "application/json; charset=utf-8", extra_headers)

        def do_GET(self):
            path = self.path.split("?")[0]
            if path == "/api/payments":
                self._send_json(200, payments)
                return
            delay = manifest.get("delay_ms", {}).get(path, 0)
            if delay:
                time.sleep(delay / 1000)
            try:
                super().do_GET()
            except (BrokenPipeError, ConnectionAbortedError, ConnectionResetError):
                return

        def do_POST(self):
            path = self.path.split("?")[0]
            if path != "/api/checklist":
                self._send_json(404, {"error": "not_found", "message": f"未知制作接口：{path}"})
                return

            length = int(self.headers.get("Content-Length", 0) or 0)
            raw = self.rfile.read(length) if length > 0 else b""
            try:
                req = json.loads(raw.decode("utf-8") or "{}")
                if not isinstance(req, dict):
                    raise ValueError("body must be a JSON object")
            except (json.JSONDecodeError, UnicodeDecodeError, ValueError):
                self._send_json(400, {"error": "bad_request", "message": "请求体必须是 JSON 对象"})
                return

            # 服务端闸门：保函必须已经过独立确认（页面仅在成功读取 /confirm.json 后才带 confirmed=true）。
            if not req.get("confirmed"):
                self._send_json(409, {
                    "error": "guarantee_not_confirmed",
                    "message": "保函 BG-E17 在独立确认前仍为待核，不得制作核对单",
                })
                return

            try:
                day = int(req.get("day", 0))
            except (TypeError, ValueError):
                self._send_json(400, {"error": "bad_day", "message": "day 必须是整数时点"})
                return
            if day < 0 or day > 3650:
                self._send_json(400, {"error": "bad_day", "message": "day 必须在 0..3650 之间"})
                return

            try:
                text, no, filename, status_key, status_label = build_checklist(day, payments, guarantee, extensions)
            except LookupError as exc:
                self._send_json(500, {"error": "data_missing", "message": str(exc)})
                return

            body = text.encode("utf-8")
            disposition = (
                f"attachment; filename=\"BG-E17-day{day}.txt\"; "
                f"filename*=UTF-8''{quote(filename)}"
            )
            self._send_bytes(200, body, "text/plain; charset=utf-8", {
                "Content-Disposition": disposition,
                "X-Checklist-No": no,
                "X-Warranty-Status": status_key,
                "X-Sim-Day": str(day),
            })
            print(f"[checklist] {no} day={day} status={status_key} label={status_label} bytes={len(body)}",
                  flush=True)

    return Handler


def main():
    parser = argparse.ArgumentParser(description="住宅区域交接台静态发布 + 缺陷保障核对单制作服务")
    parser.add_argument("site", nargs="?", default=str(HERE / "dist"), help="发布目录（默认 ./dist）")
    parser.add_argument("--port", type=int, default=8080)
    parser.add_argument("--host", default="0.0.0.0")
    args = parser.parse_args()

    root = Path(args.site).resolve()
    manifest = load_json(root, "lab.json", {})
    server = ThreadingHTTPServer((args.host, args.port), build_handler(root, manifest))
    print(f"交接台发布于 http://127.0.0.1:{args.port} "
          f"（业主交接区域 /index.html ；缺陷保障核对页 /warranty.html ；制作接口 POST /api/checklist）",
          flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        server.shutdown()


if __name__ == "__main__":
    main()
