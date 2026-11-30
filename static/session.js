/*
 * 试播会话协调器（浏览器端）。
 *
 * 与服务端 SessionCoordinator 配合，维护本标签页在多页仲裁中的角色：
 *   standby    未启动 / 旁听中（不能接单、不能发声）
 *   active     持值班权：可接单、循环节目与提示音正常播放
 *   successor  已申请接班，等待旧页停声
 *   draining   值班页收到接班申请：停止接新单，已接提示（含排队合播）播完
 *
 * 设计要点：
 *  - 一切以服务端心跳返回的 role/epoch 为准；本地 epoch 落后即按服务端纠偏，
 *    乱序/重试请求不会破坏状态。
 *  - 心跳租约兜底：页面被直接关闭时，unload 尽力发 release，
 *    即使没发出去，服务端也会在租约超时后回收。
 *  - 纯逻辑模块：fetch、定时器、navigator 均可注入，Node 单测零依赖。
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) {
    module.exports = factory();
  } else {
    root.SessionClient = factory();
  }
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  const HEARTBEAT_MS = 4000;
  const POLL_MS = 1000;
  const ROLES = ["standby", "active", "draining", "successor"];

  function makeClientId() {
    const rand =
      typeof crypto !== "undefined" && crypto.randomUUID
        ? crypto.randomUUID()
        : "id-" + Math.random().toString(36).slice(2) + Date.now().toString(36);
    return "tab-" + String(rand).slice(0, 18);
  }

  function SessionClient(options) {
    options = options || {};
    this._fetch = options.fetch || (typeof fetch !== "undefined" ? fetch.bind(undefined) : null);
    this._setInterval = options.setInterval || (typeof setInterval !== "undefined" ? setInterval : null);
    this._clearInterval =
      options.clearInterval || (typeof clearInterval !== "undefined" ? clearInterval : null);
    this._sendBeacon =
      options.sendBeacon ||
      (typeof navigator !== "undefined" && navigator.sendBeacon
        ? navigator.sendBeacon.bind(navigator)
        : null);
    this._now = options.now || (typeof Date !== "undefined" ? () => Date.now() : () => 0);

    this.clientId = options.clientId || makeClientId();
    this.role = "standby";
    this.epoch = null;
    this.onRoleChange = options.onRoleChange || function () {};
    this.onError = options.onError || function () {};

    this._heartbeatTimer = null;
    this._pollTimer = null;
    this._stopped = false;
  }

  SessionClient.ROLES = ROLES;
  SessionClient.HEARTBEAT_MS = HEARTBEAT_MS;
  SessionClient.POLL_MS = POLL_MS;

  SessionClient.prototype._api = function (path, body) {
    const payload = Object.assign({ clientId: this.clientId, epoch: this.epoch }, body || {});
    return this._fetch(path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    }).then((res) =>
      res.json().then((data) => {
        if (!res.ok) {
          const err = new Error(data.message || ("HTTP " + res.status));
          err.status = res.status;
          err.code = data.error;
          throw err;
        }
        return data;
      })
    );
  };

  SessionClient.prototype._apply = function (view) {
    const previous = this.role;
    if (typeof view.epoch === "number") this.epoch = view.epoch;
    this.role = view.role;
    if (previous !== view.role) {
      this.onRoleChange(view.role, previous, view);
    }
    this._syncTimers();
    return view;
  };

  /** 仅按心跳/轮询返回值同步，不触发额外请求；epoch 失配由服务端视图纠偏。 */
  SessionClient.prototype._syncTimers = function () {
    const needPoll = this.role === "successor" || this.role === "draining";
    if (needPoll && this._pollTimer === null && this._setInterval) {
      this._pollTimer = this._setInterval(() => this.poll().catch(() => {}), POLL_MS);
    } else if (!needPoll && this._pollTimer !== null && this._clearInterval) {
      this._clearInterval(this._pollTimer);
      this._pollTimer = null;
    }
  };

  SessionClient.prototype.start = function () {
    return this._api("/api/session/start").then((view) => this._apply(view));
  };

  SessionClient.prototype.handover = function () {
    return this._api("/api/session/handover").then((view) => this._apply(view));
  };

  SessionClient.prototype.withdraw = function () {
    return this._api("/api/session/withdraw").then((view) => this._apply(view));
  };

  SessionClient.prototype.heartbeat = function () {
    if (this._stopped) return Promise.resolve(null);
    return this._api("/api/session/heartbeat").then((view) => this._apply(view));
  };

  /** 接班页/交班页快速轮询，用于停声瞬间无需等待心跳即可切换。 */
  SessionClient.prototype.poll = function () {
    if (this._stopped) return Promise.resolve(null);
    return this._api("/api/session/heartbeat").then((view) => this._apply(view));
  };

  /**
   * 放弃本页在服务端的会话痕迹。
   * pageUnload=true 时优先 sendBeacon（页面卸载也能发出去），失败再退回普通请求。
   */
  SessionClient.prototype.release = function (pageUnload) {
    const payload = JSON.stringify({ clientId: this.clientId, epoch: this.epoch });
    this._stopped = true;
    this._stopTimers();
    if (pageUnload && this._sendBeacon) {
      try {
        const blob = new Blob([payload], { type: "application/json" });
        const queued = this._sendBeacon("/api/session/release", blob);
        if (queued) return Promise.resolve(true);
      } catch (_) {
        /* 退回 fetch 路径 */
      }
    }
    if (!this._fetch) return Promise.resolve(false);
    return this._fetch("/api/session/release", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: payload,
      keepalive: true,
    })
      .then(() => true)
      .catch(() => false);
  };

  SessionClient.prototype._stopTimers = function () {
    if (this._heartbeatTimer !== null && this._clearInterval) {
      this._clearInterval(this._heartbeatTimer);
      this._heartbeatTimer = null;
    }
    if (this._pollTimer !== null && this._clearInterval) {
      this._clearInterval(this._pollTimer);
      this._pollTimer = null;
    }
  };

  /** 启动周期性心跳（active/draining/successor 期间续约，standby 也续约以保持待命身份）。 */
  SessionClient.prototype.beginHeartbeat = function () {
    if (this._heartbeatTimer !== null || !this._setInterval) return;
    this._heartbeatTimer = this._setInterval(() => {
      this.heartbeat().catch((err) => this.onError(err));
    }, HEARTBEAT_MS);
    this._syncTimers();
  };

  SessionClient.prototype.isActive = function () {
    return this.role === "active";
  };

  /** 是否允许接单/申请合播：只有持值班权且未进入交班排水期。 */
  SessionClient.prototype.canTakeOrders = function () {
    return this.role === "active";
  };

  return SessionClient;
});
