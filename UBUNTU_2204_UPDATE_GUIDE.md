# Fleet 插件 — Ubuntu 22.04+ / Linux / macOS 安装与升级指南

Fleet 已针对 **Ubuntu 22.04+ / Debian / Arch / macOS** 完成全链路原生适配与无损热升级：
- **自动绕过系统旧版 Node**：Ubuntu 22.04 `apt` 默认自带的 Node 12/18 不包含 `node:sqlite`，`install.sh` 会自动按 `FLEET_BIN_NODE` -> `fnm` -> `nvm` -> `Volta` -> `mise` -> `asdf` -> 系统路径的优先级定位并锁定 `Node.js >= 22.13`；
- **纯 Unix LF (`\n`) 与 POSIX 执行位自动修复**：杜绝跨平台克隆或解压导致的 `\r\n` Shebang 报错；
- **无损热升级**：重复执行 `bash ./install.sh` 升级新版本时，完整保留 `~/.gemini/antigravity/plugin_data/fleet/` 中的 API Key、角色路由、Gemini Web 登录 Profile 与 `~/Agent_collaboration/memory-nest` 记忆巢，并自动热重启后台桥接守护进程。

---

## 一、前置条件

1. **Node.js `>= 22.13.0`**（推荐通过 `fnm` 或 `nvm` 安装 Node 22 LTS 或 Node 24）：
   ```bash
   # 示例：使用 nvm 安装 Node 22 LTS
   nvm install 22 && nvm alias default 22
   ```
2. **Git**（推荐，用于并发 Worktree 隔离与记忆巢同步）：`sudo apt install -y git`
3. **可选浏览器（用于 `@gweb` Gemini 网页端零 API 费用桥接）**：
   - Linux 下推荐安装 **Chromium** 或 **Microsoft Edge for Linux**（均原生支持 `--load-extension` 自动挂载免构建扩展）；
   - 若使用 Google Chrome 137+ 正式版，因官方禁用了命令行自动加载未打包扩展，首次打开 `chrome://extensions` 开启「开发者模式」并手动「加载已解压的扩展程序」指向 `~/.gemini/antigravity/plugin_data/fleet/gemini-web/extension` 一次即可持久生效。

---

## 二、方式 A：把提示词直接发给 Ubuntu / Linux 里的 Antigravity 自动安装或升级

将仓库克隆或下载压缩包后，把下面整段提示词直接发给 Antigravity（把第 1 条路径替换为你实际存放的位置）：

```markdown
请帮我安装（或平滑升级）跨平台多智能体协同插件 `fleet` 至最新 `v1.2.0` 并完成全量验证：

1. 插件压缩包或源码位置在：`<你的压缩包或源码目录路径>`。
2. 若从压缩包安装/升级，请将其解压覆盖到 `"$HOME/Agent_collaboration/fleet"`（**注意：严禁删除 `"$HOME/Agent_collaboration/memory-nest"` 与 `"$HOME/.gemini/antigravity/plugin_data/fleet"`，以完整保留我的记忆巢、API Key、网页登录 Profile 与历史配置**；确保 `"$HOME/Agent_collaboration/fleet"` 下直接包含 `plugin.json` 和 `install.sh`）。
3. 确认使用 `>= v22.13.0` 的 Node.js（若本机有 `fnm` / `nvm` 多版本 Node，请选用 v22.13+ 或 v24），进入 `"$HOME/Agent_collaboration/fleet"` 执行安装脚本：
   `chmod +x ./install.sh && bash ./install.sh`
4. 安装完成后，使用该 Node (>=22.13) 运行全部 13 套跨平台自动化测试套件，确认 100% 通过：
   `node --no-warnings --test "tests/*.test.mjs"`
5. 运行舰队状态与 Gemini Web 引擎状态自检：
   `node --no-warnings ./bin/fleet.mjs status`
   `node --no-warnings ./bin/fleet.mjs gweb status`
6. 全部通过后，向我汇报当前版本号、测试通过数、可用渠道与记忆巢路径，并给出打开右侧控制台的快捷入口 `[Fleet](sidecar://fleet/console/)`。
```

---

## 三、方式 B：终端一键命令安装

```bash
git clone https://github.com/Skura3/fleet-gemini-web.git "$HOME/Agent_collaboration/fleet"
cd "$HOME/Agent_collaboration/fleet"
chmod +x ./install.sh && bash ./install.sh
node --no-warnings --test "tests/*.test.mjs"
```

> **提示**：首次安装后若右侧边栏未立即出现 **Fleet** 图标，重启一次 Antigravity 即可自动挂载；如果是版本升级，安装脚本会自动热回收控制台 Sidecar，刷新右侧面板即可看到最新界面。
