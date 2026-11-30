"""文化馆插播通知试播页 —— Flask 入口。

实时排程与音频全部在浏览器端完成（Web Audio + 音频时钟），
服务端负责两件事：
  1. 托管静态页面；
  2. 多标签页会话仲裁（/api/session/*）：保证同一浏览器同时只有一个
     值班页接单发声，并支持接班/撤回/关页回收（详见 session_coordinator.py）。
"""
from flask import Flask, jsonify, render_template, request

from session_coordinator import SessionCoordinator, SessionError

app = Flask(__name__)
coordinator = SessionCoordinator()


def _client_id():
    data = request.get_json(silent=True) or {}
    cid = (data.get("clientId") or "").strip()
    epoch = data.get("epoch")
    try:
        epoch = int(epoch) if epoch is not None else None
    except (TypeError, ValueError):
        epoch = None
    return cid, epoch


@app.errorhandler(SessionError)
def handle_session_error(err):
    response = jsonify(error=err.code, message=err.message)
    response.status_code = err.http_status
    return response


@app.route("/")
def index():
    return render_template("index.html")


@app.route("/healthz")
def healthz():
    return jsonify(status="ok", session=coordinator.snapshot())


# ---- 多页会话仲裁 API ----
@app.post("/api/session/start")
def session_start():
    cid, _ = _client_id()
    return jsonify(coordinator.start(cid))


@app.post("/api/session/heartbeat")
def session_heartbeat():
    cid, epoch = _client_id()
    return jsonify(coordinator.heartbeat(cid, epoch))


@app.post("/api/session/handover")
def session_handover():
    cid, _ = _client_id()
    return jsonify(coordinator.handover(cid))


@app.post("/api/session/withdraw")
def session_withdraw():
    cid, _ = _client_id()
    return jsonify(coordinator.withdraw(cid))


@app.post("/api/session/release")
def session_release():
    cid, _ = _client_id()
    return jsonify(coordinator.release(cid))


if __name__ == "__main__":
    # 本地开发直跑：python app.py
    app.run(host="0.0.0.0", port=8000, debug=False)
