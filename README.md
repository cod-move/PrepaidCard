# 虚拟卡平台（多渠道）

上游发卡渠道采用适配器模式：业务层只依赖 `CardIssuingProvider` 接口，目前实现了 **Airwallex** 和本地 **Mock** 两个渠道。

技术栈：Node ≥ 22.18（直接运行 `.ts`，不需要构建）、Fastify、Zod、`node:sqlite`。

## 快速开始

```powershell
npm install
copy .env.example .env    # 先改 PLATFORM_API_KEY；默认使用 mock 渠道
npm run dev
npm test
npm run typecheck
```

## 目录结构

```
src/
  domain/            与渠道无关的领域类型、金额工具（全部用最小货币单位的整数）
  providers/
    types.ts         ★ 渠道适配器接口 CardIssuingProvider + 统一的 Webhook 事件
    registry.ts      渠道注册表（按名称取渠道 + 默认渠道）
    airwallex/       client（token 缓存、x-api-version、x-on-behalf-of）、mapper、webhook 验签、
                     remoteAuth（实时授权验签和报文解析）、adapter
    mock/            内存实现，用于本地开发和测试
  services/          用户、钱包账本、持卡人、卡、交易（实时授权 + 交易事件记账）、Webhook 处理
  http/              Fastify 服务与路由：
                       /v1/*                    需要 x-api-key
                       /webhooks/:provider      上游异步通知，由适配器验签
                       /remote-auth/:provider   上游同步调用的实时授权接口，由适配器验签
  db/                SQLite 表结构与迁移
```

## 接入新渠道

1. 新建 `src/providers/<name>/adapter.ts`，实现 `CardIssuingProvider`：
   - 把领域对象和上游请求/响应互相转换，状态统一映射到 `CardStatus` / `CardholderStatus`
   - 金额：平台内部用最小货币单位的整数，在适配器里转换成上游需要的格式
   - 错误统一抛 `ProviderError`，并正确设置 `retryable`：网络错误、429、5xx 为 `true`
   - `parseWebhook`：验签失败抛 `WebhookVerificationError`，成功则返回 `NormalizedEvent`
2. 在 `src/app.ts` 的 `buildProviders` 里注册这个渠道，在 `src/config.ts` 里加上对应的配置项。
3. 在上游后台配置 Webhook 地址：`https://<host>/webhooks/<name>`。

每条持卡人和卡记录都保存了自己所属的 `provider`，新旧渠道可以同时运行。

## 资金模型

上游（Airwallex）只有一个所有用户共用的资金池，平台用 `wallets` 和 `ledger_entries` 为每个用户单独记账。每个用户、每种币种的钱包有三个余额：`available`（可用）、`reserved`（预存卡占用）、`held`（授权冻结中）。开卡时可以选择两种资金模式（`fundingMode`）：

**PREFUNDED（预存额度，默认）**
- 开卡时卡的 `ALL_TIME` 额度等于从钱包冻结的金额（`available` → `reserved`），超额由上游拦截。充值（top-up）会继续冻结金额并提高上游额度。
- 卡进入终态（`CLOSED`、`EXPIRED`、`LOST`、`STOLEN`、`FAILED`）时，从上游读取剩余额度，未用部分退回 `available`，其余记为 `CARD_SPEND`。用 `settled_at` 保证只结算一次。
- 不依赖实时授权，任何渠道都能用。

**WALLET（钱包实时扣款）**
- 开卡时不冻结钱，只给上游设置单笔限额（`perTransactionLimit`，必填）作为兜底，也可以再加一个总额上限（`amount`）。
- 每笔授权由上游同步调用 `/remote-auth/:provider`，平台在**一个同步 SQLite 事务**里完成判断和冻结，不发任何网络请求，远低于 2.5 秒的时限：
  - 检查：卡是否存在、卡是否为 ACTIVE、币种是否匹配、单笔限额、MCC 白名单、商户国家白名单、一次性卡是否已用过、钱包余额是否足够
  - 批准时 `available` → `held`；同一个请求 ID 重复调用时返回同样的结果
  - 平台内部出错时明确返回拒绝（fail-closed），不依赖上游的 default_action
