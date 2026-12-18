# 虚拟卡平台（多渠道）

上游发卡渠道采用适配器模式：业务层只依赖 `CardIssuingProvider` 接口，目前实现了 **Airwallex** 和本地 **Mock** 两个渠道。

技术栈：Node ≥ 22.18（直接运行 `.ts`，不需要构建）、Fastify、Zod、PostgreSQL（`pg`；本地开发和测试用内嵌的 PGlite）。

## 快速开始

```powershell
npm install
copy .env.example .env    # 改 PLATFORM_API_KEY、APP_SECRET，给 DEMO_PASSWORD / ADMIN_PASSWORD 设密码；默认使用 mock 渠道
npm run dev               # 用户端 http://localhost:3000 ，管理后台 http://localhost:3000/admin/
npm run admin:create      # 创建（或提升）管理员账户 ADMIN_EMAIL / ADMIN_PASSWORD
npm run seed              # 另开一个终端：示例卡产品与费率 + 演示账户（DEMO_EMAIL / DEMO_PASSWORD）和示例数据
npm test
npm run typecheck
```

## 用户端网页

由同一个服务托管在 `/`。使用原生 ES modules，不需要构建步骤。PC 和移动端用同一套代码：

- **PC（宽度 > 860px）**：左侧边栏导航，卡片详情页左右两栏
- **移动端**：顶部栏加底部 Tab 栏，卡片可横向滑动，弹窗变成底部抽屉，输入框字号 16px（防止 iOS 自动放大），并适配刘海屏安全区
- **页面**：登录/注册/找回密码、总览（余额、卡片、最近交易）、卡片列表、卡片详情（查看卡号 30 秒后自动隐藏、冻结/解冻、充值、注销、交易记录）、全部交易、我的（邮箱验证、安全设置、费率说明、实名认证、钱包）
- **本地邮件**：没有配置 SMTP（后台"系统设置"或 `SMTP_URL`）时邮件不会发出，只记在 `email_outbox` 表里；开发模式下页面上有"查看邮件"按钮，可直接点开验证链接、看验证码
- **本地演示工具**：`DEFAULT_PROVIDER=mock` 时默认开启（也可用 `ENABLE_DEV_TOOLS` 控制），提供"模拟支付"充值通道（未启用 BEpusdt 时，订单页有"模拟到账"按钮）和"模拟一笔消费"，走的是和生产环境相同的入账、授权和记账代码

**用户端 API**（`/app/api/*`）：
- 用户用邮箱加密码登录，密码用 scrypt 哈希存储
- 会话 token 放在 HttpOnly、SameSite=Lax 的 Cookie 里，数据库只保存它的 sha256
- 所有写请求必须是 `application/json`，用于防 CSRF
- 每个接口都校验资源是否属于当前用户
- 页面设置了严格的 CSP（禁止内联脚本和内联样式）

## 账户安全

| 功能 | 说明 |
|---|---|
| 邮箱验证 | 注册后发送验证链接（24 小时有效，一次性）。**未验证邮箱不能实名认证、不能开卡**（`email_not_verified`） |
| 找回密码 | `/auth/forgot` 不论邮箱是否存在都返回同样结果（防止枚举账户）；重置链接 1 小时有效、一次性；重置后**所有设备退出登录**并发通知邮件 |
| 查看卡号前二次验证 | `/cards/:id/sensitive` 要求当前会话在 5 分钟内完成过二次验证，否则返回 403 `step_up_required`，前端自动弹出验证框后重试。验证状态绑定在会话上，其他设备不共享 |
| 二次验证方式 | 默认邮箱验证码（6 位，10 分钟，最多错 5 次）；用户可在"我的 → 安全"绑定身份验证器（TOTP，兼容 Google Authenticator 等，同一动态码不能重复使用），或设置**二次密码**（至少 6 位，不能和登录密码相同、不能是 123456 / 111111 这类简单数字，scrypt 哈希存储；设置、修改、关闭都要先完成一次二次验证）。验证时默认用最方便的一种：身份验证器 → 二次密码 → 邮箱验证码，验证框里可以切换到用户有的其它方式（`POST /step-up/start` 返回 `methods`，可传 `{ method }` 指定）；用邮箱验证码时，如果用户还没有其它方式，验证框会提示去"我的 → 安全"开启身份验证器或设置二次密码。邮件发不出去时（未配置 SMTP，或刚才那封验证码邮件发送失败），没绑定验证器的用户改用**登录密码**验证，否则管理员连保存 SMTP 设置所需的验证码都收不到。开发模式下邮件能在本地查看，仍用验证码。TOTP 密钥用 `APP_SECRET` 派生的 AES-256-GCM 加密存储 |
| 限流 | 登录（同 IP+邮箱 15 分钟 10 次）、注册、找回密码、发送/校验验证码都有限流（429 `rate_limited`）。目前是单进程内存限流，多实例部署要换成 Redis |
| 停用账户 | 管理员停用后，该用户已有会话立即失效，再登录返回 `account_disabled` |

链接和验证码在数据库里只存 sha256。

## 卡产品与费率

