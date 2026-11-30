# 文化馆值班插播试播台

值班员在大厅 / 走廊循环节目中插播通知的试播页。Flask 托管单页，浏览器端用
Web Audio 合成循环节目与提示音，按左右声道分播，全部排程在本地完成。

## 启动方式

### Docker Compose（推荐，交付方式）

```bash
docker compose up --build
# 打开 http://localhost:8000
```

容器内用 gunicorn 运行 `app:app`，带 `/healthz` 健康检查。

### 本地直跑

```bash
pip install -r requirements.txt
python app.py            # 开发服务器，:8000
# 或
gunicorn --bind 0.0.0.0:8000 --workers 1 --threads 4 app:app
```

浏览器要求用户手势后才能发声：先点页面上的 **启动试播**。
可点 **声道测试音** 戴耳机核对：左 440Hz=大厅，右 554Hz=走廊。

## 业务规则与实现对应

| 规则 | 实现位置 |
| --- | --- |
| 同一浏览器同时只有一个值班页接单发声，抢启动只放行一个 | `session_coordinator.py` 互斥会话 + `app.js#start` |
| 接班页点「接班」后旧页停止接新单，已接提示（含排队合播）按原安排播完 | `SessionCoordinator.handover` + `app.js` draining 门控 |
| 旧页停声后接班页无需刷新即可点启动（空队列新会话） | `maybeFinishDraining` → release → 接班页 1s 轮询感知 |
| 停声前撤回接班：旧页恢复接单，原排程照常播 | `SessionCoordinator.withdraw` + epoch 纠偏 |
| 旧页被直接关掉：接班页可从空队列开始（release 尽力发 + 租约超时兜底） | `pagehide` sendBeacon + `LEASE_TTL=10s` sweep |
| 单区仅在目标区无提示在播时接单，否则报忙、原安排不变 | `scheduler.js#requestSolo` |
| 双区最多一条待播合播；两区腾空瞬间同时从头播 | `requestJoint` + `tick` |
| 合播开场前，空闲区可插单区提示，仅当播完时刻不晚于合播开场 | `requestSolo` 的窗口校验 |
| 接不下报忙且保留原安排（拒单不改任何状态） | `requestSolo/requestJoint` 只读校验后落库 |
| 待播合播可撤；已响起（含已到开场时刻）的必须播完 | `cancelJoint` |
| 插播只盖住目标区节目，结束从节目当时进度接回 | 节目总线闪避自动化，振荡器从不停止 |
| 切后台标签页，提示按时响起、播完照常接回 | 全部声音按 `audioCtx.currentTime` 预排，音频线程渲染 |
| 页面显示各区在播内容、待播合播开场倒计时、本页会话角色 | `snapshot()` + 100ms UI 刷新 + 会话状态条 |

### 多页会话仲裁（接班/撤回/关页）

服务端 `session_coordinator.py` 是纯内存状态机（单 worker + 锁，原子仲裁），
浏览器端 `static/session.js` 是可注入 fetch/定时器的会话客户端，角色四态：

- `active` 值班页：唯一可接单、可发声的页面；
- `draining` 被接班的旧页：接单/合播/撤单按钮全部禁用，已排定的提示音与
  排队中的合播由 Web Audio 时钟照常播完，本地判定完全停声后自动 `release`；
- `successor` 接班页：静音，1s 快轮询等旧页停声；
- `standby` 旁听/待命：可申请接班。

接口（均 POST JSON `{clientId, epoch?}`）：`/api/session/start|heartbeat|
handover|withdraw|release`。每次所有权变化 epoch 自增，心跳返回最新角色，
客户端发现 epoch 落后直接按服务端视图纠偏。页面卸载用 `sendBeacon` 尽力通知；
通知丢失时由 10s 心跳租约（客户端 4s 续约）自动回收，因此直接关页也不会卡死。

### 架构分层

- `static/scheduler.js` — 纯逻辑排程内核（无 DOM/Audio 依赖，可注入虚拟时钟，可单测）。
- `static/audio-engine.js` — Web Audio 引擎。每区两条总线：
  节目总线（提示期压到 6% 音量，结束自动恢复）与提示音总线（恒定音量，
  不会被闪避误伤），汇入同一个 `ChannelMerger` 的左/右输入。
- `static/session.js` — 多标签页会话客户端（纯逻辑，fetch/定时器可注入）：
  角色状态机、4s 心跳续约、接班期 1s 快轮询、卸载 sendBeacon。
- `static/app.js` — 控制器：逻辑时钟（`performance.now`）与音频时钟
  （`AudioContext.currentTime`）同源换算，事件回调里预排/取消音频节点，
  并按排程区间重建闪避自动化；按会话角色门控接单按钮与停声交班。
- `session_coordinator.py` — 服务端会话仲裁状态机（无 Flask 依赖、可注入时钟单测）。
- `app.py` — 托管页面、健康检查与 `/api/session/*` 仲裁接口；音频实时性不依赖服务端。

提示音均为合成波形：短提示 1.2s（双音叮咚），长提示 3.5s（三音两轮）；
两区循环节目为不同旋律，持续运行。

### 后台标签页为什么可靠

`setInterval` 在后台会被浏览器节流到约 1 次/秒，但本应用的发声不依赖它：
接单/排队瞬间就用音频时钟把振荡器 `start/stop` 时刻排好，由音频渲染线程
准时执行；`setInterval` 只做状态流转与界面刷新。节目音符同理，采用
lookahead 预排（窗口 250ms）。切回前台时 `visibilitychange` 立即补一次
状态同步。离线渲染测试中**完全不给 JS 心跳**，预排的合播仍准时响起。

