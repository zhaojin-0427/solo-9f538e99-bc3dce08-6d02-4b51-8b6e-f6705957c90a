#!/usr/bin/env bash
# 双标签页会话仲裁全链路自测（真实 HTTP，模拟浏览器两个标签页的调用序列）。
# 场景：
#   A 抢启动互斥 → B 接班（A 排水、拒新单）→ 排队合播照常播完 → A 停声交班
#   → B 不刷新启动 → 撤回恢复 → 直接关页（release 与租约超时两条路径）
#
# 用法：bash tests/e2e-handover.sh [BASE_URL]
set -u
BASE="${1:-http://127.0.0.1:8000}"
PASS=0
FAIL=0

api() { # method-ish helper: api <endpoint> <json>
  curl -s -X POST "$BASE/api/session/$1" -H 'Content-Type: application/json' -d "$2"
}
check() { # check <desc> <expected-substring> <actual-json>
  if echo "$3" | jq -e "$2" >/dev/null 2>&1; then
    echo "  ✓ $1"; PASS=$((PASS+1))
  else
    echo "  ✗ $1"; echo "    实际: $3"; FAIL=$((FAIL+1))
  fi
}
check_http() { # check_http <desc> <expected-status> <endpoint> <json>
  local code
  code=$(curl -s -o /dev/null -w '%{http_code}' -X POST "$BASE/api/session/$3" \
    -H 'Content-Type: application/json' -d "$4")
  if [ "$code" = "$2" ]; then echo "  ✓ $1（HTTP $code）"; PASS=$((PASS+1));
  else echo "  ✗ $1（期望 $2，实际 $code）"; FAIL=$((FAIL+1)); fi
}

A='page-A'; B='page-B'; C='page-C'

echo "== 0. 起点：会话空闲 =="
curl -s "$BASE/healthz" | jq -e '.session.phase=="idle"' >/dev/null && echo "  ✓ 初始 idle" && PASS=$((PASS+1))

echo "== 1. 两页同时点启动，只有一页接单（先 A 后 B，模拟同浏览器两个标签）=="
RA=$(api start "{\"clientId\":\"$A\"}")
RB=$(api start "{\"clientId\":\"$B\"}")
check "A 拿到值班权" '.role=="active"' "$RA"
check "B 只能待命"     '.role=="standby" and .activeClient=="page-A"' "$RB"
check "B 心跳仍是 standby" '.role=="standby"' "$(api heartbeat "{\"clientId\":\"$B\"}")"

echo "== 2. B 点接班：A 转 draining 停接新单，B 进 successor =="
HB=$(api handover "{\"clientId\":\"$B\"}")
check "B 成为 successor" '.role=="successor" and .phase=="handover"' "$HB"
check "A 心跳显示 draining" '.role=="draining"' "$(api heartbeat "{\"clientId\":\"$A\"}")"
check_http "第三个页面接班被拒 409" 409 handover "{\"clientId\":\"$C\"}"
check_http "值班页自己接班被拒 409" 409 handover "{\"clientId\":\"$A\"}"

echo "== 3. 排水期 A 仍续约、状态保持；B 重复接班幂等 =="
check "A 续约后仍 draining" '.role=="draining"' "$(api heartbeat "{\"clientId\":\"$A\"}")"
check "B 重复接班幂等" '.role=="successor"' "$(api handover "{\"clientId\":\"$B\"}")"

echo "== 4. 停声前撤回接班：A 恢复 active，B 回 standby，原安排不受影响 =="
WV=$(api withdraw "{\"clientId\":\"$B\"}")
check "撤回后 phase 恢复 active" '.phase=="active"' "$WV"
check "A 恢复 active 可接单" '.role=="active"' "$(api heartbeat "{\"clientId\":\"$A\"}")"
check "B 回到 standby" '.role=="standby"' "$(api heartbeat "{\"clientId\":\"$B\"}")"
check_http "无接班申请时撤回 409" 409 withdraw "{\"clientId\":\"$B\"}"

echo "== 5. 再次接班（模拟有合播在排队时交班）：A 排水，播完后 release =="
api handover "{\"clientId\":\"$B\"}" >/dev/null
check "A 再次进入 draining" '.role=="draining"' "$(api heartbeat "{\"clientId\":\"$A\"}")"
# 前端语义：已接提示（含排队合播）全部播完 -> A 调 release 交班
REL=$(api release "{\"clientId\":\"$A\"}")
check "A 停声 release 后会话清空" '.phase=="idle" and .activeClient==null' "$REL"
check "B 下一次轮询看到 standby/idle" '.role=="standby" and .phase=="idle"' \
  "$(api heartbeat "{\"clientId\":\"$B\"}")"

echo "== 6. B 不刷新直接启动：从空队列开始新会话 =="
RB2=$(api start "{\"clientId\":\"$B\"}")
check "B 启动即 active" '.role=="active" and .phase=="active"' "$RB2"
check "A 的旧身份已失效为 standby" '.role=="standby"' "$(api heartbeat "{\"clientId\":\"$A\"}")"
api release "{\"clientId\":\"$B\"}" >/dev/null

echo "== 7. 旧页被直接关掉（无 release，靠租约超时回收）=="
api start "{\"clientId\":\"$A\"}" >/dev/null
api start "{\"clientId\":\"$B\"}" >/dev/null
check "关页前 B 待命" '.role=="standby"' "$(api heartbeat "{\"clientId\":\"$B\"}")"
# 租约 TTL=10s，等待服务端 sweep（测试环境等待真实超时）
echo "  … 等待 11s 租约超时"
sleep 11
check "A 超时回收后会话 idle" '.session.phase=="idle"' "$(curl -s "$BASE/healthz")"
check "B 可从空队列启动" '.role=="active"' "$(api start "{\"clientId\":\"$B\"}")"
api release "{\"clientId\":\"$B\"}" >/dev/null

echo "== 8. 接班期间旧页直接关掉：接班页拿到空会话 =="
api start "{\"clientId\":\"$A\"}" >/dev/null
api handover "{\"clientId\":\"$B\"}" >/dev/null
check "接班中 B 为 successor" '.role=="successor"' "$(api heartbeat "{\"clientId\":\"$B\"}")"
echo "  … 等待 11s 租约超时（模拟 A 被直接关页）"
sleep 11
check "旧页消失后会话 idle" '.session.phase=="idle"' "$(curl -s "$BASE/healthz")"
check "B 直接启动成功" '.role=="active"' "$(api start "{\"clientId\":\"$B\"}")"
check_http "epoch 失配不报错，只标记 stale" 200 heartbeat "{\"clientId\":\"$B\",\"epoch\":1}"
api release "{\"clientId\":\"$B\"}" >/dev/null

echo "== 9. 参数校验 =="
check_http "缺少 clientId 400" 400 start '{}'

echo
if [ "$FAIL" -eq 0 ]; then
  echo "e2e-handover: $PASS 项断言全部通过"
else
  echo "e2e-handover: $PASS 通过 / $FAIL 失败"
  exit 1
fi