- 只有配置了实时授权的渠道才能开 WALLET 卡（Airwallex 需要配置 `AIRWALLEX_REMOTE_AUTH_SECRET`）。

## 交易事件记账

交易事件来自 Webhook（`issuing.card_transaction_event.*`）或主动拉取（`POST /v1/cards/:id/sync-transactions`，用于补漏）。每个事件按 `(provider, event_id)` **只会被应用一次**。WALLET 卡的记账规则：

| 事件 | 处理 |
|---|---|
| AUTHORIZATION / INCREMENTAL_AUTHORIZATION | 我们已批准过：不动账<br>我们没见过或拒绝过但网络批准了：强制冻结，允许透支，并标记 `needs_review` |
| 任意事件 result=DECLINED | 如果我们之前批准过，释放对应的冻结 |
| REVERSAL / PARTIAL_REVERSAL | 按金额释放冻结 |
| EXPIRED_AUTHORIZATION | 释放剩余的全部冻结 |
| CLEARING / PARTIAL_CLEARING | 先扣冻结的部分，超出的部分（小费、汇率差、离线交易）直接扣可用余额 |
| CLEARING（MERCHANT_CREDIT 等）/ CLEARING_REVERSAL | 退款，加回可用余额 |
| 计费币种与卡币种不同、未知的 subtype | 只记录不动账，标记 `needs_review` |

PREFUNDED 卡的交易事件只做记录，用于展示交易明细，钱在销卡结算时处理。

需要人工处理的交易可以用 `GET /v1/transactions/review` 查看。

## 幂等与可靠性

- 开卡：客户端传入 `idempotencyKey`。如果上游超时，平台返回 503，资金保持冻结；客户端用同一个 key 重试时会继续上一次的开卡流程，不会重复开卡。发给上游的 `request_id` 用的是平台自己的卡 ID，每次重试都相同。
- Webhook：按 `(provider, event_id)` 去重。处理失败时返回 5xx，由上游重新推送。
- 状态一旦进入终态就不会再变，迟到或乱序的事件不会把已注销的卡"复活"。

## 上线前待办 / 需要确认

- [ ] 和 Airwallex 确认业务模式（给员工开卡 vs 面向客户开卡）、`program.purpose`，以及是否要使用 `x-on-behalf-of`
- [ ] 确认 API 版本（`2026-08-21`；Borderless Cards / Expense Management 账户要用 `2024-02-22`）
- [x] Webhook 签名已和文档核对：HMAC-SHA256(secret, x-timestamp + body)，hex 编码，x-timestamp 单位为毫秒
- [ ] 实时授权：在 Airwallex 配置 `remote_auth.url = https://<host>/remote-auth/airwallex`、`version = 2`，以及 **`default_action = DECLINED`**（Airwallex 默认是 AUTHORIZED，即超时或出错时放行）
- [ ] 在沙箱确认这些文档没写清楚的地方：`card_transaction_event` Webhook 的 payload 结构（目前假设是 `data.object` 或 `data`）、金额的正负号约定、退款的事件形态、实时授权请求是否会重试或重复
- [ ] 在沙箱里实测这些文档写得不一致的地方：DELEGATE 类型是否必须传 `individual`、更新持卡人时哪些字段必填
- [ ] 实时授权接口的部署：必须和上游网络延迟低（同区域部署），并监控耗时（日志里有 `ms` 字段）
- [ ] 定时对账任务：定期对活跃卡调用 sync-transactions；对透支用户做催收或冻卡处理
- [ ] PCI：`/v1/cards/:id/sensitive` 返回完整卡号和 CVV，优先改用上游提供的安全展示组件
- [ ] 终端用户鉴权（目前只有一个平台级 API key）、充值入口（目前 `deposits` 接口仅供测试使用）、对账任务（定期拉取上游状态，补上漏掉的 Webhook）
- [ ] 生产环境数据库改用 Postgres（数据库访问都集中在 services 里）
