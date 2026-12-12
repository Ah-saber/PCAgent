# PCAgent 当前实现说明

PCAgent 是一个面向物理建模与仿真的智能体工作空间。当前以 **Pi** 为智能体底座，围绕 **插件（Extension）— 工作台（Web GUI）— 技能（Skill）** 三层扩展，完成从自然语言交互到远程 GPU 物理求解与可视化的闭环（当前接入求解器为 NeDO）。

```mermaid
flowchart LR
  Pi["Pi 智能体底座\n会话与任务编排"] -- "按 Skill 规划并调用" --> Ext["PCAgent 插件\n14 个原生工具"]
  Skill["NeDO 技能\nSKILL.md 领域规范"] -. 指导 .-> Pi
  Ext <--> Core["Core 核心引擎 & 统一工作区\nSSH/SFTP · Run 管理 · pcagent_workspace/"]
  WB["Web 工作台\n左对话 · 右面板 · 3D/MP4"] <-- "SSE 实时控制" --> Core
  WB -- "直接操作 / 交给模型" --> Pi
  Core <-- "SSH 直连" --> GPU["远程 Linux RTX 5090\nNeDO 求解与离屏渲染"]
```

## 1. Pi：智能体底座

系统以开源的 `@earendil-works/pi-coding-agent` 作为本地 **Harness**，负责多轮对话、上下文与会话管理、工具调度和文件读写。它运行在本地 Windows 上，不承担重型物理计算，只负责理解用户意图并编排整个计算流程。

## 2. 插件：PCAgent 原生 Extension

通过 Pi 原生扩展机制（`code/pcagent/extension/index.ts`，不额外引入 MCP），我们把物理计算和远程算力操作封装成 **14 个确定性工具**注册给模型，分四类：

- **算力与执行**：列出 GPU 目标（`pcagent_list_targets`）、只读 GPU 与环境预检（`gpu_preflight`）、受安全闸门保护的远程命令执行（`ssh_exec`，默认 Auto 模式，高危命令强制人工审批）。
- **资产管理**：本地解析 `.npz` / `.yaml` / `.pt`（`nedo_inspect_asset`）、列出与登记统一工作区资产（`pcagent_list_assets`、`pcagent_register_asset`）。
- **任务生命周期**：提交推理/渲染/训练（`nedo_submit_infer`、`nedo_submit_render`、`nedo_submit_train`）、轮询状态并同步文件（`nedo_job_status`、`nedo_sync_artifact`）、按精确 PID 安全取消（`nedo_cancel_job`）、数值稳定性体检（`nedo_diagnose`）。
- **工作台控制**：实时打开或切换右侧工作台视图、播放 3D/MP4 或在编辑器打开原文件（`pcagent_workbench_control`）。

## 3. 工作台：Web GUI 与双向联动

前端基于 MIT 开源的 `pi-web` 改造（`code/pcagent/web/`），左侧保留 Pi 对话与文件拖拽，右侧边栏原生嵌入 **PCAgent 工作台**，分 4 个标签页：

- **算力 & 仿真**：一键扫描 3 台 RTX 5090 空闲卡，支持选零资产样例或自定义 YAML/资产直接发起任务。
- **资产**：统一拖拽导入、分类浏览、预览摘要，并可在右侧编辑器打开原文件。
- **Runs**：查看历史运行、本地/远端文件清单、指标曲线、数值体检卡片与一键导出 ZIP。
- **3D & 视频**：内置 Three.js 交互式 3D 回放（拖拽视角、时间轴、线框）与 `rollout.mp4` 播放器。

工作台与模型通过 **SSE 事件总线**实现双向协同：模型跑完任务会自动拉回结果并展开工作台播放 3D/MP4 或打开配置原文件；人在工作台也可以直接操作，或点击**“交给模型跑 / 让模型分析调参 / 让模型修复”**把上下文发回左侧对话。

## 4. 技能：领域流程与物理规范（Skill）

插件只提供“能做什么”，**Skill**（`code/pcagent/skills/nedo/SKILL.md`）教模型“该怎么做”。它向 Pi 注入四类领域知识：

- **标准流程**：先只读预检选空闲卡，再配环境或提交任务，结束后做数值体检并自动调用工作台展示结果。
- **硬件与环境要求**：RTX 5090（`sm_120`）的 PyTorch/Warp 校验规则、多卡共享安全约束与远端路径约定。
- **物理与参数约束**：布料/四面体资产结构要求、SI 单位合理范围与数值安全阈值。
- **诊断调参树**：针对网格拉伸畸变、穿透深度过大、碰撞缓冲溢出等异常给出明确的调参方向。

## 5. 整体实现与数据流

所有具体能力沉淀在与框架无关的 **Core 引擎**（`code/pcagent/core/src/`），通过单一后端实例（`pcagent-runtime.ts`）同时服务 Pi 插件和 Web API，保证对话与工作台状态完全一致：

1. **本地轻量化解析**：采用纯 TypeScript 实现 `.npz` / `.yaml` / `.pt` 读取与 ZIP 打包，本地无需 Python 即可预览资产和驱动 Three.js 3D 回放。
2. **远端安全直连**：复用本机 `~/.ssh/config` 与 `ssh2` 长连接池直连 Linux RTX 5090，远程任务通过 `tmux` / 子壳 `nohup` 独立后台运行并记录精确 PID，互不干扰。
3. **统一工作区规格**：所有本地文件统一沉淀在 `pcagent_workspace/`：
   - `assets/{configs,meshes,weights,media,other}/` + `assets/manifest.json`（自动去重归档的输入资产库）。
   - `runs/<kind>_<case>_<timestamp>_<id>/` + `runs/index.json`（不可覆盖的单次运行目录，自动同步日志、配置、指标以及 ≤ 150 MB 的 `rollout.npz` / `rollout.mp4`）。
