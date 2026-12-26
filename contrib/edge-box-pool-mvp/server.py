#!/usr/bin/env python3
"""
GPUWorks Edge · 算力盒子双态 + 统一推理池 演示后端
零依赖：Python 3.9+ 标准库（http.server + sqlite3）。
运行： python3 server.py  →  http://127.0.0.1:8777
"""
import json
import os
import random
import sqlite3
import sys
import threading
import time
from http.server import ThreadingHTTPServer, BaseHTTPRequestHandler
from urllib.parse import urlparse, parse_qs

BASE = os.path.dirname(os.path.abspath(__file__))
WEB_DIR = os.path.join(BASE, "web")
DB_PATH = os.path.join(BASE, "data", "demo.db")
PORT = int(os.environ.get("PORT", "8777"))

# ---------- 演示口径（全部在界面「口径」处可核对） ----------
CARD_HOUR_CNY = 4.0          # 1 卡时 折算抵扣 ¥4.00
CREDIT_CH_PER_TICK = 0.06    # 每拍（2 秒 ≈ 2 演示分钟）每台「承载中」盒子记 0.06 卡时
REQ_PER_BOX_TICK = (16, 26)  # 每拍每台承载盒子产生的请求数
TOKENS_PER_REQ = (700, 2400)
DRAIN_SECONDS = 8.0          # 召回宽限期（演示压缩；正式默认 5 分钟）

POOL_MODELS = [
    # key, label, ¥/百万 tokens, 流量权重
    ("qwen3-32b", "Qwen3-32B", 6.0, 60),
    ("glm-4.5-air", "GLM-4.5-Air", 4.5, 40),
]
MODEL_PRICE = {m[0]: m[2] for m in POOL_MODELS}
MODEL_LABEL = {m[0]: m[1] for m in POOL_MODELS}

TENANTS = [
    ("t_qm", "启明证券"),
    ("t_jb", "江北城商行"),
    ("t_rh", "瑞和人寿"),
]

# id, tenant, name, site, gpu, gpus, vram, mode, private_model, pool_model
BOXES = [
    ("SH-01", "t_qm", "上海张江机房", "NVIDIA L20", 2, "48G×2", "exclusive", "qwen3-8b · 私有客服模型", None),
    ("SH-02", "t_qm", "上海张江机房", "NVIDIA L20", 2, "48G×2", "shared_serving", None, "qwen3-32b"),
    ("SZ-01", "t_qm", "深圳福田机房", "昇腾 910B", 1, "64G", "shared_standby", None, None),
    ("NJ-01", "t_jb", "南京江北机房", "NVIDIA L20", 2, "48G×2", "shared_serving", None, "glm-4.5-air"),
    ("NJ-02", "t_jb", "南京江北机房", "昇腾 910B", 1, "64G", "exclusive", None, None),
    ("BJ-01", "t_rh", "北京亦庄机房", "NVIDIA L20", 2, "48G×2", "exclusive", "qwen3-14b · 私有精算模型", None),
]

SCHEMA = """
CREATE TABLE IF NOT EXISTS tenants(id TEXT PRIMARY KEY, name TEXT);
CREATE TABLE IF NOT EXISTS boxes(
  id TEXT PRIMARY KEY, tenant_id TEXT, name TEXT, site TEXT, gpu TEXT, gpus INTEGER,
  vram TEXT, mode TEXT, private_model TEXT, pool_model TEXT,
  total_card_hours REAL DEFAULT 0, today_tokens INTEGER DEFAULT 0,
  joined_ts REAL, drain_until REAL
);
CREATE TABLE IF NOT EXISTS ledger(
  id INTEGER PRIMARY KEY AUTOINCREMENT, ts REAL, tenant_id TEXT, box_id TEXT,
  kind TEXT, qty REAL, unit TEXT, amount REAL, note TEXT
);
CREATE TABLE IF NOT EXISTS events(
  id INTEGER PRIMARY KEY AUTOINCREMENT, ts REAL, level TEXT, text TEXT
);
CREATE TABLE IF NOT EXISTS requests(
  id INTEGER PRIMARY KEY AUTOINCREMENT, ts REAL, model TEXT, box_id TEXT,
  tokens INTEGER, consumer TEXT, amount REAL, latency_ms INTEGER
);
CREATE TABLE IF NOT EXISTS kv(k TEXT PRIMARY KEY, v TEXT);
"""

