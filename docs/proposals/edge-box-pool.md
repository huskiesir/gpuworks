# 提案：算力盒子双态与统一推理池（Edge Box Pool）

> 状态：提案 / 演示原型已可运行（源码在 `contrib/edge-box-pool-mvp/`）
> 目标读者：GPUWorks 维护者、解决方案/售前团队

## 1. 背景与已确认口径

服务商把 GPU 算力盒子卖给客户（租户），盒子放在客户机房，**归属租户**。盒子平时由租户独占运行本地私有模型；空闲时租户可手动把盒子开放共享，服务商把全部共享中的盒子组成**统一推理池**对外提供推理服务。

已与客户确认的口径（本轮）：

1. **空闲判定靠租户手动点击**，系统不自动把盒子切到共享；
2. **共享时盒子只跑服务商指定的模型**（不接其他租户的请求，不与租户私有模型并行）；
3. 其余暂按提案默认值：整盒切换、共享收益按有效卡时抵扣租户自己的推理消费、召回宽限期可配（默认 5 分钟，演示压缩为 8 秒）。

## 2. 与 GPUWorks 现有能力的映射

GPUWorks 已经具备这条链路里的大部分「执行层」：

| 新需求 | GPUWorks 既有对应 | 差距 |
|---|---|---|
| 盒子 = 客户侧 GPU 主机 | `internal/agent`（探测加速器、拉起 vLLM/SGLang）+ agent 主动外连 WebSocket、节点不开入站端口 | 需要「盒子」实体：归属租户、位置、硬件、模式 |
| 盒子模式的归属与隔离 | `internal/server/accounts`（账号/登录）、`internal/server/tenantscope`（ADR 0099，跨 dgpu/analytics 的租户数据范围）、`auth` / `auditaccess` / `auditlog` | 现有租户范围隔离的是「部署 / API key 的数据」；**没有「设备归谁」的概念**，也没有租户可操作自己设备的入口 |
| 共享承载：一片服务期内把请求路由到盒子 | `serving` 期间 + `internal/server/scheduler` / `placement` / `inferenceapi`（OpenAI 兼容网关） | 需要「共享池容量」这个调度维度：只从共享中且承载指定模型的盒子出容量 |
| 召回：停接新请求、限时排空、切掉未完成请求 | **`internal/server/requestdrain`** —— 正好是「撤回一片服务期时：先停止接纳、已接纳的在有界时间内跑完、剩余切掉并按属主口径回绝」 | 语义高度吻合，可直接作为召回排空的执行原语；需要把「盒子被租户召回」映射为「撤回该盒子上的服务期」，并把未完成请求交给调度器改派 |
| token 计量 | `metering` / `usagereport` / `analytics`，网关按 API 令牌统计 token 用量 | 只有**单向**计量；缺「共享贡献」这一侧，以及「贡献抵扣 ↔ 推理消费」的双向账本与租户侧对账 |
| 界面 | `ui/src/pages`、`ui/src/api`、`ui/src/components` | 缺「我的盒子 / 双态开关 / 共享池 / 账本」页面与状态展示 |

## 3. 新增领域模型（建议）

```
Box        盒子：id、node_id（对应既有节点）、owner_tenant_id、site、accelerator、vram、
           mode ∈ {exclusive, shared_standby, shared_serving, draining}
           private_deployment_id（仅 exclusive）、pool_model（仅共享）、drain_deadline
ModeEvent  模式迁移记录（谁、何时、从什么到什么、原因、结果）
PoolModel  池内可服务模型：key、启动规格（复用既有 catalog）、token 单价
ContributionLedger  共享贡献：box_id、tenant_id、period、有效卡时、折算金额、被召回中断时长的扣减
BillingLedger       推理消费：已有 metering 的调用记录 + 租户归属（用于抵扣）
```

## 4. 状态机（核心）

```
exclusive ──开放共享（租户发起，四步校验）──▶ shared_standby ──调度器分配模型──▶ shared_serving
    ▲                                                          │
    │                                                          │ 召回（租户发起）
    └──────────── 排空完成（任务改派 / 被中断不计费）◀──── draining
```

- **开放共享**：租户动作 → 健康检查、清理本地私有模型（权重与显存）、运行时基线校验 → 进入待命；待命不计费。
- **调度承载**：调度器从待命中按模型容量挑选盒子，创建服务期并开始接流量。
- **召回**：租户动作 → 停止接新请求 → `requestdrain` 限时排空 → 被中断请求交给调度器改派到别的盒子 → 盒子转 `exclusive` 交还租户。
- **权限**：只有 `owner_tenant` 能发起开放/召回/部署；服务商角色只读（调度由系统做），独占态下的私有模型内容与数据面平台不可见。

## 5. 落地切分

| 阶段 | 内容 | 依赖/复用的模块 |
|---|---|---|
| M0（已完成原型） | `contrib/edge-box-pool-mvp/`：双视角演示、真实状态机与落库账本（推理流量为按规则模拟） | 无外部依赖，单独跑 |
| M1 | 服务端新包 `internal/server/boxfleet`：盒子实体 + 归属租户 + 双态状态机 + 租户自助接口；盒子注册复用节点接入流程（agent 上门安装） | `accounts` / `tenantscope` / `auth` / `auditlog` |
| M2 | 共享池调度：`scheduler` 增加「共享容量」来源与按模型过滤；承载/召回接入 `requestdrain`；网关路由按盒子归属标记请求 | `scheduler` / `placement` / `serving` / `requestdrain` / `inferenceapi` |
| M3 | 双向账本与账单：贡献计（有效卡时）与消费计（tokens）落库、抵扣、租户侧对账页 | `metering` / `usagereport` / `analytics` / `ui` |
| M4（可选） | 自动空闲共享策略、卡级切分、跨租户推理市场——**需客户重新确认范围** | — |

## 6. 风险与待确认

1. **合规**：租户盒子承载服务商模型请求的授权边界；服务商远程运维/升级是否需租户逐次授权。金融类客户这一条最可能卡住，建议先做条款模板再谈 M1。
2. **网络前提**：盒子在客户内网只做出站连接（复用现有 agent 外连方式），需要确认是否允许出站；离线时独占模式必须可用。
3. **SLA**：共享池算力是弹性的，只承诺 best-effort + 重调度；同步请求不应路由到可被随时召回的单节点承载上。
4. **私有模型资产**：开放共享会停止并清理盒子上的私有模型，需要约定恢复策略（权重保留在租户模型仓库，共享结束可一键重部署——原型里已做入口）。

## 7. 附：原型怎么跑

```bash
cd contrib/edge-box-pool-mvp
python3 server.py --reset       # 零依赖，监听 127.0.0.1:8777
```
`#provider` 为服务商视角，`#tenant/t_qm` 为租户视角。详细演示脚本见该目录 README。
