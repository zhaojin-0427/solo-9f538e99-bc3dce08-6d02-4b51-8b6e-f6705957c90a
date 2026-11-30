"""试播台会话协调器：同一浏览器（同一服务端）只允许一个值班页接单发声。

职责（纯内存状态机，不依赖 Flask，便于单测注入时钟）：
  - 互斥：任意时刻最多一个 active 客户端持有值班权；第二个启动者拿到 standby。
  - 接班（handover）：接班页登记为 successor，旧页转入 draining，停止接新单，
    已接提示（含排队中的合播）按原安排播完；旧页停声后服务端会话清空，
    接班页下一次心跳拿到 idle，无需刷新即可启动。
  - 撤回（withdraw）：停声前撤回接班申请，旧页恢复 active、接班页回到 standby，
    原有排程不受影响。
  - 关页兜底：客户端卸载时尽力发 release；没发成功也有心跳租约（LEASE_TTL）
    超时回收——旧页被直接关掉后，接班页可从空队列（全新会话）开始试播。

角色（role）：active | draining | successor | standby
epoch：每次会话所有权/接班关系变化都自增，客户端发现自己认知的 epoch 过期，
       就以心跳返回的最新状态为准，避免乱序请求造成的状态错乱。
"""
from threading import Lock

LEASE_TTL = 10.0  # 秒：两个心跳周期（客户端 4s 一次）未续约即视为页面已关


class SessionError(Exception):
    """带 HTTP 状态码与错误码的业务异常。"""

    def __init__(self, http_status, code, message):
        super().__init__(message)
        self.http_status = http_status
        self.code = code
        self.message = message