- **卡产品（BIN）**：管理员在后台配置名称、**发卡渠道**、BIN（6/8 位）、是否上架。每个产品绑定一个上游渠道，用户开卡时选择产品，平台在该渠道下创建持卡人和卡，并把 BIN 传给上游（Airwallex `program.bin`，需要先在渠道开通该 BIN）。渠道停用后，绑定它的产品对用户自动隐藏。不配置产品时使用默认渠道和渠道默认 BIN。
- **需要实名才能开卡**：产品可勾选"需要实名认证才能开卡"。用户的平台实名审核通过（`APPROVED`）后才能开这个产品的卡，审核中或未通过时开卡返回 403 `kyc_required`，前端弹窗引导去实名；其它产品不受影响。
- **卡类型**：产品可设为"普通卡 + 一次性卡""仅普通卡"或"仅一次性卡"。一次性卡还需要产品所在渠道支持并开启（渠道管理里的"允许开一次性卡"），否则用户在该产品下只能开普通卡。一次性卡不能充值。
- **开卡额度**：普通卡和一次性卡分别有最小 / 最大额度（按卡币种计，最大 0 = 不限）。平台默认在"系统设置 → 开卡数量与额度"，产品可单独设置并优先生效。预存卡校验开卡划入的额度，以及充值后的卡内总额；钱包扣款卡校验累计上限，未设上限时校验单笔限额。
- **产品单独定价**：产品可以单独设置开卡费、一次性卡开卡费和换汇费，留空则沿用全局 / 币种默认值。后台产品列表会显示"默认 x"表示当前生效的回落值。
- **费率规则**（`fee_rules`），按"最具体的规则优先"匹配：用户专属 > 指定卡产品 > 指定币种 > 平台默认；没有规则即免费。

| 类型 | 计算 | 何时收取 |
|---|---|---|
| 开卡费 ISSUE | 固定金额（按卡产品 + 卡币种） | 开卡时从钱包扣除；上游明确拒绝开卡时自动退回（`FEE_REFUND`） |
| 一次性卡开卡费 ISSUE_SINGLE_USE | 同上，只对一次性卡 | 同开卡费。没有匹配的一次性卡规则时，一次性卡按 ISSUE 收取；有任何匹配的（哪怕是平台默认）就用它 |
| 充值手续费 DEPOSIT | 比例 + 固定金额 | 用户输入**到账金额**，系统反算需支付金额（到账 + 手续费），手续费在下单时锁定，之后改费率不影响已下的单 |
| 换汇费 FX | 比例，按商户币种或卡产品设置（可设默认） | 商户币种 ≠ 卡币种时收取。钱包扣款卡在授权时连同手续费一起冻结，入账时扣除；撤销时一并释放；退款不退换汇费。费率在第一次看到这笔交易时锁定 |

所有手续费都记为账本里的 `FEE` 分录（`note` = issue / deposit / fx），后台概览按币种和类型汇总手续费收入。

## 开卡券与推广分佣

- **开卡券**（后台"优惠券"）：推广码形式，一个券码多人用。管理员设置：
  - 优惠方式：免开卡费、抵扣固定金额（需选币种，不够抵的部分照付）、按比例减免开卡费；
  - 适用卡产品、限定币种、开始 / 结束时间、总共可用次数和每人可用次数（0 = 不限）、可停用；
  - 新建、修改需要二次验证，写入审计日志；可查看每张券的使用记录（用户、开卡费、抵扣金额）。
- 用户开卡时在表单里输入券码点"使用"，按当前选择的币种、卡产品、卡类型预览优惠（`GET /app/api/coupons/check`），开卡时带上 `couponCode`。券在开卡事务里核销，次数限制在事务内再查一次；**开卡失败的卡会退回券的使用次数**。卡片记录用了哪张券（`couponId`），扣掉的是优惠后的开卡费。开卡费为 0 时也可以用券（用于绑定上级）。
- **券关联分佣者**：建券时填分佣者邮箱。用户第一次用这张券开卡时自动成为该分佣者的下级（`users.referrer_id`）；**已有上级的不会被别的券换掉**，不能自己推荐自己，也不能互为上下级。管理员可在"用户详情 → 上级"里手动设置或清除上级。
- **分佣（一级）**：管理员在"用户详情 → 分佣比例"给分佣者设比例（留空 = 不是分佣者，有券也只绑定关系不返佣）。下级每付一笔手续费（开卡费、充值手续费、换汇费），在同一个数据库事务里按上级当时的比例（向下取整）记入上级钱包可用余额（流水类型 `COMMISSION`，明细在 `commissions` 表）；开卡失败退回开卡费时，按当时的比例扣回这张卡已发的佣金（可扣成负数，由运营处理）。改上级或改比例只影响之后的手续费。
- 分佣者在用户端"我的 → 我的推广"看到下级人数、累计佣金、自己的推广券（可复制）、下级列表和佣金明细（邮箱打码）。后台概览显示已付分佣合计，用户详情显示上级、下级列表和佣金明细。

## 钱包充值（支付网关）

支付网关和发卡渠道一样做成适配器（`src/payments/types.ts` 的 `PaymentGateway`），目前接入 **BEpusdt**（USDT 等加密货币，`src/payments/bepusdt.ts`）和 **易支付**（支付宝 / 微信等，`src/payments/epay.ts`），在 `app.ts` 的 `gateways` 列表里注册新网关。**可以同时启用多个网关**：充值弹窗列出所有可用的支付方式（BEpusdt 一项，易支付按开放的支付类型各一项，如"支付宝""微信支付"），用户自己选；`GET /app/api/deposits/options` 的 `methods` 是完整列表，下单时 `POST /app/api/deposits` 传 `method`（如 `epay:wxpay`）。

