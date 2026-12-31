# tmlctl

**零依赖的 tModLoader 专用服交互式 CLI 与 Node.js ESM 核心库**（由原 `tml-panel` 剥离 Web 面板后重构）。

Zero-dependency interactive CLI & Node.js 20+ ESM library for Linux **tModLoader** dedicated servers: interactive world selector, Steam Workshop mod manager, offline `.tmod` binary parser, and rollback-safe upgrades.

> 📖 **架构重构与设计复盘**：[从 tml-panel 到 tmlctl：为什么我亲手砍掉了自己的开服 Web 面板 · koishivi.xyz](https://koishivi.xyz/blog/02-tml-panel-tmodloader-deploy)

## 核心特性

- **零外部依赖**：纯 Node.js 20+ 内置模块（`node:fs` / `node:zlib` / `node:readline` / `node:child_process`），无前端构建债、无常驻 HTTP 端口。
- **交互式终端体验**：`tmlctl start` 上下键选世界或新建世界、`tmlctl mod toggle` 空格开关模组、`tmlctl mod update` 勾选更新、`tmlctl world restore` 选择备份恢复。
- **Steam 工坊模组管理**：支持直接粘贴工坊链接或数字 ID 安装、基于 `.tmod` 解析**自动递归补齐硬前置**、免 API Key 检查更新、版本归档与 `pin` 锁定、重启健康检查失败自动回滚。
- **离线 `.tmod` 二进制解析**：无需启动游戏，全平台（Linux / macOS / Windows）直接解析 `displayName`、`version`、`author` 与 `modReferences` 依赖列表。
- **本体升级防投毒与回滚**：支持 `--cn` 国内镜像加速；解压前直连 GitHub API 核对官方资产字节数，升级前自动备份引擎与当前世界，端口健康检查不通过自动回滚。
- **脚本与 AI Agent 友好**：核心命令统一支持 `--json` 机器可读输出，同时导出干净的 ESM 客户端 `createTmlClient()`。

## 快速安装

要求：**Node.js >= 20**（开服与 `systemd` 生命周期管理需要 **Linux x86_64 + systemd**；`mod inspect` 支持全平台）。

```bash
git clone https://github.com/KoishiVI2035/tmlctl.git
cd tmlctl
npm link
```

## 常用命令

```bash
# 一键安装 tModLoader + systemd 服务 + steamcmd（国内服务器加 --cn）
sudo tmlctl install --cn

# 启动服务器（交互式选已有世界或新建世界；也可用 --world 直接指定）
sudo tmlctl start
sudo tmlctl start --world CalamityRun

# 状态监控、实时日志与 FIFO 控制台命令
tmlctl status
tmlctl status --json
tmlctl logs -f
sudo tmlctl cmd save

# 模组管理：列表 / 空格开关 / 工坊链接或ID安装 / 检查更新 / 交互更新
tmlctl mod list
tmlctl mod toggle
sudo tmlctl mod add 2824688072
sudo tmlctl mod add "https://steamcommunity.com/sharedfiles/filedetails/?id=2824688072"
tmlctl mod check
sudo tmlctl mod update --restart

# 版本归档锁定与全平台离线解析 .tmod
tmlctl mod versions
sudo tmlctl mod pin CalamityMod
tmlctl mod inspect ./Mods/CalamityMod.tmod --json

# 世界切换与安全备份/恢复
tmlctl world list
tmlctl world select
sudo tmlctl world backup
sudo tmlctl world restore

# 引擎升级与持久化配置
sudo tmlctl upgrade
tmlctl config set region cn
tmlctl config set steamApiKey <32位十六进制Key>
```

## 作为 Node.js ESM 库使用

```js
import { createTmlClient, readTmodMeta } from 'tmlctl';

// 全平台离线解析 .tmod 二进制元数据
const meta = await readTmodMeta('/opt/tmod/Mods/CalamityMod.tmod');
console.log(meta.displayName, meta.version, meta.deps);

// 编程式管理服务器与工坊模组
const tml = createTmlClient({ tmodDir: '/opt/tmod', region: 'cn' });
const mods = await tml.listMods();
const updates = await tml.checkModUpdates();
```

## 环境变量

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `TMOD_DIR` | `/opt/tmod` | 服务端根目录（`Worlds/`、`Mods/`、`server/`、`serverconfig.txt`） |
| `TML_SERVICE` | `tmodloader` | 托管的 `systemd` 服务名（兼容旧版 `PANEL_SERVICE`） |
| `TML_REGION` | `intl` | 设为 `cn` 启用国内 GitHub 镜像与 Steam HTTP API 回退（兼容 `PANEL_REGION`） |
| `TML_GH_PROXY` | *(空)* | 自定义 GitHub 反代前缀，优先于内置镜像 |
| `STEAM_API_KEY` | *(空)* | 可选，32 位十六进制 Steam Web API Key（仅 `mod search` 与递归补前置需要） |
| `STEAMCMD` | `/opt/steamcmd/steamcmd.sh` | `steamcmd.sh` 路径 |
| `WORLD_BACKUP_KEEP` | `5` | 每个世界滚动保留的 `.tar.gz` 备份份数 |

> 注：旧版 Web 面板（React + Express）已归档至 Release [`v0.1.0-panel`](https://github.com/KoishiVI2035/tmlctl/releases/tag/v0.1.0-panel)。

## License

MIT
