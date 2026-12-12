# PCAgent × NeDO Local Harness & GUI Demo

本地 Windows 运行的技能驱动物理计算智能体工作空间（基于 `@agegr/pi-web` MIT 与 `@earendil-works/pi-coding-agent`），通过直连 SSH 调度远程 Linux NVIDIA RTX 5090 Compute Target 上的 NeDO Solver。

## 目录结构

- `core/` (`@pcagent/core`)：框架无关核心包
  - `src/config/targets.ts`：三台 RTX 5090 Compute Target 预设与 `~/.ssh/config`（支持 `#` 别名）解析
  - `src/transport/`：`RemoteTransport`（`ssh2` 长连接复用 + OpenSSH 安全 argv 回退 + `FakeTransportAdapter`）
  - `src/approval/gate.ts`：`ssh_exec` 人工审批闸门状态机
  - `src/nedo/preflight.ts`：严格只读的 GPU 显存/进程与三级就绪状态（`ready_infer` / `ready_render` / `ready_train`）探测
  - `src/nedo/run-manager.ts`：不可覆盖 Run 目录、YAML 校验、后台/tmux 保活、精确 PID 安全取消、轻量自动同步与大文件按需缓存
  - `src/nedo/npz-reader.ts`、`asset-inspector.ts`：纯 TypeScript（本地零 Python 依赖）`.npz`/`.yaml`/`.pt` 摘要与 `rollout.npz` 帧流抽帧解码
  - `src/nedo/diagnostics.ts`：基于 `result.json` / `metrics.jsonl` / `train.jsonl` 的红/黄/绿数值体检卡片
- `extension/`：薄 Pi 原生 Extension（注册 10 个结构化工具 + 审批保护的 `ssh_exec`）
- `skills/nedo/SKILL.md`：NeDO 领域流程、RTX 5090 `sm_120` 环境规范、参数范围与异常调参规则
- `web/`：本地 Next.js + React + Three.js Web-first 工作空间（支持 PWA 独立窗口）

## 启动方式（Windows PowerShell）

```powershell
# 1. 启动生产版（首次无构建产物会自动执行 npm run build）
.\code\pcagent\start-pcagent.ps1

# 或开发模式启动
.\code\pcagent\start-pcagent.ps1 -Dev
```

打开浏览器访问 `http://127.0.0.1:30141`（可在 Chrome/Edge 地址栏点击“安装应用”作为独立桌面窗口运行）。点击右下角 **PCAgent · NeDO 工作台** 打开多机预检、Run 监控曲线与 Three.js 3D 回放面板；直接将 `.npz` / `.yaml` / `.pt` 拖入聊天对话框即可自动上传、提取资产摘要并注入对话。

## 运行离线自动化测试

```powershell
node --experimental-strip-types --test `
  code\pcagent\core\test\*.test.mjs `
  code\pcagent\extension\test\*.test.mjs `
  code\pcagent\web\lib\pcagent-chat-drop.test.mjs `
  code\pcagent\web\components\ChatWindow.attach-files.test.mjs
```
