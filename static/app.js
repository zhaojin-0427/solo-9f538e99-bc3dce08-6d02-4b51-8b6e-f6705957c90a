/*
 * 试播页控制器：把纯逻辑 Scheduler、Web Audio 引擎与会话仲裁粘合起来。
 *
 * 时钟映射：Scheduler 使用 performance 时间轴（秒）；
 * AudioEngine 使用 audioCtx.currentTime（同一时间轴，二者同源，偏差恒定）。
 * 每个音频事件用 audioBase + (逻辑时刻 - perfBase) 换算后交给 Web Audio 预排，
 * 因此标签页切到后台、setInterval 被节流时，声音仍按时响起、节目照常接回。
 *
 * 多页仲裁：SessionClient 与服务端协调，本页只有 role=active 时才能接单发声；
 * draining（被接班）时停止接新单，已接提示与排队合播按原安排播完，
 * 停声后自动 release，接班页下一次轮询即可在不刷新的情况下启动。
 */
(function () {
  "use strict";

  const ZONE_LABEL = { hall: "大厅(左声道)", corridor: "走廊(右声道)" };
  const TYPE_LABEL = { short: "短提示音", long: "长提示音" };

  const els = {
    startBtn: document.getElementById("start-btn"),
    audioState: document.getElementById("audio-state"),
    soloZone: document.getElementById("solo-zone"),
    soloType: document.getElementById("solo-type"),
    soloBtn: document.getElementById("solo-btn"),
    jointType: document.getElementById("joint-type"),
    jointBtn: document.getElementById("joint-btn"),
    cancelJointBtn: document.getElementById("cancel-joint-btn"),
    testBtn: document.getElementById("test-btn"),
    handoverBtn: document.getElementById("handover-btn"),
    withdrawBtn: document.getElementById("withdraw-btn"),
    sessionPanel: document.getElementById("session-panel"),
    sessionRole: document.getElementById("session-role"),
    sessionDetail: document.getElementById("session-detail"),
    sessionHint: document.getElementById("session-hint"),
    log: document.getElementById("event-log"),
    clock: document.getElementById("clock"),
    zones: {
      hall: {
        card: document.getElementById("zone-hall"),
        status: document.getElementById("hall-status"),
        detail: document.getElementById("hall-detail"),
        progress: document.getElementById("hall-progress"),
      },
      corridor: {
        card: document.getElementById("zone-corridor"),
        status: document.getElementById("corridor-status"),
        detail: document.getElementById("corridor-detail"),
        progress: document.getElementById("corridor-progress"),
      },
    },
    pending: document.getElementById("pending-joint"),
  };

  let ctx = null;
  let engine = null;
  let scheduler = null;
  let perfBase = 0;
  let audioBase = 0;
  let refreshTimer = null;
  let running = false; // 本页音频/排程是否已启动（与服务端角色相互独立）

  const session = new SessionClient({
    onRoleChange: handleRoleChange,
    onError: (err) => logLine("会话协调失败：" + err.message, "err"),
  });

  const toAudioTime = (logicalTime) => audioBase + (logicalTime - perfBase);
  const nowPerf = () => performance.now() / 1000;

  function logLine(text, kind) {
    const row = document.createElement("div");
    row.className = "log-line " + (kind || "");
    const t = running ? (performance.now() / 1000 - perfBase).toFixed(2) : "0.00";
    row.textContent = "[" + t.padStart(6, "0") + "s] " + text;
    els.log.prepend(row);
    while (els.log.childElementCount > 60) {
      els.log.lastChild.remove();
    }
  }

  /** 依据排程快照，重建两个区的节目闪避自动化。 */
  function refreshDucking() {
    if (!engine) return;
    const nowAudio = ctx.currentTime;
    for (const zone of Scheduler.ZONES) {
      const intervals = scheduler
        .intervalsForZone(zone)
        .map((iv) => ({
          startAt: toAudioTime(iv.startAt),
          endAt: toAudioTime(iv.endAt),
        }));
      engine.applyDucking(zone, intervals, nowAudio);
    }
  }

  function handleEvent(ev) {
    switch (ev.type) {
      case "soloAccepted": {
        const p = scheduler.getPrompt(ev.detail.id);
        engine.schedulePrompt(p, toAudioTime(p.startAt));
        logLine(
          "单区接单：" + ZONE_LABEL[ev.detail.zone] + " · " +
            TYPE_LABEL[ev.detail.type] + "（" + ev.detail.id + "）",
          "ok"
        );
        refreshDucking();
        break;
      }
      case "jointQueued": {
        const p = scheduler.getPrompt(ev.detail.id);
        // 预排到未来开场时刻；撤单时整体取消
        engine.schedulePrompt(p, toAudioTime(p.startAt));
        logLine(
          "合播已排队：" + TYPE_LABEL[ev.detail.type] + "（" + ev.detail.id +
            "），将于 " + ev.detail.startAt.toFixed(2) + "s 双区同播",
          "warn"
        );
        refreshDucking();
        break;
      }
      case "jointStarted": {
        const p = scheduler.getPrompt(ev.detail.id);
        // 立即开场的合播此前没有预排节点；排队转开播的节点早已排好
        if (!engine.promptNodes.has(p.id)) {
          engine.schedulePrompt(p, toAudioTime(p.startAt));
        }
        logLine(
          "合播响起：双区同时从头播放 " + TYPE_LABEL[ev.detail.type] +
            "（" + ev.detail.id + "）",
          "warn"
        );
        refreshDucking();
        break;
      }
      case "jointCancelled":
        engine.cancelPrompt(ev.detail.id);
        logLine("待播合播已撤销（" + ev.detail.id + "），原节目安排不变", "info");
        refreshDucking();
        break;
      case "promptEnded":
        engine.disposePrompt(ev.detail.id);
        logLine(
          "提示播完（" + ev.detail.id + "），目标区节目从当时进度接回",
          "ok"
        );
        refreshDucking();
        maybeFinishDraining();
        break;
      case "rejected":
        logLine("报忙拒单：" + ev.detail.reason, "err");
        break;
      default:
        break;
    }
  }

  function render() {
    if (!scheduler) return;
    const snap = scheduler.snapshot();
    els.clock.textContent = (snap.now - perfBase).toFixed(1) + "s";

    for (const zone of Scheduler.ZONES) {
      const view = snap.zones[zone];
      const ui = els.zones[zone];
      const bar = ui.progress;
      const pct = Math.round(engine.programProgress(zone) * 100);
      bar.style.width = pct + "%";
      bar.textContent = pct + "%";

      if (view.busy) {
        ui.card.classList.add("busy");
        ui.status.textContent = view.prompt.isJoint ? "合播提示中" : "插播提示中";
        ui.detail.textContent =
          TYPE_LABEL[view.prompt.type] + " · " + view.prompt.id +
          " · 剩余 " + view.prompt.remaining.toFixed(1) + "s · 节目已压低并继续走进度";
      } else {
        ui.card.classList.remove("busy");
        ui.status.textContent = "循环节目播放中";
        ui.detail.textContent = AudioEngine.MELODIES[zone].name + "（正常音量）";
      }
    }

    if (snap.pendingJoint) {
      const pj = snap.pendingJoint;
      els.pending.className = "";
      els.pending.classList.add("pending");
      els.pending.innerHTML =
        "<strong>待播合播 " + pj.id + "</strong>：" + TYPE_LABEL[pj.type] +
        " · " + pj.startsIn.toFixed(1) + "s 后双区同时开场" +
        "（开场 " + (pj.startAt - perfBase).toFixed(2) + "s）";
      els.cancelJointBtn.disabled = !session.canTakeOrders();
    } else {
      els.pending.className = "";
      els.pending.textContent = "当前没有待播合播";
      els.cancelJointBtn.disabled = true;
    }
  }

  /** 本页排程是否已彻底停声：无在播提示、无待播合播、音频侧无残留提示节点。 */
  function isSilent() {
    if (!scheduler) return true;
    const snap = scheduler.snapshot();
    return (
      !snap.zones.hall.busy &&
      !snap.zones.corridor.busy &&
      snap.pendingJoint === null &&
      engine.promptNodes.size === 0
    );
  }

  /** draining 期间每播完一条提示检查一次：全部播完即停声交班。 */
  function maybeFinishDraining() {
    if (session.role === "draining" && isSilent()) {
      logLine("已接提示（含排队合播）全部播完，本页停声并交班", "info");
      teardownPlayback();
      session
        .release(false)
        .then(() => logLine("交班完成：接班页现在可以启动（无需刷新）", "ok"))
        .catch((err) =>
          logLine("交班通知失败，将由心跳租约自动回收：" + err.message, "err")
        );
    }
  }

  function start() {
    session
      .start()
      .then((view) => {
        if (view.role !== "active") {
          logLine("启动被拒：已有另一页在值班，本页进入待命，可点“接班”申请接手", "err");
          flashError(els.startBtn);
          return;
        }
        beginPlayback();
      })
      .catch((err) => {
        logLine("启动失败：" + err.message, "err");
        flashError(els.startBtn);
      });
  }

  /** 拿到值班权后建立音频上下文与排程（仅在本页尚未运行时）。 */
  function beginPlayback() {
    if (running) return;
    ctx = new (window.AudioContext || window.webkitAudioContext)();
    // 部分浏览器即便在点击事件里建上下文也处于 suspended，显式恢复
    if (ctx.state === "suspended") ctx.resume();
    perfBase = performance.now() / 1000;
    audioBase = ctx.currentTime;

    scheduler = new Scheduler(nowPerf);
    scheduler.onEvent = handleEvent;
    engine = new AudioEngine(ctx);
    engine.startProgram("hall");
    engine.startProgram("corridor");

    // 逻辑心跳：只负责状态流转与 UI；真正发声由 Web Audio 时钟保证
    refreshTimer = setInterval(() => {
      scheduler.tick();
      render();
    }, 100);

    running = true;
    els.audioState.textContent = "运行中（" + ctx.state + "）";
    [els.soloBtn, els.jointBtn, els.testBtn].forEach((b) => (b.disabled = false));
    logLine("试播开始：大厅=左声道，走廊=右声道，循环节目已上线", "info");
    render();
  }

  /** 停声：停掉逻辑心跳与全部音频节点，恢复到启动前的页面状态（不刷新）。 */
  function teardownPlayback() {
    if (!running) return;
    if (refreshTimer) {
      clearInterval(refreshTimer);
      refreshTimer = null;
    }
    if (engine) {
      for (const id of Array.from(engine.promptNodes.keys())) {
        engine.disposePrompt(id);
      }
      engine.stopAll();
    }
    if (ctx && ctx.state !== "closed") {
      ctx.close().catch(() => {});
    }
    ctx = null;
    engine = null;
    scheduler = null;
    running = false;
    els.audioState.textContent = "已停声（可重新启动）";
    [els.soloBtn, els.jointBtn, els.cancelJointBtn, els.testBtn].forEach(
      (b) => (b.disabled = true)
    );
    for (const zone of Scheduler.ZONES) {
      const ui = els.zones[zone];
      ui.card.classList.remove("busy");
      ui.status.textContent = "未启动";
      ui.detail.textContent = "—";
      ui.progress.style.width = "0%";
      ui.progress.textContent = "";
    }
    els.pending.className = "";
    els.pending.textContent = "当前没有待播合播";
    els.clock.textContent = "0.0s";
  }

  // 从后台标签页切回时立即补心跳：声音从未中断，这里只让界面尽快追上真实状态
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState !== "visible") return;
    if (scheduler) {
      scheduler.tick();
      render();
    }
    session.poll().catch(() => {});
  });

  // ---- 会话角色变化 -> UI 门控 ----
  function handleRoleChange(role, previous, view) {
    renderSessionBar(role, view);
    if (role === "active") {
      els.startBtn.disabled = running; // 已在播则无需再启动
      if (!running) {
        logLine(
          previous === "successor"
            ? "旧页已停声交班，本页取得值班权（空队列，可直接启动试播）"
            : "本页取得值班权",
          "ok"
        );
      }
    } else {
      els.startBtn.disabled = role !== "standby";
    }

    if (role === "draining") {
      // 停止接新单：接单类按钮全部禁用；已接提示与排队合播照常播
      [els.soloBtn, els.jointBtn].forEach((b) => (b.disabled = true));
      logLine("接班申请已登记：本页停止接新单，已接提示（含排队合播）按原安排播完", "warn");
      if (isSilent()) maybeFinishDraining();
    }

    if (role === "successor") {
      [els.soloBtn, els.jointBtn, els.cancelJointBtn, els.testBtn].forEach(
        (b) => (b.disabled = true)
      );
      logLine("已申请接班：等待旧页播完停声，期间本页保持静默", "info");
    }

    if (role === "standby" && previous === "draining") {
      // 服务端已完成交班回收（release 回执或心跳纠偏）
      logLine("会话已释放，本页回到待命", "info");
    }
    if (role === "active" && previous === "draining") {
      // 接班申请在停声前被撤回：恢复接单，原排程未受影响
      [els.soloBtn, els.jointBtn, els.testBtn].forEach((b) => (b.disabled = false));
      logLine("接班申请已撤回：本页恢复接单，原有提示安排照常播放", "ok");
    }
  }

  function renderSessionBar(role, view) {
    const panel = els.sessionPanel;
    panel.className = "session-panel role-" + role;
    els.sessionDetail.textContent =
      "本页身份 " + session.clientId + " · 服务端纪元 " +
      (view && typeof view.epoch === "number" ? view.epoch : "-");
    const map = {
      standby: {
        label: "待命（无值班权，静音）",
        hint: "已有另一页在值班，或尚无会话。点“接班”可申请接手；值班页停声后本页才能启动。",
      },
      active: {
        label: "值班中（可接单发声）",
        hint: "本页持有值班权：接单、合播、撤销均由本页处理；其他页面静音待命。",
      },
      draining: {
        label: "交班排水中（停止接新单，已接提示播完即停）",
        hint: "接班页已申请接手。本页不再接新单，正在播放的提示与排队中的合播会按原安排播完。",
      },
      successor: {
        label: "接班等待中（静音，等旧页停声）",
        hint: "旧页播完已接提示后会自动交班；停声前可点“撤回接班申请”恢复旧页接单。",
      },
    };
    const item = map[role] || map.standby;
    els.sessionRole.textContent = item.label;
    els.sessionHint.textContent = item.hint;
    els.handoverBtn.disabled = !(role === "standby");
    els.withdrawBtn.disabled = !(role === "successor");
    if (scheduler) render();
  }

  function requestSolo() {
    if (!session.canTakeOrders()) {
      logLine("本页无值班权或已进入交班，不能接单", "err");
      return;
    }
    const zone = els.soloZone.value;
    const type = els.soloType.value;
    const res = scheduler.requestSolo(zone, type);
    if (!res.ok) flashError(els.soloBtn);
  }

  function requestJoint() {
    if (!session.canTakeOrders()) {
      logLine("本页无值班权或已进入交班，不能申请合播", "err");
      return;
    }
    const type = els.jointType.value;
    const res = scheduler.requestJoint(type);
    if (!res.ok) flashError(els.jointBtn);
  }

  function cancelJoint() {
    if (!session.canTakeOrders()) {
      logLine("交班期间不允许改动原安排，撤单已忽略", "err");
      return;
    }
    const res = scheduler.cancelJoint();
    if (!res.ok) {
      logLine("撤销失败：" + res.reason, "err");
      flashError(els.cancelJointBtn);
    }
  }

  function requestHandover() {
    els.handoverBtn.disabled = true;
    session
      .handover()
      .then((view) => {
        if (view.role === "standby" && view.phase === "idle") {
          // 旧页刚好已停声/被回收：直接取得启动资格（下一次角色同步即 active 由 start 完成）
          logLine("值班会话已清空，本页可直接启动", "info");
        }
      })
      .catch((err) => {
        logLine("接班申请失败：" + err.message, "err");
        flashError(els.handoverBtn);
        els.handoverBtn.disabled = false;
      });
  }

  function withdrawHandover() {
    session
      .withdraw()
      .then(() => logLine("已撤回接班申请", "info"))
      .catch((err) => {
        logLine("撤回失败：" + err.message, "err");
        flashError(els.withdrawBtn);
      });
  }

  /** 左右声道测试音：左 440Hz / 右 554Hz，各 0.8s，方便戴耳机核对声道。 */
  function channelTest() {
    const t0 = ctx.currentTime + 0.1;
    [
      { zone: "hall", freq: 440 },
      { zone: "corridor", freq: 554.37 },
    ].forEach((item) => {
      const osc = ctx.createOscillator();
      const g = ctx.createGain();
      osc.type = "sine";
      osc.frequency.value = item.freq;
      g.gain.setValueAtTime(0.0001, t0);
      g.gain.exponentialRampToValueAtTime(0.25, t0 + 0.05);
      g.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.8);
      osc.connect(g).connect(engine.zoneBuses[item.zone]);
      osc.start(t0);
      osc.stop(t0 + 0.85);
    });
    logLine("声道测试：左(大厅)440Hz / 右(走廊)554Hz", "info");
  }

  function flashError(btn) {
    btn.classList.add("flash-err");
    setTimeout(() => btn.classList.remove("flash-err"), 450);
  }

  // 页面卸载：尽力通知服务端立即释放；发不出去还有租约超时兜底
  window.addEventListener("pagehide", () => {
    session.release(true);
  });

  document.addEventListener("DOMContentLoaded", () => {
    els.startBtn.addEventListener("click", start);
    els.soloBtn.addEventListener("click", requestSolo);
    els.jointBtn.addEventListener("click", requestJoint);
    els.cancelJointBtn.addEventListener("click", cancelJoint);
    els.testBtn.addEventListener("click", channelTest);
    els.handoverBtn.addEventListener("click", requestHandover);
    els.withdrawBtn.addEventListener("click", withdrawHandover);
    [els.soloBtn, els.jointBtn, els.cancelJointBtn, els.testBtn].forEach(
      (b) => (b.disabled = true)
    );
    renderSessionBar("standby", null);
    session.beginHeartbeat();
  });

  // 暴露给浏览器控制台/自检脚本
  window.__pilot = {
    get scheduler() {
      return scheduler;
    },
    get engine() {
      return engine;
    },
    get session() {
      return session;
    },
  };
})();
