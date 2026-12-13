# PCAgent Phase-2 实现说明（布料 Real2Sim 参数估计与多环境闭环）

PCAgent 是一个面向物理建模、参数辨识与正向仿真的智能体工作空间。系统延续 Phase-1 的 **Pi 智能体底座 — 原生插件（Extension）— 工作台（Web GUI）— 技能（Skill）** 架构，在 Phase-2 完整打通了 **真实观测入库 → 缺失物理量风险门控 → 版本化物理模型 IR → 目标求解器在环（NeDO-Shell）CMA-ES 参数估计 → 未见轨迹正向预测与 3D/MP4 回放** 的全链路闭环。

```mermaid
flowchart LR
  Pi["Pi 智能体底座\n会话编排与交互"] -- "按 Skill 规划并调用" --> Ext["PCAgent 插件\n24 个原生工具"]
  Skills["领域技能层\nnedo · cloth-modeling\nSKILL.md"] -. 指导 .-> Pi
  Ext <--> Core["Core 核心引擎 & 4 分区工作区\nobservations · models · assets · runs"]
  WB["Web 工作台 (5 标签)\n算力 · 参数估计 · 资产 · Runs · 3D/MP4"] <-- "SSE 实时双向联动" --> Core
  WB -- "实测覆盖 / 发给会话" --> Pi
  Core <-- "SSH 直连多环境" --> Inv["RTX 5090: pcagent-inv\nPhysTwin RGB-D 轨迹提取"]
  Core <-- "SSH 直连多环境" --> Nedo["RTX 5090: nedo\n单进程热 CMA-ES 校准 · 推理 · 渲染"]
```

## 1. Pi：智能体底座

系统以开源 `@earendil-works/pi-coding-agent` 作为本地 Windows **Harness**，负责多轮会话、上下文与工具调度、技能加载和本地文件编排。所有重型三维重建、参数校准、物理推理与离屏渲染均通过 SSH 下发到远程 Linux RTX 5090 计算节点，本地保持零 Python 依赖。

## 2. 插件：PCAgent 原生 Extension（24 个工具）

通过 Pi 原生扩展机制（`code/pcagent/extension/index.ts`，不额外引入 MCP），在 Phase-1 的 14 个工具基础上新增 10 个 Phase-2 核心工具，共 **24 个确定性工具**，按能力分为六类：

- **算力与多环境（3 个）**：列出 GPU 目标与多环境配置（`pcagent_list_targets`）、一次扫描全卡显存并按环境键 `nedo` / `pcagent-inv` 做只读预检（`gpu_preflight`）、受安全闸门保护的远程执行（`ssh_exec`，高危命令强制人工审批）。
- **只读观测与缺失项门控（3 个）**：只读归档多模态观测并计算 SHA-256 完整性（`pcagent_ingest_observation`）、列出观测包（`pcagent_list_observations`）、校验几何硬缺口 `hard_gap` 与物理先验缺口 `prior_eligible` 并零 Python 直读 `.npz`/`rest_mesh.json` 数组形状与历史已确认风险（`pcagent_validate_observation`）。
- **不可变物理模型 IR 与编译（5 个）**：创建带 `Provenance` 门控的版本化 `PhysicalModelIR`（`pcagent_create_model`，未获用户显式确认的 `prior` 一律硬拦截）、列出版本谱系（`pcagent_list_models`）、记录先验确认或 `override_measured` 实测覆盖（`pcagent_confirm_prior`）、一键继承校准参数派生安全新轨迹并自动编译（`pcagent_branch_trajectory`，内置 `single_corner_lift` / `double_corner_pull` / `two_edge_lift` / `free_drop` 与 ≤12% 对角拉伸安全限幅）、确定性编译为 NeDO 资产包（`pcagent_compile_model`）。
- **目标求解器在环参数估计（2 个）**：提交单进程热驻留 `NeDO-Shell` 有界 `log10` CMA-ES 校准（`pcagent_submit_calibration`，支持 `full_sequence` / `holdout` / `cross_trajectory`）、并发合并轮询与双门槛验收（`pcagent_calibration_status`，同时满足误差严格下降且 NeDO 数值体检零 `critical` 才幂等晋升 `optimized` 新版本）。
- **正向仿真、训练、资产与体检（10 个）**：零 Python 资产解析 `.npz/.npy/.yaml/.pt`（`nedo_inspect_asset`）、统一资产管理（`pcagent_list_assets`、`pcagent_register_asset`）、提交推理/渲染/训练（`nedo_submit_infer`、`nedo_submit_render`、`nedo_submit_train`）、服务端有界轮询与文件同步（`nedo_job_status`、`nedo_sync_artifact`）、按精确 PID 取消（`nedo_cancel_job`）、数值稳定性体检（`nedo_diagnose`）。
- **工作台实时联动（1 个）**：通过 SSE 指令实时切换右侧工作台视图或打开原文件（`pcagent_workbench_control`，支持 `show_calibration` / `show_viewer` / `show_video` / `show_run` / `show_assets` / `open_file`）。

