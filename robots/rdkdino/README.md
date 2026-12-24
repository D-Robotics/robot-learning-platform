# RDKDino 机型包（第一轮：外观 / 查看级接入）

本目录是 RDKDino 双足恐龙机器人的机型包。当前只完成了**视觉模型转换与机型识别**，
机器人在平台上的状态是**模板级、只读、不可训练、不驱动真机**。

## 已有内容

| 文件 | 说明 |
| --- | --- |
| `pack.json` | 机型包清单：`form=legged`、`viewer=mujoco-mjcf`、`board.runtime=none`、`verification=template` |
| `models/rdkdino/scene.xml` | MuJoCo 入口文件，仅包含视觉网格、地面、灯光与 `overview` 相机 |
| `models/rdkdino/assets/rdkdino_*.obj` | 按材质拆分的 12 个视觉网格，共约 12.3 万三角面（原 FBX 约 613 万三角面，减面而来） |
| `preview.jpg` | 平台自带 `robot-pack-render.py` 渲染的默认姿态静帧 |

`models/rdkdino/` 的来源：厂商提供的 `RDKDino.fbx`（Blender 5.3 导出，二进制 FBX 7400，
766 个 Mesh、12 个材质、1 个 Camera，无骨骼/蒙皮/动画/关节/碰撞/惯量）。转换流程：
解析 FBX 节点与层级变换 → 过滤导出残留的哨兵顶点（`2^65`、`±2.0`）→ 按材质分组合并 →
四边面三角化 → 按材质预算减面并生成平滑法线 → 逐材质导出 OBJ → 生成 MJCF。
材质 `Kd` 部分失真（银色发绿、螺丝发紫），颜色按产品图与材质名手工校正。

## 现在能做什么

- `GET /api/v1/duck/catalog/packs` 的 `robots` 段出现 `rdkdino`（`train=false`、`board=false`、`viewer=true`、`simulationModel=true`）。
- `robot-viewer.html?robot=rdkdino` 渲染模型默认姿态（`nq=7`、`nv=6`、`nu=0`，只有一个自由关节的浮游基座）。

## 还不能做什么 / 待补

1. **训练**：模型没有可驱动的 hinge/slide 关节与执行器（`nu=0`），`generic-mjcf-ppo` 会以退出码 3 拒绝；`tasks/` 与 `engines/` 因此保持为空。
2. **mujoco-web 注册表**：`services/mujoco-web/registry/` 要求 `actuator_names` 非空且数量等于 `nu`，当前模型不满足，未登记。
3. **关节与动力学建模**：需要硬件规格（舵机数量与型号、关节名/轴向/限位、home 位姿、质量、控制频率、板卡型号、ROS 话题或通信协议、传感器）才能把视觉模型升级为可仿真、可驱动的关节模型；不得凭空猜测这些数字。
4. **板端契约与 profile**：板卡与 ROS 话题未确认，暂未创建 `profiles/rdkdino-profile.json`，契约 `adapters/rdkdino.json` 使用 `board.platform=external-gpu` 的占位形态。
5. **授权**：`RDKDino.fbx` 来自厂商提供文件（原始 FBX 的贴图路径含 `E:\YI\Hiwonder\产品文件\V1\`），包内没有 LICENSE/授权文件。已核对：本目录只包含由该 FBX 派生的减面几何（`assets/rdkdino_*.obj`）、纯色材质（`scene.xml`）与自渲染的 `preview.jpg`，**不含** Hiwonder 贴图、产品图或原始 FBX。2026-12-24 决定：按内部评估用途保留，公开再分发（含 `preview.jpg`）前需取得厂商书面授权；如未取得授权，发布物应剔除本目录与 `adapters/rdkdino.json`。
6. **产品图**：原包 12 张 4096×4096 白底图（约 95MB）未入库；如需在目录页展示，先压缩到网页尺寸并确认授权，再决定是否给机型目录增加图片字段。