1. 用户在"总览 / 我的 → 充值"选择币种并输入**到账金额**（显示手续费和需支付金额）→ `POST /app/api/deposits`（`amount` = 到账金额；订单的 `amount` 为需支付金额，另有 `fee`、`creditAmount`）。开卡时钱包余额不足会弹窗显示差额，可一键按差额充值
2. 平台在 BEpusdt 下单（`/api/v1/order/create-transaction`，`fiat` = 钱包币种，`amount` = 金额），订单页显示应付 USDT 数量、收款地址二维码、倒计时，以及 BEpusdt 收银台链接
3. 链上到账后 BEpusdt 回调 `POST /payments/bepusdt/notify`：**校验 MD5 签名、订单号、trade_id、金额**都一致才入账（入账下单时的到账金额），同一订单只入账一次（账本 reference = `deposit:<订单号>`），回复 `ok`
4. 超时回调（status 3）或过了有效期标记为"已过期"；过期后若仍收到验签通过的支付成功回调，照样入账（钱已经到了）
5. 链上到账但没回调的，管理员在"充值订单"里**人工确认到账**（需二次验证，记审计日志）

签名算法按 BEpusdt 源码（`utils.EpusdtSign`）实现：去掉 `signature` 和空值（`0` 保留），按键名排序拼 `k=v&...`，末尾直接拼对接令牌，取 MD5 小写。

### 易支付（彩虹易支付兼容，MD5 签名）

- **下单**：两种对接方式可选。
  - 页面跳转（`submit.php`，默认，兼容性最好）：生成带签名的收银台链接，用户下单后直接跳过去付款。
  - API 下单（`mapi.php`）：服务端下单，拿到支付链接或二维码内容（微信扫码时订单页直接显示二维码）；会带上用户 IP（取 `CF-Connecting-IP` / `X-Forwarded-For`）和设备类型。
- **币种与汇率**：易支付只收人民币。后台为每个钱包币种填"1 单位 = 多少人民币"的固定汇率，填了的币种才能用易支付充值（还要在"币种"里开放）。下单时按当时的汇率把需支付金额（到账金额 + 手续费）折成人民币、保留两位小数，固定在订单上（`payAmount`）；之后改汇率不影响已下的单。
- **通知**：易支付请求 `/payments/epay/notify`（GET 带参数，或 POST 表单都支持）。**校验 MD5 签名、商户 ID、订单号、人民币金额**（必须和订单上固定的金额完全一致）都通过，且 `trade_status = TRADE_SUCCESS` 才入账，回复 `success`。同一订单只入账一次，易支付重复通知也只回 `success`。
- **同步跳转兜底**：付款后用户浏览器回到 `/payments/epay/return/<订单号>`，带签名的参数按通知同样校验处理（防止异步通知丢失导致订单一直待支付），然后跳到订单页；签名不对只跳转，不入账。
- 签名：去掉 `sign`、`sign_type` 和空值，按键名 ASCII 排序拼 `k=v&...`（不做 URL 编码），末尾直接拼商户密钥，取 MD5 小写。
- 订单有效期（默认 30 分钟）只用于页面显示"已过期"；过期后才到的成功通知照样入账。
- 配置在后台"系统设置 → 支付网关 · 易支付"：接口地址、对接方式、商户 ID、商户密钥（加密存储）、开放的支付类型、各币种汇率、单笔到账上下限、订单有效期。异步通知地址同样由 `PUBLIC_BASE_URL` 决定，**易支付服务器必须能访问到**；如果站点在 Cloudflare 后面，注意别让防火墙 / 人机验证拦掉 `/payments/` 下的请求。

### BEpusdt 配置

配置在后台"系统设置 → 支付网关 · BEpusdt"：API 地址、对接令牌（加密存储）、收款币种/网络（如 `usdt.trc20`）、单笔到账金额上下限、订单有效期、可选的强制汇率。回调地址由 `PUBLIC_BASE_URL` 决定，**BEpusdt 必须能访问到它**，本地联调需要公网地址或内网穿透。可充值的币种在"系统设置 → 币种"里选，BEpusdt 只能为 USD、EUR、GBP 计价，其它币种不会出现在充值页。

## 不记名卡与实名认证（平台级 KYC）

