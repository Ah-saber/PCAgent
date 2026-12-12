# CONTEXT.md — PCAgent Domain Glossary

## Research Purpose

- **研究目的**: 构建面向真实世界物理建模与仿真的技能驱动智能体工作空间（PCAgent）：以真实世界多模态观测和自然语言任务为入口，围绕**观测驱动物理建模（逆问题）**与**模型驱动物理仿真（正问题）**两大计算任务形成闭环协同，交付可计算物理模型、仿真预测结果与验证报告。
- **任务目标参考**: `refs/PCAgent-v4.0-skill-driven-proposal.docx`（*仅作为最终任务目标与预期成果方向参考，不作为完全参考；文档中的具体技术栈、架构实现、基模/求解器选型与工程细节均无需遵循*）。
  - **可遵循的最终目标方向**：
    1. 面向物理计算任务的智能体工作空间与端到端交付形态；
    2. 技能化（Skill-driven）组织物理计算流程，覆盖典型物理任务类型（参考范围：薄壳/布料、弹性体、流体、弹塑性体）；
    3. 支持从多模态观测出发的物理建模（逆问题）与基于物理模型的仿真预测（正问题）；
    4. 通过建模—仿真闭环完成观测一致性检验、模型校准、未见条件预测与验证报告输出。
- **当前阶段**: 原型设计与 Demo 实现（阶段一：基于 Pi 的本地 Harness + GUI + NeDO 完整流程）
- **本次产物**: PCAgent × NeDO 目标 Demo（本地 Web GUI 工作台 + 远程 GPU 接入 + NeDO 技能与工具链 + 预检/推理/渲染/训练完整流程与 3D 交互回放）
- **资源约束**: Harness 与 GUI 运行在本地（Windows 优先，不部署在 Linux）；物理数值计算运行在远程 Linux + NVIDIA GPU（CUDA 12）服务器；引入的外部开源代码须具备宽松许可证（MIT / Apache-2.0 等），不直接复用无 LICENSE 仓库代码。

## Core Concepts

### Harness
- **Definition**: 运行在用户本地的智能体编排与交互底座，负责任务理解、技能调度、会话管理与产物展示。
- **Boundaries**: 不直接承担重型 GPU 数值计算；通过标准契约向 Compute Target 派发任务。
- _Avoid_: 求解器、后端服务

### Compute Target
- **Definition**: 承担物理计算任务的单一物理 GPU 主机（如一台远程 RTX 5090 服务器），内部可承载多个按 Skill/Solver 隔离的运行环境，负责环境校验、任务运行与产物产出。
- **Boundaries**: 一台物理主机对应唯一 Compute Target；与本地 Harness 解耦，不包含交互界面与智能体编排逻辑。
- _Avoid_: 服务器端 Harness、本地主机、单个 Conda 环境

### Skill
- **Definition**: 面向特定物理计算任务的领域流程与验收契约，指导 Harness 规划步骤、组织物理参数并判读数值结果。
- **Boundaries**: 仅表达领域知识、参数约束与诊断规则，不包含底层传输或数值求解实现。
- _Avoid_: 插件、工具、求解器

### Tool
- **Definition**: 向 Harness 暴露的确定性可执行操作，负责参数校验、任务派发、状态查询与产物同步。
- **Boundaries**: 隔离底层通信与安全护栏，不承担物理数值计算或高层流程决策。
- _Avoid_: Skill、求解器

### Solver
- **Definition**: 运行在 Compute Target 上执行物理数值计算的独立后端（如 NeDO）。
- **Boundaries**: 接收结构化配置与资产并输出数值指标与物理轨迹，不感知上层界面与对话逻辑。
- _Avoid_: Skill、Harness

### Run
- **Definition**: 一次具有唯一标识与独立目录的物理计算执行实例（预检、校准、推理、渲染或训练），沉淀输入快照、运行状态、指标日志与产物清单。
- **Boundaries**: 与对话会话（Session）解耦；不允许静默覆盖已有 Run 目录，确保每次实验可追溯、可复现。
- _Avoid_: 会话、项目

### Observation
- **Definition**: 来自真实世界的只读多模态原始数据包（RGB/RGB-D 视频、点云、相机标定、操作与力觉轨迹），作为物理建模与验证的证据入口。
- **Boundaries**: 仅承载原始观测证据，不包含求解器专用配置或离散网格；禁止原地篡改原始观测。
- _Avoid_: 仿真资产、媒体文件、输入配置

### Physical Model
- **Definition**: 与具体求解器解耦的统一可计算物理表示（Physical Model IR），完整描述几何拓扑、本构类型、带单位与范围的显式物理参数、初边值条件与离散表示。
- **Boundaries**: 作为建模（逆问题）与仿真（正问题）之间的唯一契约；具体求解器配置由适配器编译生成，不直接反向污染物理模型。
- _Avoid_: 求解器配置、YAML、参数字典

### Provenance
- **Definition**: 绑定在每个物理参数上的强制来源标识，严格区分为 `measured`（实测）、`prior`（经用户确认后由大模型/知识表补齐的先验）、`predicted`（前馈模型预测）与 `optimized`（仿真在环校准）。
- **Boundaries**: 仅表达参数可信来源；缺失关键观测或物性时必须先向用户提示风险与缺失项，经用户明确确认后方可由模型补齐并记为 `prior`，不得静默补齐或伪装为 `measured` 真值。
- _Avoid_: 置信度分数、备注

### Calibration
- **Definition**: 冻结求解器权重、以观测一致性为目标执行有界低维显式物理参数反演的逆问题 Run，产出校准后的 Physical Model 与观测误差报告。
- **Boundaries**: 仅优化物理模型中的低维显式参数，与训练神经求解器网络权重的 `train` 严格分离。
- _Avoid_: 训练、微调、手工调参

## Term Mapping

| Domain Term | English | Code Naming |
|-------------|---------|-------------|
| 智能体底座 | Harness | `harness` |
| 计算目标 | Compute Target | `computeTarget` |
| 技能 | Skill | `skill` |
| 工具 | Tool | `tool` |
| 求解器 | Solver | `solver` |
| 任务运行 | Run | `run` |
| 真实观测 | Observation | `observation` |
| 物理模型 | Physical Model | `physicalModel` |
| 参数溯源 | Provenance | `provenance` |
| 参数校准 | Calibration | `calibration` |