_lock = threading.RLock()


def connect():
    conn = sqlite3.connect(DB_PATH, timeout=10)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode=WAL")
    return conn


def kv_get(conn, k, default=None):
    row = conn.execute("SELECT v FROM kv WHERE k=?", (k,)).fetchone()
    return row["v"] if row else default


def kv_set(conn, k, v):
    conn.execute("INSERT INTO kv(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v", (k, str(v)))


def add_event(conn, text, level="info", ts=None):
    conn.execute("INSERT INTO events(ts,level,text) VALUES(?,?,?)", (ts or time.time(), level, text))


def seed():
    os.makedirs(os.path.dirname(DB_PATH), exist_ok=True)
    with _lock:
        conn = connect()
        conn.executescript("DROP TABLE IF EXISTS tenants; DROP TABLE IF EXISTS boxes; DROP TABLE IF EXISTS ledger; "
                           "DROP TABLE IF EXISTS events; DROP TABLE IF EXISTS requests; DROP TABLE IF EXISTS kv;")
        conn.executescript(SCHEMA)
        for tid, name in TENANTS:
            conn.execute("INSERT INTO tenants VALUES(?,?)", (tid, name))
        now = time.time()
        tname = dict(TENANTS)
        for (bid, tid, site, gpu, gpus, vram, mode, pm, pool) in BOXES:
            conn.execute(
                "INSERT INTO boxes(id,tenant_id,name,site,gpu,gpus,vram,mode,private_model,pool_model,joined_ts) "
                "VALUES(?,?,?,?,?,?,?,?,?,?,?)",
                (bid, tid, bid, site, gpu, gpus, vram, mode, pm, pool, now - 3600 if pool else None))
        kv_set(conn, "auto_flow", "1")
        kv_set(conn, "tick", "0")
        kv_set(conn, "drain_seconds", str(DRAIN_SECONDS))

        # 预置 14 拍的历史账目，让首屏不是空的
        for i in range(14, 0, -1):
            ts = now - i * 2
            _accrue(conn, ts)

        add_event(conn, "平台已启动 · 接入盒子 6 台（启明证券 3 / 江北城商行 2 / 瑞和人寿 1）", "info", now - 20)
        add_event(conn, "调度器已将 SH-02 纳入 Qwen3-32B 服务", "pool", now - 18)
        add_event(conn, "调度器已将 NJ-01 纳入 GLM-4.5-Air 服务", "pool", now - 16)
        add_event(conn, "启明证券 开放共享：SZ-01 健康检查通过，等待调度", "tenant", now - 10)
        conn.commit()
        conn.close()


def _other_serving_box(conn, exclude_id):
    rows = conn.execute(
        "SELECT id FROM boxes WHERE mode='shared_serving' AND id<>? ORDER BY RANDOM() LIMIT 1", (exclude_id,)
    ).fetchall()
    return rows[0]["id"] if rows else None


