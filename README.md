# 链上修真录·可玩面板（Public Template）

> OpenClaw + Binance skills 的本地可玩演示模板。
> 目标：让其他用户在自己电脑一键跑起来，同时不泄露作者敏感信息。

## 包含文件

- `链上修真录-可玩面板.html`
- `xian-market-backend.mjs`
- `.env.example`
- `scripts/start-backend.sh`
- `scripts/preflight.sh`

## 1) 准备条件

- 已安装 OpenClaw 并可访问本地 Gateway
- 已安装 Binance 相关 skills（至少 `crypto-market-rank`）
- Node.js 18+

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

## 安全发布建议

- 仅本地监听：`HOST=127.0.0.1`
- 限制 CORS：`ALLOW_ORIGIN=http://127.0.0.1:8000`
- 永不提交：token、日志、缓存、会话文件
- 演示视频中避免出现本机路径和敏感配置

## GitHub 发布流程（推荐）

```bash
git init
git add .
git commit -m "feat: publish public template"
# 然后关联你的 GitHub 仓库并 push
```

