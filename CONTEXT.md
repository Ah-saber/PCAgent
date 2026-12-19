# CONTEXT.md — PCAgent Domain Glossary

## Research Purpose

- **研究目的**: 构建面向真实世界物理建模与仿真的技能驱动智能体工作空间（PCAgent）：以真实世界多模态观测和自然语言任务为入口，围绕**观测驱动物理建模（逆问题）**与**模型驱动物理仿真（正问题）**两大计算任务形成闭环协同，交付可计算物理模型、仿真预测结果与验证报告。
- **任务目标参考**: `refs/PCAgent-v4.0-skill-driven-proposal.docx`（*仅作为最终任务目标与预期成果方向参考，不作为完全参考；文档中的具体技术栈、架构实现、基模/求解器选型与工程细节均无需遵循*）。
  - **可遵循的最终目标方向**：
    1. 面向物理计算任务的智能体工作空间与端到端交付形态；
    2. 技能化（Skill-driven）组织物理计算流程，覆盖典型物理任务类型（参考范围：薄壳/布料、弹性体、流体、弹塑性体）；
    3. 支持从多模态观测出发的物理建模（逆问题）与基于物理模型的仿真预测（正问题）；
    4. 通过建模—仿真闭环完成观测一致性检验、模型校准、未见条件预测与验证报告输出。
- **当前阶段**: 总体架构升级与跨领域扩展期（已完成基础仿真、参数校准、离线渲染与三维交互工作台闭环，进入下一阶段规划）
- **本次产物**: 跨领域架构决策与术语对齐（通用力学主引擎、单目视觉到物理建模、医学原生流水线与外部专业软件接入），后续按 PRD 与 issue 流程推进
- **资源约束**: Harness 与 GUI 运行在本地（Windows 优先，不部署在 Linux）；物理数值计算运行在远程 Linux + NVIDIA GPU（CUDA 12）服务器；PCAgent 仓库内源码、UI、适配器与技能脚本严格遵循宽松许可证（MIT / Apache-2.0 / BSD / ISC），外部进程外运行环境与外挂软件（如非商用学术求解器、GPL 工具或商业 CAE）允许在独立隔离环境中按需调用，但须显式标注许可证与用途限制，不得合入仓库源码。

## Core Concepts

### Harness
- **Definition**: 运行在用户本地的智能体编排与交互底座，承载 `Coordinator Agent`、`Modeling Agent` 与 `Simulation Agent` 三个独立领域智能体，负责会话管理、技能调度、结构化 `Agent Action` 派发与产物展示。
- **Boundaries**: 不直接承担重型 GPU 数值计算；确定性读写操作直连核心接口，智能体编排操作通过标准契约向 `Compute Target` 派发任务。
- _Avoid_: 求解器、后端服务

### Coordinator Agent
- **Definition**: 负责全局任务规划、跨模块协同与闭环决策的主控智能体，统筹建模与仿真之间的串联和异常回退。
- **Boundaries**: 仅处理跨阶段编排、全局决策与自由开放式指令，不直接替代领域智能体承担细粒度建模或仿真内部迭代。
- _Avoid_: 聊天机器人、唯一智能体

### Modeling Agent
- **Definition**: 专责观测驱动物理建模（逆问题）的独立常驻领域智能体，覆盖观测核查、缺失项与先验建议、`Physical Model` 构建校验及 `Calibration` 参数反演验收。
- **Boundaries**: 产出并验证不可变的 `Physical Model` 版本，按需在子任务中派生临时 Subagent；不承担前向新工况探索与离线美术渲染。
- _Avoid_: 建模 Subagent、一次性脚本

### Simulation Agent
- **Definition**: 专责模型驱动物理仿真（正问题）与后处理的独立常驻领域智能体，覆盖算力预检选卡、模型编译与兼容性校验、新工况/轨迹仿真、数值体检排障及离线多视角渲染。
- **Boundaries**: 读取已发布的 `Physical Model` 执行仿真与诊断，按需在子任务中派生临时 Subagent；不原地篡改上游物理模型或静默放宽先验门控。
- _Avoid_: 仿真 Subagent、求解器本体

### Agent Action
- **Definition**: 工作台将智能体专业能力显式封装为图形控件（按钮、表单或上下文动作）的声明式操作单元，具备前置条件校验、结构化参数输入、过程步骤流、原位人机审阅门控与界面状态回写。
- **Boundaries**: 仅封装需要推理、工具选择、缺失核查或异常排障的领域动作；纯确定性视图切换与单步读写直接调用核心接口，不经过 `Agent Action`。
- _Avoid_: 快捷提示词、黑盒按钮、聊天指令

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
- **Definition**: 运行在 Compute Target 上执行物理数值计算的独立后端，以通用力学引擎（如 Newton 及 `SolverNeDO`）为主底座，并与独立版 NeDO、专用医学 PDE 等领域求解器并列。
- **Boundaries**: 接收结构化配置与资产并输出数值指标与物理轨迹，不感知上层界面与对话逻辑；不强制将非力学专用求解器塞入单一引擎。
- _Avoid_: Skill、Harness

### Run
- **Definition**: 一次具有唯一标识与独立目录的物理计算执行实例（预检、校准、推理、渲染或训练），沉淀输入快照、运行状态、指标日志与产物清单。
- **Boundaries**: 与对话会话（Session）解耦；不允许静默覆盖已有 Run 目录，确保每次实验可追溯、可复现。
- _Avoid_: 会话、项目

### Observation
- **Definition**: 来自真实世界或临床采集的只读多模态原始数据包（力学类如 RGB/RGB-D 视频、点云、相机标定、操作与力觉轨迹；医学类如 DICOM/NIfTI 影像体数据、内窥镜视频、分割掩码与临床干预记录），作为建模与验证的证据入口。
- **Boundaries**: 仅承载原始观测证据，不包含求解器专用配置或计算网格；禁止原地篡改原始观测。
- _Avoid_: 仿真资产、媒体文件、输入配置

### Physical Model
- **Definition**: 跨领域的轻量不可变物理对象登记抽象，只统一记录身份血缘、原生资产引用、受控参数及其 `Provenance` 来源标记与校验状态，底层几何与领域专有细节留在各自原生格式与领域扩展中。
- **Boundaries**: 仅对建模、校准、多条件对比与可追溯复用生效，纯渲染或一次性直接运行不强制创建；不企图充当统一全领域的大一统数据格式，具体求解器配置由适配器按需生成。
- _Avoid_: 求解器配置、YAML、参数字典、万能数据格式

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
| 主控智能体 | Coordinator Agent | `coordinatorAgent` |
| 物理建模智能体 | Modeling Agent | `modelingAgent` |
| 物理仿真智能体 | Simulation Agent | `simulationAgent` |
| 智能体操作 | Agent Action | `agentAction` |
| 计算目标 | Compute Target | `computeTarget` |
| 技能 | Skill | `skill` |
| 工具 | Tool | `tool` |
| 求解器 | Solver | `solver` |
| 任务运行 | Run | `run` |
| 真实观测 | Observation | `observation` |
| 物理模型 | Physical Model | `physicalModel` |
| 参数溯源 | Provenance | `provenance` |
| 参数校准 | Calibration | `calibration` |
