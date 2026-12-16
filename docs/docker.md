# Docker 部署

用 Docker Compose 在一台服务器上跑起应用和 PostgreSQL。仓库里有：

- `Dockerfile`：应用镜像（Node 24，直接运行 TypeScript 源码，没有编译步骤），以非 root 用户运行，自带健康检查（`/health`）。
- `docker-compose.yml`：两个服务。`db` 是 PostgreSQL 17，`app` 是本应用；数据放在两个命名卷里（`pgdata` 数据库，`appdata` 模拟渠道的演示卡）。
- `.dockerignore`：`.env`、`data/`、`node_modules`、测试等不会打进镜像。

应用端口只绑定在本机 `127.0.0.1:3000`，外网通过 Nginx / 宝塔 / Caddy 等反向代理访问并加 HTTPS。

## 1. 准备

- 服务器装好 Docker 和 Compose 插件（`docker compose version` 能输出版本）。
- 拉取代码：

```bash
git clone https://github.com/cod-move/PrepaidCard.git vcard
cd vcard
```

## 2. 配置 `.env`

```bash
cp .env.example .env
```

至少改这些（其它项含义见 `.env.example` 里的注释）：

| 变量 | 说明 |
| --- | --- |
| `POSTGRES_PASSWORD` | 数据库密码。**只用字母和数字**（它会被拼进连接地址，`@ : / #` 等字符会让地址解析出错）。生成：`openssl rand -hex 24` |
| `PLATFORM_API_KEY` | 平台 API 密钥，至少 8 位 |
| `APP_SECRET` | 加密 TOTP 密钥、渠道凭据、KYC 证件等。生成：`openssl rand -hex 32`。**设定后不要再改**，否则已加密的数据解不开 |
| `PUBLIC_BASE_URL` | 对外访问地址，如 `https://cards.example.com`。邮件链接和支付网关回调地址都用它 |
| `COOKIE_SECURE` | 走 HTTPS 时设为 `true` |
| `DEFAULT_PROVIDER` | 生产用 `airwallex`（并填好 `AIRWALLEX_*`）；`mock` 只用于演示，且会打开演示工具 |
| `ENABLE_DEV_TOOLS` | 生产环境设为 `false` |
| `ADMIN_EMAIL` / `ADMIN_PASSWORD` | 第一个管理员账号，第 4 步用 |

不用设置 `DATABASE_URL`、`DATA_DIR`、`PORT`：`docker-compose.yml` 会覆盖它们，应用总是连 compose 里的 `db` 服务。要换宿主机端口，设 `APP_PORT`（默认 3000）。

`.env` 里有密钥，权限收紧：`chmod 600 .env`。

## 3. 启动

```bash
docker compose up -d --build
docker compose ps          # app 和 db 都应是 running (healthy)
docker compose logs -f app # 看启动日志，Ctrl+C 退出
```

第一次启动时应用会自动建表。在服务器上验证：

```bash
curl http://127.0.0.1:3000/health
```

## 4. 创建管理员

用 `.env` 里的 `ADMIN_EMAIL` / `ADMIN_PASSWORD` 创建（已存在则提升为管理员并重设密码）：

```bash
docker compose exec app node scripts/create-admin.ts
```

之后可以把 `.env` 里的 `ADMIN_PASSWORD` 删掉。登录 `https://你的域名/admin/`。

## 5. 反向代理与 HTTPS

把域名反代到 `http://127.0.0.1:3000`。Nginx 示例：

```nginx
server {
    listen 443 ssl http2;
    server_name cards.example.com;
    # ssl_certificate / ssl_certificate_key ...

    client_max_body_size 32m;   # KYC 证件照片上传（应用上限 30 MB）

    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }
}
```

- `X-Forwarded-For` 那一行必须有：应用靠它拿到用户的真实 IP（审计日志、登录记录）。应用只相信本机、Docker 网络和 Cloudflare 发来的这个头；前面还有别的 CDN 或负载均衡时，把它们的 IP 段写进 `.env` 的 `TRUSTED_PROXIES`。
- 宝塔：网站 → 添加站点 → 设置 → 反向代理，目标 URL 填 `http://127.0.0.1:3000`，再在 SSL 里申请证书。
- Cloudflare：SSL/TLS 模式用 "Full (strict)"。支付网关回调（`/payments/` 下）和 Airwallex 回调（`/webhooks/`、`/remote-auth/`）是服务器之间的请求，不要让防火墙规则或人机验证拦掉它们。
- 改完 `.env` 里的 `PUBLIC_BASE_URL` / `COOKIE_SECURE` 后执行 `docker compose up -d` 让应用重新读取。

## 6. 日常运维

```bash
docker compose logs --tail=200 app   # 应用日志
docker compose restart app           # 重启应用
docker compose down                  # 停止（数据卷保留）
```