def _accrue(conn, ts=None, only_boxes=None):
    """一拍：承载中的盒子记贡献卡时 + 产生推理请求与消费。"""
    ts = ts or time.time()
    boxes = conn.execute("SELECT * FROM boxes WHERE mode='shared_serving'").fetchall()
    if only_boxes is not None:
        boxes = [b for b in boxes if b["id"] in only_boxes]
    tenants = [r["id"] for r in conn.execute("SELECT id FROM tenants").fetchall()]
    for b in boxes:
        # 贡献：有效卡时（待命不计）
        qty = CREDIT_CH_PER_TICK
        amount = round(qty * CARD_HOUR_CNY, 4)
        conn.execute("INSERT INTO ledger(ts,tenant_id,box_id,kind,qty,unit,amount,note) VALUES(?,?,?,?,?,?,?,?)",
                     (ts, b["tenant_id"], b["id"], "credit", qty, "卡时", amount,
                      f"共享算力贡献 · {b['pool_model']} 承载"))
        conn.execute("UPDATE boxes SET total_card_hours = total_card_hours + ? WHERE id=?", (qty, b["id"]))
        # 推理请求
        if b["pool_model"]:
            price = MODEL_PRICE.get(b["pool_model"], 6.0)
            for _ in range(random.randint(*REQ_PER_BOX_TICK)):
                tokens = random.randint(*TOKENS_PER_REQ)
                amount = round(tokens / 1e6 * price, 6)
                if random.random() < 0.55:
                    consumer = random.choice(tenants)
                else:
                    consumer = "direct"
                conn.execute(
                    "INSERT INTO requests(ts,model,box_id,tokens,consumer,amount,latency_ms) VALUES(?,?,?,?,?,?,?)",
                    (ts, b["pool_model"], b["id"], tokens, consumer, amount, random.randint(180, 900)))
                conn.execute("UPDATE boxes SET today_tokens = today_tokens + ? WHERE id=?", (tokens, b["id"]))
                if consumer != "direct":
                    cname = conn.execute("SELECT name FROM tenants WHERE id=?", (consumer,)).fetchone()["name"]
                    conn.execute(
                        "INSERT INTO ledger(ts,tenant_id,box_id,kind,qty,unit,amount,note) VALUES(?,?,?,?,?,?,?,?)",
                        (ts, consumer, None, "consume", tokens, "tokens", -amount,
                         f"推理调用 · {MODEL_LABEL.get(b['pool_model'], b['pool_model'])}"))
    return ts


def tick():
    """推进一拍（约 2 秒）：计费 + 召回完成 + 待命盒子纳入调度。"""
    with _lock:
        conn = connect()
        now = time.time()
        new_reqs, new_events = [], []
        draining_done = []
        # 1) 召回排空完成
        for b in conn.execute("SELECT * FROM boxes WHERE mode='draining'").fetchall():
            if b["drain_until"] and now >= b["drain_until"]:
                other = _other_serving_box(conn, b["id"])
                k = random.randint(1, 3)
                conn.execute("UPDATE boxes SET mode='exclusive', pool_model=NULL, drain_until=NULL WHERE id=?", (b["id"],))
                tname = conn.execute("SELECT name FROM tenants WHERE id=?", (b["tenant_id"],)).fetchone()["name"]
                text = f"{b['name']} 召回完成：{k} 个在途任务已迁移至 {other or '备用节点'}，盒子交还 {tname}"
                add_event(conn, text, "recall", now)
                new_events.append({"ts": now, "level": "recall", "text": text})
                draining_done.append(b["id"])
        # 2) 承载中的盒子计费 + 流量（排空中的盒子不再接新请求）
        _accrue(conn, now)
        # 3) 待命盒子纳入调度
        standby = conn.execute("SELECT * FROM boxes WHERE mode='shared_standby' ORDER BY joined_ts").fetchall()
        for b in standby:
            covered = {r["pool_model"] for r in conn.execute(
                "SELECT pool_model FROM boxes WHERE mode='shared_serving' AND pool_model IS NOT NULL")}
            # 选一个当前没有承载的模型；若都有，就补流量最大的那个
            missing = [m for m in POOL_MODELS if m[0] not in covered]
            pick = (missing[0][0] if missing else POOL_MODELS[0][0])
            conn.execute("UPDATE boxes SET mode='shared_serving', pool_model=?, joined_ts=? WHERE id=?",
                         (pick, now, b["id"]))
            text = f"调度器将 {b['name']} 纳入 {MODEL_LABEL[pick]} 服务"
            add_event(conn, text, "pool", now)
            new_events.append({"ts": now, "level": "pool", "text": text})
        # 4) 本拍产生的请求（给前端日志用）
        rows = conn.execute("SELECT * FROM requests WHERE ts >= ? ORDER BY id DESC LIMIT 14", (now - 0.5,)).fetchall()
        new_reqs = [dict(r) for r in rows]
        kv_set(conn, "tick", int(kv_get(conn, "tick", "0")) + 1)
        conn.commit()
        conn.close()
        return {"ok": True, "requests": new_reqs, "events": new_events, "recalled": draining_done}