- 默认开**不记名卡**：用户验证邮箱后直接开卡，第一次开卡时自动在渠道建一个 DELEGATE 持卡人（只传邮箱），不需要提交身份资料。
- **每个渠道可指定持卡人类型**（后台"渠道 → 编辑 → 持卡人类型"；环境变量渠道用 `AIRWALLEX_CARDHOLDER_TYPE`）：
  - `AUTO`（默认）：即本节描述的行为，未实名开 DELEGATE，实名后开 INDIVIDUAL（已有的 DELEGATE 升级）；
  - `DELEGATE`：只开不记名卡，实名用户也一样，平台实名身份**不会**同步到这个渠道；默认渠道是 DELEGATE 时，用户端 `kyc.issuer.status` 为 `NOT_REQUIRED`，不显示发卡机构核验；
  - `INDIVIDUAL`：只开实名卡，用户必须先通过平台实名才能在这个渠道开卡（否则 403 `kyc_required`，`/pricing` 里对应产品和 `defaults` 的 `requireKyc` 为 true，用户端会提示去实名）；之前建的 DELEGATE 持卡人会先升级再开卡。
  - 切换只影响之后新建持卡人和开卡，已有的持卡人和卡不变。
  - **CONSUMER 卡（`program.purpose=CONSUMER`）只能开实名卡**：Airwallex 要求 `is_personalized=true`（否则报 `is_personalized must be true for consumer card`），所以 CONSUMER 渠道一律按 `INDIVIDUAL` 处理，未实名用户需先实名；后台表单选 CONSUMER 时只能选"只开 INDIVIDUAL 实名卡"，接口也拒绝 CONSUMER + DELEGATE。
- **实名认证在平台层完成，不绑定某个渠道**：用户在"我的 → 实名认证"填写英文姓名、生日、国籍、地址、证件信息，并上传证件照片（`POST /app/api/kyc`）：
  - 证件类型：护照（正面 + 手持自拍）、身份证 / 驾照（正面 + 背面 + 手持自拍），地址证明可选；
  - 浏览器先把照片压缩成 JPEG（最长边 1600px），顺带去掉 EXIF 里的 GPS 等信息；服务端按文件头只接受 JPG / PNG / WEBP，每张不超过 5MB；
  - 身份信息和照片都用 AES-256-GCM 加密后存入数据库（`kyc_submissions`、`kyc_documents`），密钥由 `APP_SECRET` 派生。
- 平台工作人员在后台"实名审核"中查看资料和照片，选择**通过**或**驳回**（需填写原因，用户可见，可重新提交）。查看资料、查看每张照片、通过、驳回都写入审计日志。
- **审核通过后同步到所有渠道**：
  - 已有 DELEGATE 持卡人的渠道：调用渠道的更新接口升级为 INDIVIDUAL。Airwallex 在自己审核通过前仍按 DELEGATE 处理，通过后 `type` 变为 INDIVIDUAL（通过 `issuing.cardholder.*` Webhook 或"刷新状态"同步）；
  - 默认渠道还没有持卡人：审核通过时立即用平台已审核的身份创建 INDIVIDUAL 持卡人，让发卡机构马上开始自己的核验，而不是等到首次开卡；
  - 其它还没有持卡人的渠道（包括以后新接入的渠道）：首次开卡时直接用平台已审核的身份创建 INDIVIDUAL 持卡人，用户不用再提交一次；
  - 某个渠道同步失败不影响审核结果，错误记在该持卡人上（后台显示"同步失败"），可在用户详情点"同步实名到渠道"重试。
  - 资料本身有误导致渠道拒绝（如 Airwallex 报邮编格式不对）时，管理员可在实名详情里**撤销实名**（需二次验证，填写原因，用户可见，写入审计日志）。撤销后状态为 `REVOKED`，用户按原因修改后重新提交，再走一次审核；撤销期间用户开的是不记名卡，已开的卡不受影响，渠道上已经升级成功的持卡人也保持原样。
  - **州/省**：Airwallex 校验 `address.state` 必须是标准代码（如美国 `CA`、澳大利亚 `NSW`、加拿大 `ON`）。实名表单对美国、加拿大、澳大利亚按国家给出下拉选择，提交时存为代码（服务端也接受英文 / 中文名称并转成代码）；其它国家（中国香港、新加坡、英国等）不填也不发送州/省。已通过的旧资料如果填的是英文或中文州名，同步时会自动转成代码；转不出来的仍需撤销实名让用户重新提交。
- 实名后**新开的卡一律为实名卡**（INDIVIDUAL 持卡人，`is_personalized=true`），之前开的不记名卡保持不变。开卡时如果该渠道的持卡人还是 DELEGATE：先补做实名同步（之前没同步或同步失败的），再向渠道查询最新状态（不依赖 Webhook）；已升级就开实名卡，渠道还在审核则返回 409 `cardholder_upgrading`（"审核通过后即可开实名卡"），同步失败返回 409 `cardholder_upgrade_failed`，不会再给实名用户开不记名卡。
- **平台通过 ≠ 实名完成**：平台审核通过后，用户端不直接显示"已实名"，而是按默认渠道发卡机构的核验结果显示（`/me`、`GET /kyc` 返回的 `kyc.issuer`）：
  - `REVIEW` 发卡机构核验中；`ACTION_REQUIRED` 发卡机构要求补充（活体检测或资料）；`READY` 核验通过，显示"已实名"；`FAILED` 同步失败；`DISABLED` 持卡人被停用。
  - **活体检测**：Airwallex 需要时会对持卡人发起 RFI（Request for Information），活体链接在 RFI 的 `active_request.questions[].liveness.url` 里，不在创建 / 更新持卡人的返回里，文档也没说会通过 Webhook 推送链接。平台在用户打开页面时调 `GET /api/v1/rfis?types=CARDHOLDER`，按 `questions[].sources[].id` 匹配到该持卡人（同一用户每分钟最多查一次，点"刷新状态"会立即重查）。有活体链接时，用户端显示"请完成活体检测"横幅，可直接打开或复制链接到**带摄像头的手机**上完成；只有活体一项时，完成后 Airwallex 自动处理，无需再提交。
  - RFI 里的其它问题（证件复印件 `ID_COPY`、地址证明 `PROOF_OF_ADDRESS` 等）目前只显示给用户"请联系客服"，由运营在 Airwallex 后台处理。
  - Airwallex 的 RFI 接口需要 API Key 有 `risk.rfi:read` 权限；没有权限时查询失败会被忽略，用户只看到"发卡机构核验中"。
