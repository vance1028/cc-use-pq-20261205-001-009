# 巡展体验舱离线网关

现场电脑保存门磁、人数和虚拟播放控制器的上报，值班员可以开场、停场、办理维护及查看交班记录。示例是合成的巡展场地。虚拟控制器用于软件联调，真实设备接入需要各自的本地保护和经过验证的驱动。

多个体验舱接在同一回路时，网关按回路容量统一调度开场：每个节目可在布局中声明起机功率与最长起机时段，控制器也可上报实测功率阶段；已取出且仍可能执行的开始指令一律计入承诺，起机阶段有实测结束证据（或超过配置的最长起机时段）后立即释放峰值容量。容量不足的场次进入回路等候队列，短起机节目可在不侵占已承诺窗口的前提下先行，最久等待组有插队次数与等待时长保护，不会被持续插队。恢复后各舱场次的开场确定性分为尚在等候、已有启动窗口、确已开场、启动结果未明四类。

## 运行

运行时为 Node.js 24.22.2、npm 11.19.1，使用内置 HTTP、SQLite 和测试运行器。

```sh
npm test
npm run build
npm run acceptance
npm run acceptance:power
```

验收命令在临时目录建立网关库、设备队列和本地 HTTP 服务，实际执行配对、开场、门磁变化、重开数据库、停场确认和交班查询。`acceptance:power` 另跑共享回路场景：大功率组等候、短起机组插队、实测功率阶段提前释放、取令后重启的启动结果未明与恢复对账。正常服务启动方式如下。

```sh
npm start -- --layout samples/layout.json --credentials /path/to/local-credentials.json --database var/venue.sqlite
```

服务监听 127.0.0.1，默认端口 9400。凭据文件由场地管理方保管，包含 `operators` 数组和 `devices` 对象。每个工作人员提供 `id`、`role` 和独立的 `token`，每台设备的令牌以设备 ID 为键，覆盖布局内的全部设备。令牌应随机生成，使用 24–128 个 URL 安全字符。运行中修改布局前应先保存旧场馆的交班记录，新布局使用独立数据库。

## 日常操作

所有业务接口使用 `Authorization: Bearer <token>`。POST 请求体使用 JSON，工作人员的写请求另带 `Idempotency-Key`。一次成功写入可以用原身份、原请求键和相同内容重试，返回当时确认的结果，客户端另用 GET 查询当前状态。

| 使用者 | 方法和路径 | 请求或读取内容 |
| --- | --- | --- |
| 主管 | POST /v1/devices/{device}/pair | 提供 `expectedGeneration`、本次启动的 `boot` |
| 设备 | GET /v1/devices/{device} | 查看本设备的绑定、下一序号和观测 |
| 设备 | POST /v1/devices/{device}/frames | 上报单帧 |
| 设备 | POST /v1/devices/{device}/batch | 提供最多 64 帧的 `frames` |
| 控制器 | POST /v1/devices/{device}/poll | 提供 `generation`、`boot`，空闲时返回空指令；开始指令携带节目的起机功率参数 |
| 值班员 | POST /v1/zones/{zone}/sessions | 提供 `program`、`guests`、`durationMs`；可选 `latestStartAt`（绝对最迟开场毫秒）或 `maxWaitMs`（相对等待预算） |
| 值班员 | POST /v1/sessions/{session}/stop | 提供现场 `reason`；对尚在等候的场次等于取消排队，按未投递取消结算 |
| 主管 | POST /v1/zones/{zone}/maintenance | 提供 `enabled` 和 `reason` |
| 值班员 | POST /v1/zones/{zone}/holds/{hold}/ack | 提供 `reason`，登记接手处理 |
| 主管 | POST /v1/zones/{zone}/holds/{hold}/clear | 提供 `reason`，检查恢复条件 |
| 工作人员 | GET /v1/zones 和 GET /v1/zones/{zone} | 查看当前场次、阻断原因、设备证据和本舱所在回路的电力摘要 |
| 工作人员 | GET /v1/circuits 和 GET /v1/circuits/{circuit} | 查看回路容量、起机/持续用电承诺、可用容量、等候队列及各组的开场状态 |
| 工作人员 | GET /v1/sessions/{session} | 追踪场次、指令、结束结果和 `startup` 开场确定性（`waiting`/`window`/`running`/`unknown`） |
| 工作人员 | GET /v1/events | 可按 `zone`、`device`、`session`、`kind` 过滤，以 `after` 和 `limit` 翻页；含 `session_waiting`、`session_queue_jumped` 事件 |
| 工作人员 | GET /v1/handoff | 必填毫秒参数 `from`、`to`，可选 `zone` |