# ---------- 动作 ----------
def _get_box(conn, bid):
    return conn.execute("SELECT * FROM boxes WHERE id=?", (bid,)).fetchone()


def _guard_tenant(conn, bid, body):
    b = _get_box(conn, bid)
    if not b:
        return None, "盒子不存在"
    tenant = (body or {}).get("tenant", "")
    if not tenant or b["tenant_id"] != tenant:
        return None, "无权操作：该盒子不属于当前租户"
    return b, None


def action_share(bid, body):
    with _lock:
        conn = connect()
        b, err = _guard_tenant(conn, bid, body)
        if err:
            conn.close(); return {"ok": False, "error": err}, 403
        if b["mode"] != "exclusive":
            conn.close(); return {"ok": False, "error": "只有「独占」状态的盒子可以开放共享"}, 400
        tname = conn.execute("SELECT name FROM tenants WHERE id=?", (b["tenant_id"],)).fetchone()["name"]
        pm = b["private_model"]
        steps = [
            {"label": "健康检查", "detail": f"加速器 {b['gpu']} · 驱动与网络正常"},
            {"label": "清理本地环境", "detail": (f"已停止并清理「{pm}」的显存与临时权重" if pm else "无私有模型在运行，环境干净")},
            {"label": "运行时基线校验", "detail": "agent v2.6 · 推理运行时基线 v2.4 符合"},
            {"label": "加入共享算力池", "detail": "已提交，等待调度器分配模型"},
        ]
        conn.execute("UPDATE boxes SET mode='shared_standby', private_model=NULL, pool_model=NULL, joined_ts=? WHERE id=?",
                     (time.time(), bid))
        add_event(conn, f"{tname} 开放共享：{bid} 通过校验，加入算力池待命", "tenant")
        conn.commit(); conn.close()
        return {"ok": True, "steps": steps}, 200


def action_recall(bid, body):
    with _lock:
        conn = connect()
        b, err = _guard_tenant(conn, bid, body)
        if err:
            conn.close(); return {"ok": False, "error": err}, 403
        tname = conn.execute("SELECT name FROM tenants WHERE id=?", (b["tenant_id"],)).fetchone()["name"]
        if b["mode"] == "draining":
            conn.close(); return {"ok": True, "steps": [{"label": "已在排空中", "detail": "等待在途任务排空"}]}, 200
        if b["mode"] == "exclusive":
            conn.close(); return {"ok": False, "error": "盒子当前已是独占状态"}, 400
        if b["mode"] == "shared_standby":
            conn.execute("UPDATE boxes SET mode='exclusive', pool_model=NULL, drain_until=NULL WHERE id=?", (bid,))
            add_event(conn, f"{tname} 召回：{bid} 未承载任务，立即退出共享池", "recall")
            conn.commit(); conn.close()
            return {"ok": True, "steps": [
                {"label": "停止接收池内任务", "detail": "待命状态，无在途任务"},
                {"label": "退出共享池", "detail": "池容量已释放"},
                {"label": "交还租户", "detail": "现在可以部署本地私有模型"},
            ]}, 200
        # shared_serving → draining
        now = time.time()
        conn.execute("UPDATE boxes SET mode='draining', drain_until=? WHERE id=?", (now + DRAIN_SECONDS, bid))
        add_event(conn, f"{tname} 发起召回：{bid} 停止接新请求，进入排空（宽限 {int(DRAIN_SECONDS)} 秒 · 演示压缩）", "recall")
        conn.commit(); conn.close()
        return {"ok": True, "steps": [
            {"label": "停止接收新请求", "detail": "网关已把新流量切到其他盒子"},
            {"label": "排空在途请求", "detail": f"宽限 {int(DRAIN_SECONDS)} 秒（演示压缩，正式默认 5 分钟）"},
            {"label": "任务迁移", "detail": "未完成请求自动重调度到池内其他节点"},
        ]}, 200