**不要**执行 `docker compose down -v`：`-v` 会删掉数据卷，也就是整个数据库。

### 更新版本

```bash
# 先备份（见下一节）
git pull
docker compose up -d --build
docker image prune -f   # 清理旧镜像
```

表结构在启动时自动升级，升级不可回退。回滚代码时要连同更新前的备份一起恢复。

### 备份

```bash
mkdir -p backups
docker compose exec -T db pg_dump -U vcard -d vcard -Fc > backups/vcard-$(date +%F-%H%M).dump
```

建议用 cron 每天执行一次，并把备份文件复制到另一台机器或对象存储。`.env`（尤其是 `APP_SECRET`）也要另外保存一份：没有它，备份里加密的数据无法使用。

### 恢复

恢复会覆盖当前数据库。先停应用，恢复后再启动：

```bash
docker compose stop app
docker compose exec -T db pg_restore -U vcard -d vcard --clean --if-exists --no-owner < backups/vcard-2026-12-16-0300.dump
docker compose start app
```

## 从现有部署迁移

先停掉旧的应用，确认新服务器的 `.env` 里 `APP_SECRET`、`PLATFORM_API_KEY` 和旧部署**完全一致**（加密数据依赖它们）。然后只启动数据库：

```bash
docker compose up -d db
```

**旧部署已经在用 PostgreSQL**（例如宝塔里的 PgSQL）：在旧服务器导出，再导入新库：

```bash
# 旧服务器
pg_dump -U 旧用户 -d 旧库名 -Fc > vcard.dump
# 新服务器（vcard.dump 复制过来后）
docker compose exec -T db pg_restore -U vcard -d vcard --no-owner < vcard.dump
```

**旧部署还是 SQLite**（`data/app.db`）：把 `app.db`（连同同目录的 `app.db-wal`、`app.db-shm`，如果有）复制到新服务器的 `./legacy/` 目录，然后：

```bash
docker compose run --rm --no-deps -v "$PWD/legacy:/legacy" app node scripts/migrate-sqlite-to-pg.ts /legacy/app.db
```

导入脚本先把 SQLite 文件升级到最后的表结构，再在一个事务里复制全部数据，最后核对行数和余额；看到 `Done: row counts, wallet balances and ledger totals match.` 才算成功，出错时整体回滚、什么都不写入。目标库已有数据时脚本拒绝导入。容器以 `node` 用户（uid 1000）运行，如果报无权写入，先执行 `chmod -R a+rw legacy`。

导入完成后启动全部服务：`docker compose up -d`，登录后台核对用户、卡片和余额。

## 使用已有的 PostgreSQL（不用 compose 里的 db）

如果数据库已经在宿主机或别的服务器上，可以只运行应用容器：

```bash
docker build -t vcard .
docker run -d --name vcard --restart unless-stopped --init \
  --env-file .env \
  -e DATABASE_URL='postgres://用户:密码@主机:5432/库名' \
  -e DATA_DIR=/app/data -v vcard-data:/app/data \
  -p 127.0.0.1:3000:3000 \
  --add-host=host.docker.internal:host-gateway \
  vcard
```

- 数据库在宿主机上时，主机名写 `host.docker.internal`。PostgreSQL 要监听 Docker 网桥地址（`postgresql.conf` 的 `listen_addresses`），并在 `pg_hba.conf` 放行 Docker 网段（通常是 `172.16.0.0/12`）。
- 库必须是 UTF8 编码：`CREATE DATABASE vcard ENCODING 'UTF8' TEMPLATE template0;`。不是 UTF8 时应用拒绝启动。
- 管理员脚本：`docker exec vcard node scripts/create-admin.ts`。

## 常见问题

- **app 一直在重启**：`docker compose logs app` 看第一条错误。常见原因：
  - `.env` 缺少必填项，例如 `PLATFORM_API_KEY` 少于 8 位。
  - `POSTGRES_PASSWORD` 里有特殊字符。
  - 数据卷是在设置密码之前就初始化的：PostgreSQL 只在第一次创建数据卷时读取密码，之后改 `.env` 不会改库里的密码。
- **改了 `POSTGRES_PASSWORD` 后连不上库**：进库改密码，再重启应用：

  ```bash
  docker compose exec db psql -U vcard -d vcard -c "ALTER USER vcard PASSWORD '新密码';"
  docker compose up -d app
  ```

- **邮件里的链接是 localhost**：`PUBLIC_BASE_URL` 没设对，改后执行 `docker compose up -d`。
- **登录后立刻掉线**：用 HTTP 访问却设了 `COOKIE_SECURE=true`；或者用 HTTPS 访问但反代没有把请求转给应用。
- **镜像构建时 `npm ci` 很慢或失败**：服务器访问 npm 官方源慢时，在 `Dockerfile` 的 `RUN npm ci` 前加一行 `RUN npm config set registry https://registry.npmmirror.com`。
