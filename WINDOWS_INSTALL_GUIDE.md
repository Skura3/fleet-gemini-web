# Fleet 插件 — Windows 10 / 11 安装与多机同步指南

Fleet 已针对 **Windows 10 / Windows 11** 完成全链路原生适配：
- **多版本 Node 智能寻址**：自动检索 `FLEET_BIN_NODE`、`fnm`、`nvm-windows`、`Volta`、`Scoop`、`Program Files\nodejs` 与全量 `PATH`，即使系统默认 `node` 版本较低也能精准绑定 `Node.js >= 22.13`；
- **零弹窗与 `.cmd` 直连解包**：自动解包 Windows `.cmd` 包装器为 `node.exe` 直连调用（彻底规避 Node 22/24 `spawn EINVAL` 与 `cmd.exe` 多行提示词截断），工作区校验命令自动走无弹窗 PowerShell 并支持 `taskkill /T /F` 进程树清理；
- **Edge 自动挂载网页桥接扩展**：在 Windows 上优先选用系统自带的 Microsoft Edge 启动独立 Profile，自动挂载免构建 Gemini Web MV3 扩展，零手动配对即可复用网页端 Gemini 额度。

---

## 一、前置条件

1. **Node.js `>= 22.13.0`**（推荐 Node 22 LTS 或 Node 24，因依赖内置 `node:sqlite`）：
   - 在 PowerShell 运行 `node -v` 检查；若版本低于 `v22.13.0`，可通过 `fnm install 22`、`nvm install 22` 或前往 [nodejs.org](https://nodejs.org/) 安装。
2. **Git for Windows**（推荐安装，用于并发 Worktree 沙箱隔离与双机记忆巢同步）。
3. **可选模型渠道（任选其一或混搭）**：
   - **Gemini 网页端（零 API 费用）**：Windows 自带 Microsoft Edge 即可直接使用，首次在控制台点击「启动引擎 & 浏览器」手动登录一次 Google 账号；
   - **第三方 API / Ollama**：支持在右侧控制台一键配置 DeepSeek、硅基流动、OpenRouter、OpenAI、Anthropic、Gemini API 或本地 Ollama；
   - **豆包 CLI（可选）**：若本机已安装并登录 `doubao` CLI，安装脚本会自动识别全部 19 个模型。

---

## 二、方式 A：把提示词直接发给 Windows 里的 Antigravity 自动安装

将仓库克隆或下载解压后，打开 **Antigravity**，将下面这段提示词发给它（把第 1 条路径替换为你实际存放的位置）：

```markdown
请帮我安装并验证跨平台多智能体协同插件 `fleet`：

1. 插件源码包/目录位置在：`<你的压缩包或源码目录路径>`。
2. 请将它放置到固定目录：`"$env:USERPROFILE\Agent_collaboration\fleet"`（确保该目录下直接包含 `plugin.json` 和 `install.ps1`，不要多套一层目录）。
3. 检查并确保使用 `>= v22.13.0` 的 Node.js（若本机有 `fnm` / `nvm` 多版本 Node，请切换到 v22.13+ 或 v24），然后在 `"$env:USERPROFILE\Agent_collaboration\fleet"` 目录执行安装脚本：
   `powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1`
4. 安装完成后，运行全套跨平台自动化测试验证所有模块在 Windows 下 100% 通过：
   `node --no-warnings --test "tests/*.test.mjs"`
5. 运行状态自检确认插件与可用渠道已就绪：
   `node --no-warnings .\bin\fleet.mjs status`
6. 全部通过后，向我汇报测试结果、就绪渠道与记忆巢路径，并给出打开右侧控制台的快捷入口 `[Fleet](sidecar://fleet/console/)`。
```

> **提示**：首次安装完成后，如果右侧边栏尚未显示 **Fleet** 图标，重启一次 Antigravity 客户端即可自动挂载。

---

## 三、方式 B：PowerShell 终端手动安装

```powershell
git clone https://github.com/Skura3/fleet-gemini-web.git "$env:USERPROFILE\Agent_collaboration\fleet"
cd "$env:USERPROFILE\Agent_collaboration\fleet"
powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1
node --no-warnings --test "tests/*.test.mjs"
```

---

## 四、（可选）打通 Windows 与 Linux / macOS 双机「L2 共享记忆巢」同步

Fleet 的 L2 记忆巢默认位于 `"$env:USERPROFILE\Agent_collaboration\memory-nest"`。你可以创建一个**私有（Private）** GitHub / GitLab / Gitee 空仓库（**切记设为私有仓库**）：

1. **在第一台电脑推送初始化记忆巢**：
   ```powershell
   cd "$env:USERPROFILE\Agent_collaboration\memory-nest"
   git remote add origin <你的私有仓库地址>
   git push -u origin main
   ```
2. **在另一台电脑（如 Ubuntu / macOS）绑定同一私有仓库**：
   ```bash
   cd "$HOME/Agent_collaboration/memory-nest"
   git remote add origin <你的私有仓库地址>
   git pull --rebase origin main
   git push -u origin main
   ```

配置完成后，有网时多台设备会自动按主机名隔离 `agents/<host>/` 并双向同步 `projects/` 与 `shared/` 记忆；无网时自动退回本地提交与离线镜像缓存。