- 实名持卡人升级或创建后，Airwallex 还要做身份筛查，期间状态为 `PENDING`（缺资料时为 `INCOMPLETE`），通过后变为 `READY` 才能开卡。状态变化靠 `issuing.cardholder.*` Webhook 通知；没收到时，用户开卡前会先向渠道查询一次最新状态，管理员也可在用户详情里点持卡人旁的"刷新"手动拉取。
- 同步实名到 Airwallex 时，会先把证件正面、背面照片上传到它的文件服务（`files.airwallex.com` / `files.sandbox.airwallex.com` 的 `/api/v1/files/upload`），再把返回的 `file_id` 填进持卡人的 `identification.document_front_file_id` / `document_back_file_id`。创建持卡人、升级为实名、后台"重新提交到渠道"都会带上。手持证件自拍和地址证明只留在平台（Airwallex 持卡人没有对应字段，需要时它会另外发起活体检测）。上传失败按同步失败记录，可在后台重新提交。API Key 需要有 Files 写权限。

## 查看卡号（安全 iframe）

查看完整卡号、有效期、CVV 前仍需二次验证。之后：

- **Airwallex（默认 `AIRWALLEX_CARD_DETAILS=iframe`）**：服务端调用 `POST /api/v1/issuing/pantokens/create` 拿一个 1 分钟有效的令牌，前端用 iframe 加载 `https://airwallex.com/issuing/pci/v2/{card_id}/details#{token…}`，卡号由 Airwallex 页面直接渲染，**本平台不经手、不保存，不进入 PCI DSS 范围**。前端只接收来自该 iframe 精确来源的 postMessage（`loaded / resize / error`），30 秒后移除 iframe。CSP 的 `frame-src` 按渠道自动放行。需要 Airwallex 客户经理开通 PAN delegation。
- **`AIRWALLEX_CARD_DETAILS=api`**：走 `GET /issuing/cards/{id}/details`，卡号经过本服务器（不落库、不记日志、`no-store`），只有平台自身通过 PCI DSS 才能用。iframe 模式下这个接口在适配器层被禁用。
- **查看卡号失败**：渠道拒绝请求时返回 424 `upstream_error`（不用 502，Cloudflare 等代理会把源站的 502 换成自己的错误页），响应里的 `upstreamStatus` / `upstreamCode` 是 Airwallex 的原始状态码和错误码，message 是原文，服务器日志里有对应的 `upstream error` 记录。Airwallex 返回了请求追踪号时，会放在 `upstreamTraceId` 里，并以 `[trace: …]` 附在 message 末尾（开卡失败、实名同步失败的错误里也有），找 Airwallex 客服时直接提供这个追踪号。`pantokens/create` 返回 403 多半是账户没开通 PAN delegation 或 API Key 没有 Issuing 卡片权限。渠道暂时不可用（429、5xx、网络错误）返回 503。
- **本地模拟渠道**：开启开发工具时，模拟渠道用本站的 `/dev/mock-pci.html` 模仿上述 iframe 流程（令牌一次性、1 分钟有效）；关闭开发工具时 `/dev/*` 一律 404。
- 运营方 API `/v1/cards/:id/sensitive` 返回同样的结构：`{ mode: 'iframe', url, messagePrefix, expiresAt }` 或 `{ mode: 'direct', pan, cvv, … }`。

## 开卡数量限制

每个用户同时持有的卡片数（不含已注销、开卡失败等终态）有上限，普通卡和一次性卡分开计数：平台默认值在"系统设置 → 开卡数量与额度"（各默认 5，0 = 不限），可在用户详情里给单个用户分别单独设置（留空 = 平台默认）。超出时开卡返回 409 `card_limit_reached`；检查和插入在同一个数据库事务里，并发请求也不会超。

## 管理后台

地址 `/admin/`（与用户端共用登录会话，账户 `role = admin` 才能访问，接口在 `/admin/api/*`）。