主管可办理值班员操作。观察员有工作人员查询权限。设备凭据只能用于本设备，控制器单独具有取令能力。API 细节和节点端启动方式见 [现场设备协议](docs/protocol.md)。

交班窗口按网关记录时间采用左闭右开区间，最长 12 小时。请求、运行、结束分别归入发生转换的窗口。已确认运行时长取运行确认到最早的停场请求或计划结束时刻；未确认场次另计。报告中的当前舱况取查询当时的同一数据库读快照，`eventThrough` 对应该次读快照的事件上界。

## 共享回路与开场排队

布局顶层用 `circuits` 声明回路（`id`、`name`、`capacityW`、可选 `baseLoadW`、`fairnessMs`、`maxJumpCount`），每个舱位用 `circuit` 字段归入一个回路。顶层 `programs`（数组或 `id` 键对象均可）为每个节目声明 `startPowerW`（起机峰值）、`startupMaxMs`（最长起机时段）和 `runPowerW`（稳定持续用电）；舱位也可用 `startPowerW`、`startupMaxMs`、`runPowerW` 或 `power` 对象提供缺省值。未配置回路的舱位保持原有“条件满足即发开始指令”的行为。

回路占用按以下口径实时计算：已确认运行且起机阶段未结束的舱计入节目起机峰值；收到 `power.phase = "steady"` 的实测功率阶段（或达到 `startupMaxMs` 上限）后改为持续用电（有实测 `power.watts` 时取实测值）；已创建且尚未终态、仍在有效期内的开始指令（含控制器已取令但回执/功率报告未返回的情况）按起机峰值计入承诺，即使暂时没有任何耗电遥测。任何调度都不会让 `起机合计 + 持续用电 + 回路基础负荷` 超过 `capacityW`。

值班员创建开场时若预算不足，场次落为 `waiting`（尚在等候），不生成可执行指令，界面不会显示为已开。调度在每次写入和周期 tick 中运行：最久等候组优先；它当前无法容纳时，仍满足舱门/人数/新鲜度等条件且带最迟开场时间的短起机组可按截止时间、起机功率、到达顺序插队，但最久组的插队次数达到 `maxJumpCount`（默认 2）或等待达到 `fairnessMs`（默认 10 秒）后，调度停止放行新的插队，直到该组获得容量。超过最迟开场时间仍未兑现的等候场次按 `cancelled_before_delivery`（原因 `latest_start_deadline`）结束；值班员也可用停场接口取消等候场次。

控制器样本可在 `mode`、`commandId` 之外携带功率阶段反馈：`power: { phase: "startup" | "steady" | "idle", watts: <整数瓦> }`，或扁平的 `powerW`/`powerPhase`（兼容 `peak`、`warmup`、`running`、`stable` 等同义写法）。虚拟控制器在收到带功率参数的开始指令后，会先上报起机阶段功率，越过 `startupMaxMs` 后在后续观测中上报稳定阶段功率。

恢复（重开数据库/重启网关）后，`GET /v1/circuits` 与场次视图中的 `startup.state` 给出四种区分：`waiting` 尚在等候（无开始指令）、`window` 已有启动窗口（指令已生成待取，或已收到 applied 回执但物理状态未确认）、`running` 确已开场（控制器运行状态与指令匹配）、`unknown` 启动结果未明（指令已被控制器取走但尚无 applied/运行证据，典型为取令后、功率报告前重启）。`unknown` 组的峰值承诺继续占用容量，直到回执与实测证据到达、指令超时或被停场结算。
