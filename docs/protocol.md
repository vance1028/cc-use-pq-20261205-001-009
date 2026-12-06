# 现场设备协议

## 设备身份与补传

场地布局将一个门磁、人数传感器和控制器绑定到每个舱位。主管为设备开通 `generation` 和 `boot`，设备从序号 1 上报。单帧字段如下。

| 字段 | 含义 |
| --- | --- |
| generation、boot | 主管配对得到的绑定身份 |
| seq | 当前绑定下的连续正整数 |
| observedAt | 设备观测的 UTC Unix 毫秒，同次启动内非递减 |
| kind | sample 或仅限控制器的 ack |
| data | 与设备职责对应的对象 |

门磁样本用 `closed` 表示闭合，人数样本使用整数 `count`，控制器样本使用 `mode`（idle、running、fault）和 `commandId`。未执行任何指令的控制器可报告 `commandId: null`。控制器样本还可携带实测功率阶段：`power` 为 `{ "phase": "startup" | "steady" | "idle", "watts": <非负整数> }`，或使用扁平字段 `powerW` 与 `powerPhase`；阶段名兼容 `peak`/`warmup`（起机）、`running`/`stable`/`normal`（稳定）等同义写法。功率反馈只是证据，不改变序号、回执和新鲜度规则。回执包含 `commandId`、`result`（applied 或 rejected），拒绝时需带简短 `reason`。

网关按序号接受帧，同一绑定、序号和内容重复提交，返回初次处理结果。序号不连续、内容冲突或观测时间非法时保留原进度。允许的未来时钟偏差在布局中配置，已接收的未来观测在新鲜度计算中截到接收时刻。比历史窗口还旧的帧只归档，不更新舱况。批次按顺序逐帧提交，HTTP 响应中的 `results` 可含不同状态，成功帧的 `value` 保留对应 `seq` 和 `generation`。节点只清退收到正确回执的连续前缀。设备应在各自的新鲜度窗口内持续上报，即使内容没有变化。

## 控制和交接

只有人数相符、门闭合、控制器待机且设备状态均新鲜时能开场。停场前会撤下尚未取出的开始指令；已经取出过的开始必须走停场确认。控制器要按绑定、指令 ID 与整数 `ordinal` 识别重发和覆盖，拒绝执行已过 `expiresAt` 的指令。设备确认动作已经生效后发送回执，再发送带同一指令 ID 的实测状态，两条消息可在不同时间到达。运行受设备本地的 `durationMs` 限制，网关也独立安排到时停场。

网关根据接收时间、设备时间和绑定检查证据。新观测赶不上已失效的状态窗口时会先触发停场，补传不能追溯地恢复已失去的启动资格。迟到回执留在事件流中，停场未确认的舱位进入安全留置。要解除留置，值班员先接手登记，主管确认旧交付窗口已经结束，之后有足够新的、同舱的空舱、门磁和控制器待机证据。业务操作和对应出站指令、事件、收据在同一个 SQLite 事务里提交。

## 共享回路与功率承诺

布局可声明若干 `circuits`（`id`、`name`、`capacityW`、可选 `baseLoadW`、`fairnessMs`、`maxJumpCount`），每个舱位以 `circuit` 引用一个回路；`programs` 按节目声明 `startPowerW`、`startupMaxMs`、`runPowerW`，舱位也可提供同名缺省值。开场请求可带 `latestStartAt`（绝对毫秒）或 `maxWaitMs`（相对等待毫秒）表示最迟开场时间。

网关在每次写入和周期调度中维护回路预算：

- 容量约束为 `回路基础负荷 + 各舱起机峰值承诺 + 已稳定舱的持续用电 ≤ capacityW`。
- 开始指令一经创建并可能执行（未终态、未过 `expiresAt`，含 queued/delivered/applied）即按节目 `startPowerW` 计入承诺；控制器已取令但回执或功率报告未返回时同样计入，不依赖实测耗电。
- 舱位确已开场后仍占用起机峰值，直到收到新鲜的 `steady` 功率阶段证据，或到达 `起机起点 + startupMaxMs` 的配置上限；释放只依据功率阶段证据或该起机时段上限，不按节目 `durationMs` 推算。稳定用电优先取新鲜实测 `power.watts`，否则取节目 `runPowerW`。
- 预算不足的开场请求保持场次 `waiting`，不创建指令；调度器按最久等待优先，容量允许时兑现窗口并创建开始指令（场次转 `starting`）。最久组暂不能容纳时，其他就绪且截止时间仍可达的短起机组可按“截止时间、起机功率、到达顺序”插队；最久组插队次数达到 `maxJumpCount` 或等待达到 `fairnessMs` 后，不再放行新插队，优先等待该组的窗口。超过最迟开场时间的等候场次以 `cancelled_before_delivery`（`latest_start_deadline`）结束。
- `GET /v1/circuits` 返回每个回路的容量、`power` 占用分解、`waiting` 队列（含 `waitMs`、`deadlineMs`、`jumpCount`、`protected`、`reasons`）和各舱当前场次；场次视图的 `startup.state` 为 `waiting`、`window`（已有启动窗口）、`running`（确已开场）或 `unknown`（取令后结果未明，典型为重启间隙）。重启后这些状态全部从持久化的场次、指令和设备样本重建。

开始指令通过 poll 下发时，若该节目配置了功率参数，指令体额外携带 `startPowerW`、`startupMaxMs`、`runPowerW`，供虚拟控制器合成功率阶段反馈；真实控制器可忽略这些字段。

## 启动合成设备

`node src/node/main.js --help` 显示参数。节点在不同本地 SQLite 文件中保存绑定及待传数据。主管配对之后用 `bind` 登记代数和启动标识，门磁与人数节点用 `sample` 追加当前观测，`flush` 尝试补传。虚拟控制器用 `control` 执行一轮回执补传、取令、逻辑播放和状态上报。离线时可通过 `watchdog` 推进本地运行时限。不再使用的绑定还剩未传记录时，需要明确确认后才能清退它们。上传及控制命令从环境变量 `EXHIBIT_DEVICE_TOKEN` 读取本站的设备凭据。