class SessionCoordinator:
    def __init__(self, clock=None, lease_ttl=LEASE_TTL):
        self._lock = Lock()
        self._clock = clock
        self._lease_ttl = lease_ttl
        self._state = {
            "active": None,        # 持值班权的客户端 id（接班期间仍由旧页持有至停声）
            "phase": "idle",       # idle | active | handover
            "successor": None,     # 接班申请中的客户端 id
            "epoch": 0,
            "lastSeen": {},        # clientId -> 最近心跳/请求时刻
        }

    # ---- 内部工具（调用方须持锁，或在本类公开方法内先 sweep 再加锁）----
    def _now(self):
        return self._clock() if self._clock else _wall_now()

    def _is_alive(self, client_id, now):
        seen = self._state["lastSeen"].get(client_id)
        return seen is not None and now - seen <= self._lease_ttl

    def _touch(self, client_id, now):
        self._state["lastSeen"][client_id] = now

    def _gc_seen(self, now):
        for cid in list(self._state["lastSeen"].keys()):
            if not self._is_alive(cid, now):
                del self._state["lastSeen"][cid]

    def _reset_session(self, now):
        """会话整体结束：清空所有权（接班完成或双方都掉线）。"""
        self._state["active"] = None
        self._state["successor"] = None
        self._state["phase"] = "idle"
        self._state["epoch"] += 1
        self._gc_seen(now)

    def _sweep(self):
        """租约回收：任何请求进来先做一次，模拟死掉/被直接关掉的页面。"""
        now = self._now()
        st = self._state
        active_alive = st["active"] is not None and self._is_alive(st["active"], now)
        successor_alive = (
            st["successor"] is not None and self._is_alive(st["successor"], now)
        )

        if st["phase"] == "active":
            if not active_alive:
                # 值班页直接被关：整会话回收，后来者从空队列开始
                self._reset_session(now)
        elif st["phase"] == "handover":
            if not active_alive:
                # 旧页关页（含停声后正常 release 之外的异常消失）：接班页接手空会话
                self._reset_session(now)
            elif not successor_alive:
                # 接班页关掉/撤回请求没送达：旧页恢复接单
                st["successor"] = None
                st["phase"] = "active"
                st["epoch"] += 1
                self._gc_seen(now)

    def _view(self, client_id):
        st = self._state
        if st["phase"] == "idle":
            role = "standby"
        elif client_id == st["active"]:
            role = "draining" if st["phase"] == "handover" else "active"
        elif client_id == st["successor"]:
            role = "successor"
        else:
            role = "standby"
        return {
            "role": role,
            "phase": st["phase"],
            "epoch": st["epoch"],
            "activeClient": st["active"],
            "successorClient": st["successor"],
        }

    # ---- 公开 API（每个方法原子执行）----
    def start(self, client_id):
        if not client_id:
            raise SessionError(400, "bad_request", "缺少 clientId")
        with self._lock:
            self._sweep()
            now = self._now()
            st = self._state
            self._touch(client_id, now)

            if st["phase"] == "idle":
                st["active"] = client_id
                st["phase"] = "active"
                st["epoch"] += 1
                return self._view(client_id)

            if client_id == st["active"]:
                # 幂等：同一页面重复启动（如网络重试），维持现状
                return self._view(client_id)

            # 已有值班页（active 或 handover 中）：新页只能旁听待命
            return self._view(client_id)

    def heartbeat(self, client_id, epoch):
        if not client_id:
            raise SessionError(400, "bad_request", "缺少 clientId")
        with self._lock:
            self._sweep()
            now = self._now()
            st = self._state
            self._touch(client_id, now)
            view = self._view(client_id)
            view["stale"] = epoch is not None and int(epoch) != st["epoch"]
            return view

    def handover(self, client_id):
        if not client_id:
            raise SessionError(400, "bad_request", "缺少 clientId")
        with self._lock:
            self._sweep()
            now = self._now()
            st = self._state
            self._touch(client_id, now)

            if st["phase"] == "idle":
                # 值班页已停声/被回收：接班页可直接启动新会话（空队列）
                return self._view(client_id)
            if client_id == st["active"]:
                # 值班页自己不能接班自己
                raise SessionError(409, "already_active", "本页就是当前值班页，无需接班")
            if st["phase"] == "handover":
                if client_id == st["successor"]:
                    return self._view(client_id)  # 幂等
                raise SessionError(409, "handover_taken", "已有另一页在接班，请等待或撤回后再试")

            st["phase"] = "handover"
            st["successor"] = client_id
            st["epoch"] += 1
            return self._view(client_id)

    def withdraw(self, client_id):
        if not client_id:
            raise SessionError(400, "bad_request", "缺少 clientId")
        with self._lock:
            self._sweep()
            now = self._now()
            st = self._state
            self._touch(client_id, now)

            if st["phase"] != "handover" or client_id != st["successor"]:
                raise SessionError(409, "no_handover", "没有由本页发起的接班申请，无法撤回")
            st["successor"] = None
            st["phase"] = "active"
            st["epoch"] += 1
            return self._view(client_id)

    def release(self, client_id):
        if not client_id:
            raise SessionError(400, "bad_request", "缺少 clientId")
        with self._lock:
            self._sweep()
            now = self._now()
            st = self._state

            if st["phase"] == "handover" and client_id == st["active"]:
                # 旧页已播完停声：交班完成，整会话清空，接班页下拍即可启动
                self._reset_session(now)
            elif st["phase"] == "active" and client_id == st["active"]:
                # 值班页无接班对象时自行停止：直接回收
                self._reset_session(now)
            else:
                # 接班页/旁听页关闭，或会话已结束：仅清理心跳痕迹，不动所有权
                self._state["lastSeen"].pop(client_id, None)
                self._gc_seen(now)
            return self._view(client_id)

    def snapshot(self):
        """供调试/健康观察。"""
        with self._lock:
            self._sweep()
            st = self._state
            return {
                "phase": st["phase"],
                "activeClient": st["active"],
                "successorClient": st["successor"],
                "epoch": st["epoch"],
            }


def _wall_now():
    import time

    return time.monotonic()
