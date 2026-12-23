# 从这里开始

> 版本：平台 1.1.7 · 文档更新：2026-12-22
> 先回答"我是谁、我要做什么"，再给出唯一入口。每一行都指向一份可执行文档或页面。

## 1. 先选你的角色

| 你是 | 先打开 | 你会得到 |
| --- | --- | --- |
| **学生 / 第一次用** | 工作台总览页的「下一步」卡 → [`hello-world.md`](hello-world.md) | 10 分钟走通：仿真 → 训练 → 评测 → 真机预检，不写代码 |
| **教师 / 带班** | 工作台「更多 → 教师班级视图」→ [`classroom-guide.md`](classroom-guide.md) | 班级进度、每个学生的项目/运行/评测证据与导出 |
| **算法工程师** | [`quick-reference.md`](quick-reference.md) → [`engine-selection-guide.md`](engine-selection-guide.md) | 选引擎、选算力、提交训练、看证据链 |
| **硬件 / 板端** | [`host-station.md`](host-station.md) → [`demo-runbook.md`](demo-runbook.md) | X5 连接、只读预检、受限运动与急停 |
| **演示 / 验收** | [`demo-guide.md`](demo-guide.md) → [`release-checklist.md`](release-checklist.md) | 一屏讲清闭环，按清单核对证据 |

## 2. 目标 → 入口

| 我想…… | 去哪个页面 / 命令 | 文档 |
| --- | --- | --- |
| 不装任何东西先看一遍 | `npm run quickstart` 或浏览器打开 `http://127.0.0.1:18102` | [`first-run.md`](first-run.md) |
| 用内置示例走完整闭环 | 总览 → 「新建项目」→ 选一个示例模板 → 按「下一步」 | [`hello-world.md`](hello-world.md) |
| 看一条训练 Run 的曲线与血缘 | 总览「最近活动」的「曲线 ↗」，或记录页每条记录的「详情 ↗」 | [`lineage.md`](lineage.md) |
| 选一个训练引擎 | 训练页预设条：快速验证 / 标准训练 / 专家自定义 | [`engine-selection-guide.md`](engine-selection-guide.md) |
| 训练/评测结果和外部基线比 | 评测页 → 「外部基线」→ 导入 JSON 或加载示例 | [`quick-reference.md`](quick-reference.md) |
| 给一条轨迹打子任务标签、标记坏 episode | 评测页 → 「数据体检」→ episode 列表 | [`quick-reference.md`](quick-reference.md) |
| 用手机遥控机器人 | 课堂页 → 实时遥操卡 → 虚拟摇杆 | [`host-station.md`](host-station.md) |
| 把模型发给同事 / 从同事那里拿模型 | 制品详情页或记录页 → 「Hub 包导出 / 导入」 | [`quick-reference.md`](quick-reference.md) |
| 生成一份可分享的评测报告 | 评测页 → 「导出报告」 | [`quick-reference.md`](quick-reference.md) |
| 看班级里每个学生做到哪一步 | 工作台「更多 → 教师班级视图」 | [`classroom-guide.md`](classroom-guide.md) |
| 接一块新的 RDK 板子 | `docs/first-run.md` 第 3 节 → 设备控制台 | [`host-station.md`](host-station.md) |
| 排查一个报错 | [`faq.md`](faq.md) 按症状查 | [`faq.md`](faq.md) |

## 3. 三条最短路径

### A. 学生：10 分钟第一次闭环

```bash
npm ci
npm run dev:sim2real     # 打开 http://127.0.0.1:18102
```

1. 总览页 → 「新建项目」→ 选「行走入门」→ 创建。
2. 训练页 → 预设选「快速验证」→ 提交。
3. 评测页 → 看关键指标与回放。
4. 设备与发布 → 只读预检。

### B. 工程师：CPU 上跑一次真训练

```bash
npm run setup -- --install-python
npm run demo:starter
```

约 1–2 分钟得到真实 PPO 的 ONNX 与评测指标（`deployable=false` 会如实标注）。

### C. 教师：开课前 5 分钟检查

1. 启动共享服务：`npm run dev:sim2real`（或按 [`production-operations.md`](production-operations.md) 部署）。
2. 打开「更多 → 教师班级视图」确认学生项目与进度可见。
3. 把 [`hello-world.md`](hello-world.md) 或 `?tour=1` 链接发给学生。

## 4. 遇到问题

- 先查 [`faq.md`](faq.md)（按症状写，不按模块写）。
- 再查 [`quick-reference.md`](quick-reference.md) 的命令与 URL。
- 最后看 [`operations.md`](operations.md) 与 [`production-operations.md`](production-operations.md)。

## 5. 文档地图

- 角色与目标入口：本文件
- 一页速查：[`quick-reference.md`](quick-reference.md)
- 引擎 / 算力选择：[`engine-selection-guide.md`](engine-selection-guide.md)
- 症状型 FAQ：[`faq.md`](faq.md)
- 全量索引：[`README.md`](README.md)
- 给 Agent 读的索引：[`llms.txt`](llms.txt)