def action_finalize(bid, body):
    with _lock:
        conn = connect()
        b, err = _guard_tenant(conn, bid, body)
        if err:
            conn.close(); return {"ok": False, "error": err}, 403
        if b["mode"] != "draining":
            conn.close(); return {"ok": False, "error": "盒子不在排空状态"}, 400
        conn.execute("UPDATE boxes SET drain_until=? WHERE id=?", (time.time() - 1, bid))
        conn.commit(); conn.close()
    tick()
    return {"ok": True}, 200


def action_deploy_private(bid, body):
    with _lock:
        conn = connect()
        b, err = _guard_tenant(conn, bid, body)
        if err:
            conn.close(); return {"ok": False, "error": err}, 403
        if b["mode"] != "exclusive":
            conn.close(); return {"ok": False, "error": "共享中的盒子不能部署私有模型，请先召回"}, 400
        model = (body or {}).get("model") or "qwen3-8b · 私有客服模型"
        conn.execute("UPDATE boxes SET private_model=? WHERE id=?", (model, bid))
        tname = conn.execute("SELECT name FROM tenants WHERE id=?", (b["tenant_id"],)).fetchone()["name"]
        add_event(conn, f"{tname} 在独占盒子 {bid} 部署本地私有模型「{model}」（数据不出盒）", "tenant")
        conn.commit(); conn.close()
        return {"ok": True, "steps": [
            {"label": "拉取私有模型", "detail": "来自租户自己的模型仓库"},
            {"label": "本机加载", "detail": f"{b['gpu']} × {b['gpus']} · 仅本地显存"},
            {"label": "就绪", "detail": "数据不出盒，服务商不可见"},
        ]}, 200


def action_requests(body):
    """手动发起一批推理请求，落到当前承载中的盒子。"""
    with _lock:
        conn = connect()
        now = time.time()
        serving = conn.execute("SELECT * FROM boxes WHERE mode='shared_serving' AND pool_model IS NOT NULL").fetchall()
        if not serving:
            conn.close(); return {"ok": False, "error": "池内暂时没有承载中的盒子"}, 400
        n = int((body or {}).get("n", 20))
        tenants = [r["id"] for r in conn.execute("SELECT id FROM tenants").fetchall()]
        for _ in range(n):
            b = random.choice(serving)
            price = MODEL_PRICE.get(b["pool_model"], 6.0)
            tokens = random.randint(*TOKENS_PER_REQ)
            amount = round(tokens / 1e6 * price, 6)
            consumer = random.choice(tenants) if random.random() < 0.55 else "direct"
            conn.execute("INSERT INTO requests(ts,model,box_id,tokens,consumer,amount,latency_ms) VALUES(?,?,?,?,?,?,?)",
                         (now, b["pool_model"], b["id"], tokens, consumer, amount, random.randint(180, 900)))
            conn.execute("UPDATE boxes SET today_tokens = today_tokens + ? WHERE id=?", (tokens, b["id"]))
            if consumer != "direct":
                cname = conn.execute("SELECT name FROM tenants WHERE id=?", (consumer,)).fetchone()["name"]
                conn.execute("INSERT INTO ledger(ts,tenant_id,box_id,kind,qty,unit,amount,note) VALUES(?,?,?,?,?,?,?,?)",
                             (now, consumer, None, "consume", tokens, "tokens", -amount,
                              f"推理调用 · {MODEL_LABEL.get(b['pool_model'], b['pool_model'])}"))
        conn.commit(); conn.close()
        return {"ok": True, "n": n}, 200


