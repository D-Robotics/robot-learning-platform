# 现场验收证据档案目录（`docs/evidence/`）

本目录只存放**可复核、已脱敏（无私网 IP / 凭据 / 个人路径）**的验收 JSON 档案，由 `npm run verify:field-evidence` 强制校验格式、SHA-256 摘要、非 mock 声明与零泄露规则。

## 当前归档清单

| 文件 | 类别 | `production` / `mock` | 说明 |
| --- | --- | --- | --- |
| `x5-originbot-preflight-2026-09-11.json` | 第一机型（RDK X5 + OriginBot） | `mock: false` | 真实 X5 只读预检证据 |
| `x5-originbot-canary-2026-09-11.json` | 第一机型（RDK X5 + OriginBot） | `mock: false` | 真实 X5 低速 canary、watchdog 与急停归零证据 |
| `originbot-visual-bpu-mvp.json` / `.md` | 第一机型（RDK X5 BPU 视觉） | `mock: false` | X5 BPU 视觉模型加载与前向验证 |
| `artifact-registry-rehearsal-2026-09-11.json` | 制品回滚演练（本地 BPU 字节） | `production: false` | X5 BPU 字节摘要 + HMAC 签名与回滚演练 |
| `postgres-object-rollback-rehearsal-2026-12-03.json` | PostgreSQL 16 + 对象存储回滚演练 | `production: false` | 真实 PostgreSQL 16.14 + 非超级用户 `FORCE RLS` + 双 Express 并发多写者 + 不可变签名对象存储 `v2 → v1` 回滚演练（由 `npm run verify:postgres-drill` 复现） |

## 补齐第二台真机（OriginMan 或 D6A）的一键归档命令

接通现场 RDK X5（OriginMan 或 D6A 机械臂）并跑完板上延迟实测后，运行：

```bash
# 1. 在 X5 板上采集同字节 board-onnx 延迟收据
python3 services/sim2real-web/board-latency-rehearsal.py \
  --model /root/rdk-board-agent/policies/policy.onnx \
  --decision-hz 50 \
  --out /tmp/board-latency-receipt.json

# 2. 一键采集预检/急停/遥测、自动脱敏并校验写入 docs/evidence/
node scripts/archive-field-evidence.mjs \
  --robot originman \
  --agent-url http://<board-host>:19100 \
  --latency-receipt /tmp/board-latency-receipt.json \
  --telemetry /tmp/raw-telemetry.jsonl \
  --watchdog-verified 1

# 3. 跑证据目录门禁
npm run verify:field-evidence
```

> 原则：没有接通真实物理设备前，绝不使用 `mock: true` 或仿真数据伪造第二机型现场证据。