- **概览**：用户数、卡片状态、待审实名、待核查交易数、用户资金合计（平台负债）、手续费收入
- **用户**：搜索、详情（实名状态、各渠道持卡人、钱包、卡片、资金流水、专属费率）、人工调整余额、导入渠道卡片、停用/启用
- **导入渠道卡片**：在渠道后台（如 Airwallex）手动开的卡，可在用户详情 → 卡片 → "导入渠道卡片"填渠道卡片 ID 放进该用户账号，按预存卡管理。卡在渠道必须设了总额度（ALL_TIME）：总额度记为卡内资金，剩余额度从用户钱包扣除，导入前已用的部分视为平台外已结清；之后的充值、调额度、冻结、注销（剩余退回钱包）、交易同步都和平台开的卡一样。导入前的交易不同步、不收手续费。卡的持卡人须是该用户在这个渠道的持卡人；用户在这个渠道还没有持卡人时，这张卡的持卡人会归到该用户名下。
- **实名审核**：按状态 / 邮箱 / 姓名筛选，查看身份信息和证件照片，通过（自动同步到渠道）或驳回，已通过的可撤销（显示渠道同步失败原因）
- **卡片**：按状态/邮箱/卡号后四位筛选，冻结、解冻、注销；**调整额度**（卡片列表或用户详情里的卡片，需二次验证并填写原因，写入审计日志，记录调整前后的额度）：
  - 预存额度卡：设置新的卡内额度（总额）和可选的单笔限额。调高的差额从用户钱包可用余额划入卡内（余额不足返回 402），调低的差额退回钱包；不能低于已消费 / 冻结的金额（按渠道剩余额度计算）。不受卡产品额度范围限制。
  - 钱包扣款卡：只改上游限额（累计上限可去掉，单笔限额必须保留），不动钱包余额。
  - **删除开卡失败的卡片**（状态"失败"，列表里显示失败原因）：这类卡没有在渠道开出来，开卡费和额度在失败时已退回钱包。删除后用户端和后台都不再显示，也不计入渠道使用量；数据库里保留这条记录（`cards.deleted_at`），对应的资金流水不变。写入审计日志（含失败原因）。接口 `POST /admin/api/cards/:id/delete`，其它状态的卡返回 409 `card_not_failed`。
  - 接口：`GET /admin/api/cards/:id/limits`（渠道剩余额度），`POST /admin/api/cards/:id/limits` `{ amount?, perTransactionLimit?, reason }`，不传的字段不变，传 `null` 表示去掉。
- **交易核查**：透支、强制入账等被标记为"待核查"的交易，填写处理说明后关闭
- **充值订单**：按状态 / 邮箱 / 订单号 / 交易哈希查找，人工确认到账
- **渠道管理**：查看所有上游渠道（能力、Webhook / 远程授权地址、持卡人 / 卡 / 产品数量），新增 Airwallex 渠道（沙箱 / 生产，密钥加密存储，留空表示不修改），开关一次性卡，测试连接，设为默认，停用（需填写原因）、删除（仍有持卡人、卡或产品时不允许）。`.env` 里配置的渠道只读，只能停用、改显示名或开关一次性卡
- **优惠券**：开卡券的新建、编辑、停用和使用记录，可关联分佣者（见"开卡券与推广分佣"）
- **产品与费率**：卡产品（BIN）管理，选择发卡渠道，单独设置开卡费 / 一次性卡开卡费 / 换汇费；全局开卡费 / 一次性卡开卡费 / 充值费 / 换汇费规则
- **系统设置**：站点名称和图标（用在浏览器标签页、页面左上角、邮件标题、身份验证器和支付说明里；名称留空用环境变量 `APP_NAME`，图标支持 PNG / JPG / GIF / WebP / ICO / SVG，不超过 256 KB，按文件内容识别格式，上传的 SVG 以沙箱方式返回、不会执行脚本）、SMTP（含发送测试邮件）、开卡币种和充值币种、普通卡 / 一次性卡的默认开卡数量上限和默认开卡额度、BEpusdt 和易支付支付网关。密码、令牌和商户密钥用 `APP_SECRET` 加密存储，保存后不再显示，也不写入审计日志
- **邮件**：发送记录与状态（**不显示正文和验证码**，防止管理员借此接管用户账户）
- **审计日志**：所有后台写操作（操作人、对象、详情、IP）

调整余额、导入渠道卡片、调整卡片额度、渠道管理、修改卡产品和费率、修改系统设置、人工确认充值都需要管理员先完成二次验证。

## 部署与更新

- **Docker**：仓库自带 `Dockerfile` 和 `docker-compose.yml`（应用 + PostgreSQL 17），步骤见 [docs/docker.md](docs/docker.md)。
- 页面（`/`、`/admin/`）不缓存；页面里的脚本和样式地址带内容哈希（`/v/<哈希>/assets/app.js`），文件一变地址就变，新地址可长期缓存。所以更新后用户刷新页面即可拿到新版本，不受浏览器或反向代理（如宝塔默认给 js/css 加的 `expires 12h`）缓存影响。
- 更新：备份数据库（`pg_dump`）→ `git pull` → `npm ci --omit=dev` → 重启。数据库结构在启动时自动升级（`schema_migrations` 表记录版本），升级不可回退，回滚代码时要连同备份的数据库一起换回。
- **真实 IP**：审计日志、登录记录和支付网关拿到的都是用户的真实 IP。应用只相信本机、内网（Docker、局域网）和 Cloudflare 发来的 `X-Forwarded-For`，从右往左跳过这些代理，第一个不是代理的地址就是用户 IP；直接连到应用的人伪造这个头没有用。反向代理要设置 `proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;`（宝塔的反向代理默认就有）。前面还有别的 CDN 或负载均衡时，把它们的 IP 段写进 `TRUSTED_PROXIES`。
- 宝塔等面板：启动命令用 `npm run start`，运行目录设为仓库根目录（`.env` 从运行目录读取）。

### 数据库（PostgreSQL）

