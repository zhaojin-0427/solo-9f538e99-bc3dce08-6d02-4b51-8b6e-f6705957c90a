"""SessionCoordinator 状态机单测：注入虚拟时钟，零外部依赖。

运行：python3 -m unittest tests.test_session_coordinator -v
（或直接 python3 tests/test_session_coordinator.py）
"""
import sys
import os
import unittest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from session_coordinator import SessionCoordinator, SessionError  # noqa: E402


class FakeClock:
    def __init__(self, start=1000.0):
        self.t = start

    def __call__(self):
        return self.t

    def advance(self, dt):
        self.t += dt


class CoordinatorTest(unittest.TestCase):
    def setUp(self):
        self.clock = FakeClock()
        self.co = SessionCoordinator(clock=self.clock, lease_ttl=10.0)

    # ---- 互斥启动 ----
    def test_first_start_becomes_active_second_is_standby(self):
        a = self.co.start("tabA")
        self.assertEqual(a["role"], "active")
        self.assertEqual(a["phase"], "active")
        b = self.co.start("tabB")
        self.assertEqual(b["role"], "standby")
        self.assertEqual(b["activeClient"], "tabA")
        # 同一页重复启动幂等
        self.assertEqual(self.co.start("tabA")["role"], "active")

    def test_start_idempotent_and_heartbeat_keeps_lease(self):
        self.co.start("tabA")
        self.clock.advance(9.9)
        hb = self.co.heartbeat("tabA", 1)
        self.assertEqual(hb["role"], "active")
        self.assertFalse(hb["stale"])
        self.clock.advance(9.9)
        self.assertEqual(self.co.heartbeat("tabA", hb["epoch"])["role"], "active")

    # ---- 接班 / 撤回 ----
    def test_handover_moves_old_to_draining_and_new_to_successor(self):
        self.co.start("tabA")
        view = self.co.handover("tabB")
        self.assertEqual(view["phase"], "handover")
        self.assertEqual(view["role"], "successor")
        self.assertEqual(self.co.heartbeat("tabA", 1)["role"], "draining")
        # 排水期第三个页面不能再申请接班
        with self.assertRaises(SessionError) as cm:
            self.co.handover("tabC")
        self.assertEqual(cm.exception.code, "handover_taken")
        # 值班页自己不能接班
        with self.assertRaises(SessionError):
            self.co.handover("tabA")

    def test_withdraw_restores_active_before_silence(self):
        self.co.start("tabA")
        epoch_before = self.co.snapshot()["epoch"]
        self.co.handover("tabB")
        view = self.co.withdraw("tabB")
        self.assertEqual(view["phase"], "active")
        self.assertEqual(self.co.heartbeat("tabA", 1)["role"], "active")
        self.assertGreater(self.co.snapshot()["epoch"], epoch_before)
        # 非接班人撤不掉
        self.co.handover("tabB")
        with self.assertRaises(SessionError):
            self.co.withdraw("tabC")

    def test_withdraw_without_handover_rejected(self):
        self.co.start("tabA")
        with self.assertRaises(SessionError):
            self.co.withdraw("tabB")

    def test_release_after_draining_clears_session_successor_can_start(self):
        self.co.start("tabA")
        self.co.handover("tabB")
        # 旧页播完停声 -> release，会话清空
        released = self.co.release("tabA")
        self.assertEqual(released["phase"], "idle")
        self.assertIsNone(released["activeClient"])
        # 接班页下一次心跳看到 idle/standby，start 即取得空会话
        self.assertEqual(self.co.heartbeat("tabB", 1)["role"], "standby")
        started = self.co.start("tabB")
        self.assertEqual(started["role"], "active")
        self.assertEqual(started["phase"], "active")

    def test_handover_when_idle_returns_standby_then_start_succeeds(self):
        # 接班申请到达时旧页刚好已停声（会话 idle）
        view = self.co.handover("tabB")
        self.assertEqual(view["role"], "standby")
        self.assertEqual(view["phase"], "idle")
        self.assertEqual(self.co.start("tabB")["role"], "active")

    def test_draining_release_when_already_silent_hands_over_immediately(self):
        # 接班申请登记时旧页恰好已无在播提示：下一次 release 立即完成交班
        self.co.start("tabA")
        self.co.handover("tabB")
        self.assertEqual(self.co.heartbeat("tabA", 1)["role"], "draining")
        view = self.co.release("tabA")
        self.assertEqual(view["phase"], "idle")
        self.assertIsNone(view["activeClient"])
        self.assertEqual(self.co.start("tabB")["role"], "active")

    # ---- 直接关页：租约回收 ----
    def test_active_page_closed_lease_expires_session_resets(self):
        self.co.start("tabA")
        self.co.start("tabB")  # 旁听
        self.clock.advance(10.1)  # tabA 没发 release，租约过期
        view = self.co.heartbeat("tabB", 1)
        self.assertEqual(view["phase"], "idle")
        self.assertEqual(view["role"], "standby")
        # 旁听页可从空队列启动
        self.assertEqual(self.co.start("tabB")["role"], "active")

    def test_old_page_closed_during_handover_resets_for_successor(self):
        self.co.start("tabA")
        self.co.handover("tabB")
        self.clock.advance(10.1)  # 旧页被直接关掉
        hb = self.co.heartbeat("tabB", 1)
        self.assertEqual(hb["phase"], "idle")
        self.assertEqual(self.co.start("tabB")["role"], "active")

    def test_successor_closed_during_handover_old_page_resumes_active(self):
        self.co.start("tabA")
        self.co.handover("tabB")
        # 接班页消失（撤回请求没送达/直接关页），旧页心跳仍在
        self.clock.advance(5)
        self.co.heartbeat("tabA", 1)
        self.clock.advance(5.1)  # tabB 租约过期，tabA 刚续约仍存活
        view = self.co.heartbeat("tabA", 1)
        self.assertEqual(view["role"], "active")
        self.assertEqual(view["phase"], "active")

    def test_release_by_standby_does_not_touch_ownership(self):
        self.co.start("tabA")
        self.co.start("tabB")
        self.co.release("tabB")
        self.assertEqual(self.co.heartbeat("tabA", 1)["role"], "active")

    def test_active_self_release_without_handover_resets(self):
        self.co.start("tabA")
        view = self.co.release("tabA")
        self.assertEqual(view["phase"], "idle")

    # ---- epoch 纠偏 ----
    def test_heartbeat_reports_stale_when_epoch_mismatch(self):
        self.co.start("tabA")
        self.co.handover("tabB")
        hb = self.co.heartbeat("tabB", 999)
        self.assertTrue(hb["stale"])
        fresh = self.co.heartbeat("tabB", hb["epoch"])
        self.assertFalse(fresh["stale"])

    def test_missing_client_id_rejected(self):
        with self.assertRaises(SessionError) as cm:
            self.co.start("")
        self.assertEqual(cm.exception.http_status, 400)

    def test_lease_boundary_renewal_extends_lifetime(self):
        self.co.start("tabA")
        self.clock.advance(9.9)
        # 临近超时续约：仍然存活
        self.assertEqual(self.co.heartbeat("tabA", 1)["role"], "active")
        self.clock.advance(9.9)
        self.assertEqual(self.co.heartbeat("tabA", 1)["role"], "active")
        # 续约后重新计时：再过 10.1s 才超时
        self.clock.advance(10.1)
        self.assertEqual(self.co.snapshot()["phase"], "idle")

    def test_handover_keeps_both_leases_independent(self):
        self.co.start("tabA")
        self.co.handover("tabB")
        # 接班页持续续约、旧页停发心跳：旧页超时 -> 整会话回收，接班页可启动
        for _ in range(3):
            self.clock.advance(5)
            self.co.heartbeat("tabB", 1)
        self.assertEqual(self.co.snapshot()["phase"], "idle")
        self.assertEqual(self.co.start("tabB")["role"], "active")


if __name__ == "__main__":
    unittest.main(verbosity=2)