def action_config(body):
    with _lock:
        conn = connect()
        if "auto_flow" in (body or {}):
            kv_set(conn, "auto_flow", "1" if body["auto_flow"] else "0")
        conn.commit(); conn.close()
        return {"ok": True}, 200


# ---------- 状态快照 ----------
def state():
    conn = connect()
    now = time.time()
    tenants = [dict(r) for r in conn.execute("SELECT * FROM tenants").fetchall()]
    boxes = []
    for r in conn.execute("SELECT * FROM boxes ORDER BY id").fetchall():
        d = dict(r)
        t = next((x for x in tenants if x["id"] == d["tenant_id"]), None)
        d["tenant_name"] = t["name"] if t else d["tenant_id"]
        d["drain_left"] = max(0.0, round((d["drain_until"] or 0) - now, 1)) if d["mode"] == "draining" else 0
        boxes.append(d)

    # 汇总
    summary = []
    total_revenue = conn.execute("SELECT COALESCE(SUM(amount),0) s FROM requests").fetchone()["s"]
    total_tokens = conn.execute("SELECT COALESCE(SUM(tokens),0) s FROM requests").fetchone()["s"]
    total_reqs = conn.execute("SELECT COUNT(*) c FROM requests").fetchone()["c"]
    for t in tenants:
        cr = conn.execute("SELECT COALESCE(SUM(qty),0) q, COALESCE(SUM(amount),0) a FROM ledger WHERE tenant_id=? AND kind='credit'", (t["id"],)).fetchone()
        cn = conn.execute("SELECT COALESCE(SUM(qty),0) q, COALESCE(SUM(amount),0) a FROM ledger WHERE tenant_id=? AND kind='consume'", (t["id"],)).fetchone()
        summary.append({
            "tenant_id": t["id"], "tenant_name": t["name"],
            "card_hours": round(cr["q"], 2), "credit": round(cr["a"], 2),
            "consume_tokens": int(cn["q"]), "consume": round(-cn["a"], 2),
            "net": round(cr["a"] + cn["a"], 2),
        })

    models = []
    for key, label, price, weight in POOL_MODELS:
        mboxes = [b["id"] for b in boxes if b["mode"] == "shared_serving" and b["pool_model"] == key]
        agg = conn.execute("SELECT COALESCE(SUM(tokens),0) t, COALESCE(SUM(amount),0) a FROM requests WHERE model=?", (key,)).fetchone()
        models.append({"key": key, "label": label, "price": price, "weight": weight, "boxes": mboxes,
                       "tokens": int(agg["t"]), "revenue": round(agg["a"], 2)})

    ledger_rows = [dict(r) for r in conn.execute(
        "SELECT l.*, t.name AS tenant_name FROM ledger l LEFT JOIN tenants t ON t.id=l.tenant_id ORDER BY l.id DESC LIMIT 48").fetchall()]
    for r in ledger_rows:
        r["amount"] = round(r["amount"], 4)

    req_rows = [dict(r) for r in conn.execute(
        "SELECT * FROM requests ORDER BY id DESC LIMIT 12").fetchall()]
    cn = {t["id"]: t["name"] for t in tenants}
    for r in req_rows:
        r["consumer_name"] = "服务商直客" if r["consumer"] == "direct" else cn.get(r["consumer"], r["consumer"])
        r["model_label"] = MODEL_LABEL.get(r["model"], r["model"])

    events = [dict(r) for r in conn.execute("SELECT * FROM events ORDER BY id DESC LIMIT 26").fetchall()]

    _cap_key = {"shared_serving": "serving", "shared_standby": "standby", "exclusive": "exclusive", "draining": "draining"}
    cap = {"serving": 0, "standby": 0, "exclusive": 0, "draining": 0}
    for b in boxes:
        k = _cap_key.get(b["mode"], b["mode"])
        cap[k] = cap.get(k, 0) + 1

    conn.close()
    return {
        "now": now, "tick": 0,
        "tenants": tenants, "boxes": boxes, "summary": summary, "models": models,
        "ledger": ledger_rows, "requests": req_rows, "events": events,
        "cap": cap,
        "pool": {"revenue": round(total_revenue, 2), "tokens": int(total_tokens), "requests_total": int(total_reqs)},
        "config": {"auto_flow": True},
        "consts": {"card_hour_cny": CARD_HOUR_CNY, "credit_ch_per_tick": CREDIT_CH_PER_TICK,
                   "drain_seconds": DRAIN_SECONDS},
    }