- 生产环境在 `.env` 设置 `DATABASE_URL=postgres://用户:密码@主机:5432/库名`（PostgreSQL 13 及以上；连接池大小 `DATABASE_POOL_SIZE`，默认 10）。库必须是 UTF8 编码（`CREATE DATABASE vcard ENCODING 'UTF8' TEMPLATE template0;`，不是 UTF8 时应用拒绝启动）。应用启动时自动建表 / 升级表结构，数据库账号需要建表权限。宝塔可在"数据库 → PgSQL"里装 PostgreSQL 并建库。
- 不设置 `DATABASE_URL` 时使用内嵌的 PostgreSQL（PGlite，数据在 `DATA_DIR/pg`，默认 `./data/pg`），只适合本地开发：同一时间只能有一个进程打开，启动要几秒到十几秒。
- 写事务之间用一把事务级 advisory lock 串行化：余额检查和扣款在同一事务里，提交前不会被别的写事务插入，和之前 SQLite 的保证相同。读不受影响。
- 测试同样跑在 PGlite 上（每个测试文件一个内嵌库，每个用例前清空所有表），不需要另装数据库。要在真实 PostgreSQL 上跑：`TEST_DATABASE_URL=postgres://… node --test --test-concurrency=1 "test/**/*.test.ts"`（会清空该库，用专门的测试库）。

**从 SQLite 迁移（旧版本升级时做一次）**

