/*
 * SessionClient 状态机单测：注入 mock fetch / 虚拟定时器，
 * 验证角色流转、按钮门控、轮询开关、epoch 纠偏、卸载 release 路径。
 */
"use strict";
const assert = require("assert");
const SessionClient = require("../static/session.js");

let passed = 0;
let failed = 0;
const pending = [];
function test(name, fn) {
  const harness = makeHarness();
  let result;
  try {
    result = fn(harness);
  } catch (err) {
    failed++;
    console.error("  ✗ " + name);
    console.error(err);
    return;
  }
  if (result && typeof result.then === "function") {
    pending.push(
      result.then(
        () => {
          passed++;
          console.log("  ✓ " + name);
        },
        (err) => {
          failed++;
          console.error("  ✗ " + name);
          console.error(err);
        }
      )
    );
  } else {
    passed++;
    console.log("  ✓ " + name);
  }
}

function makeHarness() {
  const timers = new Map();
  let nextTimer = 1;
  const calls = [];
  const beacons = [];
  const blobs = [];

  const fakeSetInterval = (fn, ms) => {
    const id = nextTimer++;
    timers.set(id, { fn, ms });
    return id;
  };
  const fakeClearInterval = (id) => timers.delete(id);
  const runTimers = (ms) => {
    for (const [id, t] of Array.from(timers.entries())) {
      if (t.ms === ms) t.fn();
    }
  };

  // 每个 endpoint 可挂载自定义响应；默认返回由 queueView 驱动
  const handlers = {};
  const fetchMock = (path, opts) => {
    const body = JSON.parse(opts.body);
    calls.push({ path, body });
    const handler = handlers[path];
    const payload = handler ? handler(body) : { role: "standby", phase: "idle", epoch: 1 };
    return Promise.resolve({
      ok: Object.prototype.hasOwnProperty.call(payload, "_http") ? false : true,
      status: payload._http || 200,
      json: () => Promise.resolve(payload),
    });
  };
  const sendBeacon = (path, blob) => {
    beacons.push(path);
    blobs.push(blob);
    return true;
  };

  const client = new SessionClient({
    fetch: fetchMock,
    setInterval: fakeSetInterval,
    clearInterval: fakeClearInterval,
    sendBeacon,
    now: () => 0,
    clientId: "tab-test",
  });
  return {
    client,
    calls,
    beacons,
    timers,
    handlers,
    runTimers,
    setView: (path, view) => {
      handlers[path] = () => view;
    },
  };
}

test("start：服务端给 active 则角色转 active 且允许接单", (h) => {
  h.setView("/api/session/start", { role: "active", phase: "active", epoch: 1 });
  return h.client.start().then((view) => {
    assert.equal(view.role, "active");
    assert.equal(h.client.role, "active");
    assert.equal(h.client.canTakeOrders(), true);
    assert.equal(h.client.isActive(), true);
  });
});

test("start：已有值班页时拿 standby，接单门控关闭", (h) => {
  h.setView("/api/session/start", {
    role: "standby",
    phase: "active",
    epoch: 1,
    activeClient: "tab-other",
  });
  return h.client.start().then(() => {
    assert.equal(h.client.role, "standby");
    assert.equal(h.client.canTakeOrders(), false);
  });
});

test("接班全链路：standby -> successor ->（旧页停声）心跳纠偏为 standby -> start 得 active", (h) => {
  const changes = [];
  h.client.onRoleChange = (role, prev) => changes.push([prev, role]);
  h.setView("/api/session/handover", { role: "successor", phase: "handover", epoch: 2 });
  return h.client
    .handover()
    .then(() => {
      assert.equal(h.client.role, "successor");
      // successor 期间开启 1s 快轮询
      const pollTimers = [...h.timers.values()].filter((t) => t.ms === SessionClient.POLL_MS);
      assert.equal(pollTimers.length, 1);
      // 轮询发现旧页已 release：服务端会话 idle
      h.setView("/api/session/heartbeat", { role: "standby", phase: "idle", epoch: 3 });
      return h.client.poll();
    })
    .then(() => {
      assert.equal(h.client.role, "standby");
      // 离开 successor 后快轮询关闭
      const pollTimers = [...h.timers.values()].filter((t) => t.ms === SessionClient.POLL_MS);
      assert.equal(pollTimers.length, 0);
      h.setView("/api/session/start", { role: "active", phase: "active", epoch: 4 });
      return h.client.start();
    })
    .then(() => {
      assert.equal(h.client.role, "active");
      assert.deepEqual(changes[0], ["standby", "successor"]);
      assert.deepEqual(changes[1], ["successor", "standby"]);
      assert.deepEqual(changes[2], ["standby", "active"]);
    });
});