## 3. 工作台：Web GUI 与一等“参数估计”面板

前端基于 MIT 开源 `pi-web` 改造（`code/pcagent/web/`），左侧保留 Pi 对话与文件拖拽，右侧边栏原生嵌入 **PCAgent 工作台**，扩展为 **5 个同级标签页**：

- **算力 & 仿真**：一键扫描 3 台 RTX 5090 服务器全部 GPU 空闲状态，支持 `nedo` / `pcagent-inv` 分环境预检与零资产/自定义仿真。
- **参数估计（Phase-2 新增一等主面板）**：集中展示只读观测包与缺失项提示、版本化 `PhysicalModelIR` 谱系、CMA-ES 迭代收敛曲线（Chamfer / Tracked RMSE / Objective）、先验 vs 校准参数对比表与双门槛验收状态；每行参数支持行内修改后一键登记为 **实测（`measured`）** 新版本，或点 **发给会话** 让模型按新参数继续校准/预测。
- **资产**：统一拖拽导入、分类浏览、零 Python 预览并在右侧编辑器打开原文件。
- **Runs**：历史运行列表、指标曲线、数值体检卡片与一键导出 ZIP。
- **3D & 视频**：内置 Three.js 交互式 3D 回放与 `rollout.mp4` 播放器。

对话与工作台通过 **SSE 事件总线**实时双向同步：提交/完成校准自动切到 **参数估计** 面板展示收敛曲线与参数变化，正向推理与渲染完成自动切到 **3D & 视频** 回放。

## 4. 技能：领域规范与双 Skill 分层

插件定义“工具能力”，**Skill** 指导模型“按物理建模规范执行”，仓库当前内置两套技能（同步镜像至 `.agents/skills/`）：

- **`nedo` Skill**（`code/pcagent/skills/nedo/SKILL.md`）：覆盖 RTX 5090（`sm_120`）多卡共享安全预检、NeDO 推理/渲染/训练标准流程、物理参数单位边界与数值诊断调参树。
- **`cloth-modeling` Skill**（`code/pcagent/skills/cloth-modeling/SKILL.md`）：覆盖布料 Real2Sim 六阶段全流程——只读观测入库、缺失项与 $k/\rho$ 质量-刚度简并风险披露、先验参考表（仅用户显式确认后记账）、`pcagent-inv` 三维轨迹提取、单进程热驻留 CMA-ES 参数辨识与双门槛验收、以及 `pcagent_branch_trajectory` 未见轨迹正向预测，同时约束本地 Windows 零 Python / 禁全仓 `grep`。

## 5. 整体架构、数据规格与实测验证

所有核心逻辑沉淀在框架无关的 **Core 引擎**（`code/pcagent/core/src/`），由单例 `pcagent-runtime.ts` 同时服务 Pi 插件与 Next.js API：

1. **统一 4 分区工作区（`pcagent_workspace/`）**：
   - `observations/<obs_id>/`（只读原始数据 `raw/` + SHA-256 清单 + 用户确认历史 `observation.json`）。
   - `models/<pm_task_slug_vN>/`（不可变 `PhysicalModelIR` 版本 `model.json` + 确定性编译输出 `compiled/nedo/`）。
   - `assets/{configs,meshes,weights,media,other}/`（去重归档输入资产库）。
   - `runs/<kind>_<case>_<timestamp>_<id>/`（不可覆盖运行记录，含 `calibration.jsonl`、`metrics.jsonl`、`rollout.npz`、`rollout.mp4`）。
2. **双环境隔离与协议边界（ADR-0003 / ADR-0004）**：远程节点隔离 `nedo`（NeDO 求解 + 纯 Python `cma`）与 `pcagent-inv`（MIT `PhysTwin` 观测前端），始终只读调用 `import nedo`，不修改上游求解器源码，不混入 AGPL/NC 依赖。
3. **RTX 5090 实机闭环验证（`media_5090_8#gpu`）**：
   - 观测数据：MIT `PhysTwin` 真实布料样本 `double_lift_cloth_1`（116 帧 @30 fps、441 顶点 / 800 面片、4 抓手轨迹）转换为 `obs_phystwin_double_lift_cloth_1`。
   - 参数校准：单进程热 CMA-ES 12–20 轮评估约 38–86 秒完成，误差严格下降（基线 `11.726 mm` → 校准 `11.683–11.689 mm`），`nedo_diagnose` 全 `OK`（坏边率 `0.00%`，穿透 `0.00 mm`），并发轮询下精确幂等晋升唯一 `optimized` 版本。
   - 未见轨迹预测：通过 `pcagent_branch_trajectory` 一步派生并编译 `double_corner_pull`（自动安全限幅至对角总伸长 ≤12%），1299 步推理 3.04 秒完成（`edge_p99=1.252`，`edge_max=1.566`，坏边率 `0.00%`），6 秒渲染 MP4 并在工作台弹出 3D + 视频回放。
   - 自动化测试：核心与扩展单元测试 **43/43 全部通过**，`next build --webpack` 编译与 TypeScript 检查 0 错误。