def _state_with_kv():
    conn = connect()
    af = kv_get(conn, "auto_flow", "1") == "1"
    tk = int(kv_get(conn, "tick", "0"))
    conn.close()
    s = state()
    s["config"]["auto_flow"] = af
    s["tick"] = tk
    return s


# ---------- HTTP ----------
class Handler(BaseHTTPRequestHandler):
    server_version = "EdgeBoxDemo/1.0"

    def log_message(self, fmt, *args):
        pass

    def _send(self, code, body: bytes, ctype="application/json; charset=utf-8"):
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def _json(self, obj, code=200):
        self._send(code, json.dumps(obj, ensure_ascii=False).encode("utf-8"))

    def _body(self):
        try:
            ln = int(self.headers.get("Content-Length") or 0)
            if ln <= 0:
                return {}
            return json.loads(self.rfile.read(ln).decode("utf-8") or "{}")
        except Exception:
            return {}

    def do_GET(self):
        p = urlparse(self.path)
        path = p.path
        if path in ("/", "/index.html"):
            return self._file("index.html", "text/html; charset=utf-8")
        if path == "/app.css":
            return self._file("app.css", "text/css; charset=utf-8")
        if path == "/app.js":
            return self._file("app.js", "application/javascript; charset=utf-8")
        if path == "/api/state":
            return self._json(_state_with_kv())
        if path == "/healthz":
            return self._json({"status": "ok"})
        self._json({"ok": False, "error": "not found"}, 404)

    def do_POST(self):
        p = urlparse(self.path)
        path = p.path
        body = self._body()
        if path == "/api/tick":
            with _lock:
                conn = connect()
                af = kv_get(conn, "auto_flow", "1") == "1"
                conn.close()
            if af:
                res = tick()
            else:
                res = {"ok": True, "requests": [], "events": [], "recalled": []}
            return self._json(res)
        if path == "/api/pool/requests":
            out, code = action_requests(body)
            return self._json(out, code)
        if path == "/api/config":
            out, code = action_config(body)
            return self._json(out, code)
        if path == "/api/reset":
            seed()
            return self._json({"ok": True})
        if path.startswith("/api/boxes/"):
            parts = path.strip("/").split("/")
            if len(parts) == 4:
                bid, action = parts[2], parts[3]
                fn = {"share": action_share, "recall": action_recall, "finalize": action_finalize,
                      "deploy-private": action_deploy_private}.get(action)
                if fn:
                    out, code = fn(bid, body)
                    return self._json(out, code)
        self._json({"ok": False, "error": "not found"}, 404)

    def _file(self, name, ctype):
        fp = os.path.join(WEB_DIR, name)
        try:
            with open(fp, "rb") as f:
                self._send(200, f.read(), ctype)
        except FileNotFoundError:
            self._json({"ok": False, "error": "missing static file"}, 404)


def main():
    if not os.path.exists(DB_PATH) or "--reset" in sys.argv:
        seed()
    srv = ThreadingHTTPServer(("127.0.0.1", PORT), Handler)
    print(f"GPUWorks Edge · 算力盒子运营台  →  http://127.0.0.1:{PORT}")
    print("Ctrl+C 停止；加 --reset 可重置演示数据")
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