test("撤回接班：successor -> active 视图（撤回后本页作为值班页恢复）", (h) => {
  h.setView("/api/session/handover", { role: "successor", phase: "handover", epoch: 2 });
  return h.client
    .handover()
    .then(() => {
      h.setView("/api/session/withdraw", { role: "standby", phase: "active", epoch: 3 });
      return h.client.withdraw();
    })
    .then((view) => {
      assert.equal(view.phase, "active");
      assert.equal(h.client.epoch, 3);
    });
});

test("draining 页开启快轮询，转 active（撤回纠偏）后关闭轮询并恢复接单", (h) => {
  h.setView("/api/session/heartbeat", { role: "draining", phase: "handover", epoch: 5 });
  return h.client
    .heartbeat()
    .then(() => {
      assert.equal(h.client.canTakeOrders(), false);
      assert.equal(
        [...h.timers.values()].filter((t) => t.ms === SessionClient.POLL_MS).length,
        1
      );
      h.setView("/api/session/heartbeat", { role: "active", phase: "active", epoch: 6 });
      return h.client.heartbeat();
    })
    .then(() => {
      assert.equal(h.client.role, "active");
      assert.equal(h.client.canTakeOrders(), true);
      assert.equal(
        [...h.timers.values()].filter((t) => t.ms === SessionClient.POLL_MS).length,
        0
      );
    });
});

test("beginHeartbeat 注册 4s 周期心跳，心跳请求携带 clientId 与最新 epoch", (h) => {
  const hbView = { role: "active", phase: "active", epoch: 7 };
  h.handlers["/api/session/heartbeat"] = () => hbView;
  h.setView("/api/session/start", { role: "active", phase: "active", epoch: 7 });
  return h.client.start().then(() => {
    h.client.beginHeartbeat();
    const hbTimers = [...h.timers.values()].filter((t) => t.ms === SessionClient.HEARTBEAT_MS);
    assert.equal(hbTimers.length, 1);
    hbView.epoch = 8;
    h.runTimers(SessionClient.HEARTBEAT_MS);
    return Promise.resolve().then(() => Promise.resolve());
  }).then(() => {
    const last = h.calls[h.calls.length - 1];
    assert.equal(last.path, "/api/session/heartbeat");
    assert.equal(last.body.clientId, "tab-test");
    assert.equal(h.client.epoch, 8);
  });
});

test("epoch 失配由服务端视图静默纠偏，不重置本地运行态", (h) => {
  h.setView("/api/session/start", { role: "active", phase: "active", epoch: 1 });
  return h.client.start().then(() => {
    h.setView("/api/session/heartbeat", { role: "draining", phase: "handover", epoch: 12 });
    return h.client.heartbeat();
  }).then((view) => {
    assert.equal(view.epoch, 12);
    assert.equal(h.client.epoch, 12);
    assert.equal(h.client.role, "draining");
  });
});

test("release(pageUnload) 走 sendBeacon 并停掉全部定时器", (h) => {
  h.setView("/api/session/start", { role: "active", phase: "active", epoch: 1 });
  return h.client.start().then(() => {
    h.client.beginHeartbeat();
    assert.equal(h.timers.size, 1);
    return h.client.release(true);
  }).then((ok) => {
    assert.equal(ok, true);
    assert.deepEqual(h.beacons, ["/api/session/release"]);
    assert.equal(h.timers.size, 0);
    // 停止后心跳不再发请求
    return h.client.heartbeat();
  }).then((v) => {
    assert.equal(v, null);
  });
});

test("beacon 不可用时 release 退回 keepalive fetch", (h) => {
  const client = new SessionClient({
    fetch: (path, opts) => {
      assert.equal(path, "/api/session/release");
      assert.equal(opts.keepalive, true);
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({}) });
    },
    setInterval: () => 1,
    clearInterval: () => {},
    sendBeacon: null,
    clientId: "tab-x",
  });
  return client.release(true).then((ok) => assert.equal(ok, true));
});

test("接口 409 抛带 code 的错误且不改变角色", (h) => {
  h.setView("/api/session/start", { role: "active", phase: "active", epoch: 1 });
  return h.client
    .start()
    .then(() => {
      h.handlers["/api/session/handover"] = () => ({
        _http: 409,
        error: "handover_taken",
        message: "已有另一页在接班",
      });
      return h.client.handover();
    })
    .then(
      () => assert.fail("应当抛错"),
      (err) => {
        assert.equal(err.status, 409);
        assert.equal(err.code, "handover_taken");
        assert.equal(h.client.role, "active");
      }
    );
});

Promise.all(pending).then(() => {
  if (failed > 0) {
    console.error("\nsession-client.test.js: " + failed + " 个用例失败\n");
    process.exit(1);
  }
  console.log("\nsession-client.test.js: " + passed + " 个用例全部通过\n");
});
