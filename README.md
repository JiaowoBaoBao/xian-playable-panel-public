# 链上修真录·可玩面板（Public Template）

> OpenClaw + Binance skills 的本地可玩演示模板。
> 目标：让其他用户在自己电脑一键跑起来，同时不泄露作者敏感信息。

## 包含文件

- `链上修真录-可玩面板.html`
- `xian-market-backend.mjs`
- `.env.example`
- `scripts/start-backend.sh`
- `scripts/preflight.sh`
- `scripts/doctor.sh`（隐私+连通性体检）

## 1) 准备条件

- 已安装 OpenClaw 并可访问本地 Gateway
- 已安装 Binance 相关 skills（建议安装完整六源）
- Node.js 18+

### 本产品使用的 6 个 Binance Skills（六源）

1. `crypto-market-rank`（rank）
2. `query-token-info`（token）
3. `query-token-audit`（audit）
4. `trading-signal`（signal）
5. `meme-rush`（meme）
6. `query-address-info`（address）

> 在面板的「校验面板」中可查看：数据健康、币安Skill六源评分、决策冲突解释、稳定性统计。

## 2) 本地配置

```bash
cp .env.example .env
# 编辑 .env，填入你自己的 OPENCLAW_GATEWAY_TOKEN
```

> ⚠️ 不要把 `.env` 提交到 GitHub。

## 3) 启动后端

```bash
chmod +x scripts/*.sh
./scripts/start-backend.sh
```

默认监听：`http://127.0.0.1:8787`

## 4) 打开面板

```bash
python3 -m http.server 8000
# 浏览器打开：
# http://127.0.0.1:8000/链上修真录-可玩面板.html
```

## 5) 启动自检（建议）

```bash
./scripts/preflight.sh
```

检查项：
1. Gateway `POST /v1/chat/completions` 是否可用
2. 后端 `/api/market/health` 是否可用
3. 快照 `/api/market/snapshot?noWarm=1` 是否可用

## 6) 一键体检（隐私优先）

```bash
./scripts/doctor.sh
```

会检查：
- 是否误把后端绑定到公网地址（非 127.0.0.1）
- token 是否缺失
- gateway / backend / snapshot 是否可用
- 并给出修复提示

---

## 常见问题（小白版）

1) **面板能打开，但没行情 / 不更新**
- 先看后端是否启动：`./scripts/start-backend.sh`
- 再跑：`./scripts/preflight.sh`

2) **提示 token 错误 / 401**
- 检查 `.env` 里的 `OPENCLAW_GATEWAY_TOKEN` 是否填了你本机的值

3) **服务Agent偶尔变成 cache / stale-fallback**
- 网络抖动或技能超时时属于正常降级
- 系统会优先保证可玩性，不会直接中断

4) **别人拿到仓库后跑不起来**
- 让对方按 README 重走：`.env` 配置 → 启动后端 → preflight/doctor

---

## 隐私安全发布清单（务必）

- [x] 仅本地监听：`HOST=127.0.0.1`
- [x] 限制 CORS：`ALLOW_ORIGIN=http://127.0.0.1:8000`
- [x] 永不提交：`.env`、token、日志、缓存、会话文件
- [x] 不在截图/录屏中暴露 token、本机路径、终端历史
- [x] 若必须分享日志，先手动打码敏感字段

> `start-backend.sh` 默认会拒绝非本地 HOST（除非你显式设置 `ALLOW_NON_LOCAL_BIND=1`）。

## GitHub 发布流程（推荐）

```bash
git init
git add .
git commit -m "feat: publish public template"
# 然后关联你的 GitHub 仓库并 push
```