## 测试与实测结果

```bash
npm test    # 37 个 Node 用例（零依赖，自带 mock）
python3 -m unittest tests.test_session_coordinator -v   # 17 个服务端状态机用例
bash tests/e2e-handover.sh   # 真实 HTTP 双页交班全链路（27 项断言）
```

- `tests/scheduler.test.js`（13）：接单/拒单、合播排队与同播、合播前插单
  窗口、撤销边界、事件流、时刻恰好相等等规则。
- `tests/audio-engine.test.js`（8）：左右声道接线、双总线结构、提示音
  时长与排程一致、预排/撤销/销毁、闪避自动化、节目 lookahead。
- `tests/integration.test.js`（6）：复刻控制器粘合逻辑的全链路，含
  "合播前插单 + 撤销"与无心跳后台推进。
- `tests/session-client.test.js`（10）：会话客户端角色流转、接单门控、
  轮询开关、epoch 纠偏、sendBeacon/keepalive 卸载路径、409 错误处理。
- `tests/test_session_coordinator.py`（17）：互斥启动、接班/撤回、
  release 交班、租约超时回收（含续约续命、双方独立租约）、epoch 失配。
- `tests/e2e-handover.sh`（27 项断言）：对运行中的 gunicorn 发真实 HTTP，
  按两个标签页的调用序列走完全部剧本，含 10 并发抢启动与两次真实 10s 租约等待。

实测结论（本地 gunicorn，命令与 Dockerfile CMD 完全一致）：

- 10 个并发 `/start` 恰好 1 个 active、其余 standby，锁内仲裁无重复值班页。
- 接班后旧页心跳即返回 draining、第三个页面接班 409、值班页自己接班 409；
  撤回后旧页下一次心跳恢复 active，排队合播等本地排程不受任何影响。
- 旧页 release 后会话立刻 idle，接班页轮询当拍可见、再 start 即 active（无需刷新）。
- 不发 release 直接"关页"：10s 租约后服务端自动 sweep 为 idle，接班页可空队列启动；
  接班期间旧页关页、接班页关页两条回收路径均验证。
- `/`、五个静态资源、`/healthz` 均 200；409/400 返回结构化错误体；compose YAML 已解析校验。

历史实测中发现并修复的两个真实缺陷（保留记录）：

1. 长提示音事件原排到 3.3s，与排程层声明的 3.5s 不符 → 重排为严格 3.5s。
2. 提示音与节目最初共用一条总线，闪避把提示音自己也压低了（渲染 RMS
   从 0.18 掉到 0.012）→ 拆成节目/提示双总线。

另有真实 Web Audio 渲染验证（`OfflineAudioContext`，依赖只装在临时目录、
不进项目）6 项，逐采样核对：声道零串音、闪避/恢复、预排合播无心跳准时
响起、撤销后无提示音注入、长提示 3.5s 边界精确。

## 手工试听核对清单

1. 启动试播，点声道测试音确认左右。
2. 大厅接长提示 → 申请合播（进入待播，显示倒计时）→ 走廊插短提示
   （能接）→ 走廊再插长提示（报忙，合播时间不变）→ 等大厅腾空，两区
   同时从头播合播，播完节目各自接回。
3. 排队一条合播后点撤销：提示音不会响，节目安排不变；合播响起后撤销
   按钮无效，提示播完。
4. 排队合播后切到别的标签页等开场：声音仍准时双区响起，切回页面状态
   已正确追上。
5. 多页接班（两个标签页打开同一地址）：
   - 两页几乎同时点「启动试播」：只有一页进入值班中，另一页状态条显示待命、
     接单按钮全部禁用。
   - 待命页点「接班」：旧页状态条变"交班排水中"且接单按钮禁用；在旧页
     排一条合播排队，确认合播仍准时双区播完，旧页播完后自动停声交班。
   - 接班页状态条变可启动后，不刷新直接点「启动试播」：从空队列开始发声。
   - 再演一次接班，在旧页停声前点接班页的「撤回接班申请」：旧页恢复值班中、
     接单按钮重新可用，原排程提示照常响起。
   - 接班进行中直接关掉旧页标签：最多 10s 后接班页可启动（空队列）。

## 余项 / 已知边界

- 本环境未安装 Docker，compose 文件已做 YAML 与配置校验、Dockerfile 已核对
  会把 `session_coordinator.py` 打入镜像，但未实际 `docker compose up`；
  已用与 CMD 完全一致的 gunicorn 命令本地实测全部接口与交班剧本。
- 无真实声卡/耳机与无头浏览器，多页仲裁用真实 HTTP 双客户端脚本验证，
  音频侧结论仍来自离线渲染的逐采样断言；建议上线前按清单第 5 条手工过一遍。
- 会话状态只存服务端进程内存：gunicorn 固定单 worker，重启进程即清空
  （等价全员重新开始）；多副本部署需换共享存储，当前未包含。
- 刷新页面会重置本页排程（音频状态只存内存，设计为单次值班试播）；
  刷新后该标签以新 clientId 重新参与仲裁，旧身份靠 10s 租约回收。
- 心跳租约 10s：直接关页后接班页最坏需要等约 10s 才能启动；正常交班
  走 release 是即时的，不受租约影响。