1. 停掉应用，备份 `data/app.db`（连同同目录的 `app.db-wal` / `app.db-shm`）。
2. 建好空的 PostgreSQL 库，在 `.env` 设置 `DATABASE_URL`（`DATABASE_PATH` 不再使用，可以删掉）。
3. 更新代码并安装依赖：`git pull` → `npm ci --omit=dev`。
4. 导入：`npm run db:import-sqlite -- ./data/app.db`。脚本先把旧 SQLite 文件升级到最后的表结构，再在一个事务里按原插入顺序复制所有表，最后核对每张表的行数、钱包余额合计和流水合计，不一致就整体回滚。目标库已有数据时拒绝导入。
5. 启动应用，登录后台检查用户、卡片、余额是否正常。旧的 `app.db` 保留作备份；`data/mock-issuer.json`（模拟渠道的卡）不受影响。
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
  security/          TOTP、AES-GCM 加密（SecretBox）、限流
  services/          用户、认证（会话/邮箱验证/找回密码/二次验证）、令牌、邮件、费率、钱包账本、持卡人、卡、
                     交易（实时授权 + 交易事件记账）、Webhook 处理、后台（审计）
  http/              Fastify 服务与路由（appRoutes.ts 是用户端 API，adminRoutes.ts 是管理后台 API）：
                       /v1/*                    需要 x-api-key
                       /webhooks/:provider      上游异步通知，由适配器验签
                       /remote-auth/:provider   上游同步调用的实时授权接口，由适配器验签
  db/                PostgreSQL 连接（pg / PGlite）、事务、表结构与迁移
scripts/             建管理员、演示数据、从 SQLite 导入 PostgreSQL
```

## 接入新渠道

1. 新建 `src/providers/<name>/adapter.ts`，实现 `CardIssuingProvider`：
   - 把领域对象和上游请求/响应互相转换，状态统一映射到 `CardStatus` / `CardholderStatus`
   - 金额：平台内部用最小货币单位的整数，在适配器里转换成上游需要的格式
   - 错误统一抛 `ProviderError`，并正确设置 `retryable`：网络错误、429、5xx 为 `true`
   - `parseWebhook`：验签失败抛 `WebhookVerificationError`，成功则返回 `NormalizedEvent`
2. 在 `src/app.ts` 的 `buildProviders` 里注册这个渠道，在 `src/config.ts` 里加上对应的配置项；如果希望在后台新增，在 `src/services/channels.ts` 里加上该类型的配置 schema 和构造逻辑。
3. 在上游后台配置 Webhook 地址：`https://<host>/webhooks/<name>`。

每条持卡人和卡记录都保存了自己所属的 `provider`，新旧渠道可以同时运行。

渠道有两种来源：`.env` 配置（启动时注册，配置只读）和后台新增（配置用 `APP_SECRET` 加密存入 `channels` 表，重启后自动加载，同名时 `.env` 优先）。停用渠道只影响新开持卡人和新卡，已有卡的 Webhook、远程授权和卡片操作照常处理。

## 资金模型

上游（Airwallex）只有一个所有用户共用的资金池，平台用 `wallets` 和 `ledger_entries` 为每个用户单独记账。每个用户、每种币种的钱包有三个余额：`available`（可用）、`reserved`（预存卡占用）、`held`（授权冻结中）。开卡时可以选择两种资金模式（`fundingMode`）：

**PREFUNDED（预存额度，默认）**
- 开卡时卡的 `ALL_TIME` 额度等于从钱包冻结的金额（`available` → `reserved`），超额由上游拦截。充值（top-up）会继续冻结金额并提高上游额度。
- 卡进入终态（`CLOSED`、`EXPIRED`、`LOST`、`STOLEN`、`FAILED`）时，从上游读取剩余额度，未用部分退回 `available`，其余记为 `CARD_SPEND`。用 `settled_at` 保证只结算一次。
- 不依赖实时授权，任何渠道都能用。

**WALLET（钱包实时扣款）**
- 开卡时不冻结钱，只给上游设置单笔限额（`perTransactionLimit`，必填）作为兜底，也可以再加一个总额上限（`amount`）。
- 每笔授权由上游同步调用 `/remote-auth/:provider`，平台在**一个数据库事务**里完成判断和冻结（写事务串行执行），不发任何网络请求，远低于 2.5 秒的时限：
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

## Airwallex Webhook

在 Airwallex 后台（Developer → Webhooks）添加 `https://<host>/webhooks/airwallex`，把生成的 secret 填到 `AIRWALLEX_WEBHOOK_SECRET`，并放行 Airwallex 的 Webhook IP（生产和沙箱各有一组，见官方文档 webhook-ip-addresses）。验签方式：`hex(HMAC-SHA256(secret, x-timestamp + 原始 body))` 对比 `x-signature`，`x-timestamp` 是毫秒时间戳，超出 5 分钟拒绝。

建议订阅的 Issuing 事件及处理方式：

| 事件 | 处理 |
| --- | --- |
| `issuing.cardholder.incomplete / pending / ready / disabled / deleted` | 更新持卡人状态（实名升级结果也从这里来） |
| `issuing.card.pending / failed / active / inactive / blocked / lost / stolen / closed / expired`、`issuing.card.modified` | 更新卡片状态；注销、过期等终态不会被晚到的事件改回去，进入终态时退回卡内余额 |
| `issuing.reissue.succeeded` | 卡片续期（卡 ID 不变，有效期 / CVV 变化），更新掩码卡号 |
| `issuing.card_transaction_event.success / failed / enriched` | 按交易事件记账（主路径） |
| `issuing.card_transaction.*`、`issuing.card_transaction_lifecycle.*`、`issuing.transaction.succeeded / failed`（旧版） | 视为"这张卡有交易变动"，调 API 拉取最近 30 天的交易事件再记账（幂等，可与上面同时订阅） |
| `issuing.card.low_remaining_transaction_limit`、`issuing.transaction_dispute.*` | 只存档，暂不处理 |
| `rfi.action_required / answered / closed` | 只存档；RFI 和活体链接在用户打开页面时通过 API 查询 |

Airwallex 至少投递一次、不保证顺序、失败会在约 3 天内指数退避重试：本平台按事件 `id` 去重，处理失败返回 5xx 让它重投。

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
- [x] DELEGATE 持卡人只传 `email`、`mobile_number`（已按 Issuing 指南修正）
- [ ] 在沙箱实测：DELEGATE 升级 INDIVIDUAL 时更新接口必填哪些字段、`issuing.cardholder.*` Webhook 是否带 `type`、`type` 字段何时变化
- [ ] Airwallex 回答 RFI 的 `ID_COPY` 问题时转交平台保存的证件照片（创建持卡人时已随身份上传证件正反面）
- [ ] 在沙箱用 Simulation API 触发一次持卡人 RFI，核对活体链接的返回结构，并确认 API Key 有 `risk.rfi:read` 权限
- [ ] 证件照片的保留期限和删除策略（按当地法规），以及审核员的权限划分（目前所有管理员都能审核）
- [ ] 实时授权接口的部署：必须和上游网络延迟低（同区域部署），并监控耗时（日志里有 `ms` 字段）
- [ ] 定时对账任务：定期对活跃卡调用 sync-transactions；对透支用户做催收或冻卡处理
- [x] PCI：查看卡号改为 Airwallex 安全 iframe（默认），平台不经手卡号
- [ ] 找 Airwallex 开通 PAN delegation，并在沙箱实测 iframe：沙箱是否用同一个 iframe 域名、`rules` 样式效果、移动端显示
- [ ] 在 Airwallex 账户开启自动换汇（auto-conversion），否则余额币种不足的外币交易会被直接拒绝
- [x] 用户端：登录限流、邮箱验证、找回密码、查看卡号前二次验证（邮箱验证码 / TOTP）
- [ ] 正式环境：设置 `COOKIE_SECURE=true`、`APP_SECRET`（不要用默认派生值）、`PUBLIC_BASE_URL`、SMTP（后台或 `SMTP_URL`）；限流改用 Redis（多实例）
- [ ] 后台：目前只有一个 admin 角色，正式运营建议拆分权限（客服只读 / 财务调账 / 风控），并要求管理员必须绑定 TOTP
- [ ] 和 Airwallex 确认开卡时指定 BIN 的字段与开通流程（当前按 `program.bin` 传递）
- [x] 充值入口：BEpusdt、易支付（可同时启用，用户选择）
- [ ] 用真实易支付站点联调一次（不同站点的 `mapi.php` 返回字段、通知方式略有差异）；易支付的订单查询接口要把商户密钥放在 URL 里，暂未接入，漏掉的通知靠同步跳转兜底或人工确认
- [ ] 用真实 BEpusdt 实例联调一次（回调字段和签名按其源码实现，文档与源码有出入）；BEpusdt 没有订单查询接口，漏掉的回调目前靠人工确认
- [ ] 对账任务：定期拉取发卡渠道状态，补上漏掉的 Webhook
- [ ] 生产环境数据库改用 Postgres（数据库访问都集中在 services 里）
