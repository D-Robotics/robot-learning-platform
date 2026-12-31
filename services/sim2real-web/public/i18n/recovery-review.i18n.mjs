import { t } from './t.mjs';
const messages = {
    '缺少摩擦变化验收记录，仅供仿真分析。': 'Friction variation evidence missing. Simulation only.',
    '摩擦变化验收通过': 'Friction variation check passed',
    '摩擦变化验收未通过，仅供仿真分析': 'Friction variation check failed. Simulation only',
    '深仰首帧幅度 {gain}%，快速翻身时保留上一动作的 {blend}%。另测 12 个开发姿态，前 500 毫秒预测峰值为 {peak} 倍体重，早停上限为 5.8 倍。': 'Deep supine initial action {gain}%. Retain {blend}% of the previous action on fast turns. Predicted peak over 500 ms on 12 additional poses was {peak}× body weight. Early stopping limit 5.8×.',
    '前 500 毫秒复核 · 峰值 {peak} 倍体重': 'First 500 ms · peak {peak}× body weight',
    '检查点 {i} 后增加浅仰练习，保留 40% 深仰。': 'Added shallow poses after checkpoint {i}, keeping 40% deep resets.',
    '检查点 {source} · 仰卧首帧幅度 {gain}%。12 个开发姿态前 200 毫秒的预测峰值为 {peak} 倍体重，早停上限为 5.5 倍。': 'Checkpoint {source} · Supine initial action {gain}%. Predicted peak over the first 200 ms on 12 development poses was {peak}× body weight. Early stopping limit 5.5×.',
    '前 200 毫秒试算 · 首帧幅度 {gain}% · 峰值 {max} 倍体重': 'First 200 ms forecast · initial action {gain}% · peak {max}× body weight',
    '停训要求连续两次通过开发探测和 36 例完整动作复核。两次复核使用不同扰动。': 'Early stopping requires two consecutive passes of the development probe and 36 full motions with different perturbations.',
    '训练约束生效期间共记录 {n} 个完整回合，{over} 个回合的头部峰值超过 6 倍体重。': 'Of {n} complete episodes under the training constraint, {over} exceeded 6× body weight.',
    '本轮没有完整的受约束回合，无法判断训练中的冲击风险。': 'No complete episodes under the constraint. Training impact risk is unavailable.',
    '检查点 {i} 后扩大探索，保留仰卧训练。': 'Exploration increased after checkpoint {i} while retaining supine resets.',
    '检查点 {i} 后从本轮初始参数重启，已用预算不重置。': 'Restarted from the initial parameters after checkpoint {i}. Spent iterations still count.',
    '复核站稳并起身 {n}/36 · 最大 {max} 倍 · 连续达标 {streak} 次': 'Validation rises and stable finishes {n}/36 · max {max}× · consecutive passes {streak}',
    '超过 6 倍体重 {n} 例。': '{n} cases exceeded 6× body weight.',
    '标准快检全部站稳，无需探索备选动作。请单独查看独立仿真验收结果。': 'All quick cases were stable. No alternative actions needed. Check the independent simulation results separately.',
    '请先复查高冲击和未站稳姿态。若据此调整训练，下一次验收应换用新的独立姿态。': 'Review high-load and unstable poses. If used for tuning, reserve new independent cases for the next acceptance test.',
    '独立验收记录缺失或与策略不符，请核对训练端版本与评测日志。': 'Missing or mismatched acceptance record. Check the trainer version and evaluation logs.',
    '独立仿真验收通过': 'Independent simulation checks passed',
    '独立仿真验收未通过，仅供仿真分析': 'Independent simulation checks failed. Simulation analysis only.',
    '站稳 {stood}/60，确认起身 {rise}/60。头部冲击 P95 为 {p} 倍，最大 {max} 倍，最差 5% 平均 {tail} 倍体重。': 'Stable {stood}/60, confirmed rises {rise}/60. Head loads in body weights · P95 {p}, maximum {max}, worst 5% mean {tail}.',
    '需全部起身并站稳。P95、最大值、最差 5% 平均值上限分别为 5、6、5.7 倍体重。仅用于仿真筛选。': 'All cases must rise and stand. Limits for P95, maximum and worst 5% mean are 5×, 6× and 5.7× body weight. Simulation screening only.',
    '通过复核，提前停止': 'Verification passed, stopped early',
    '训练达到预算': 'Training budget reached',
    '{reason} · 已训练 {actual}/{budget} 轮，停训复核 {tries} 次。': '{reason} · {actual}/{budget} iterations, {tries} stop checks.',
    '困难姿态采样 · 末段仰卧起姿中，深仰 {deep}%、中段 {mid}%、浅仰 {shallow}%，小幅横滚占 {flat}%。': 'Hard pose sampling · final supine mix by pitch was {deep}% deep, {mid}% middle and {shallow}% shallow. Low roll share {flat}%.',
    '训练尾部均值 {tail} 倍体重 · 约束系数 {dual}': 'Training tail mean {tail}× body weight · multiplier {dual}',
    '验收峰值姿态 · 摩擦系数 {mu}，俯仰 {pitch}°，横滚 {roll}°。': 'Peak acceptance case · friction {mu}, pitch {pitch}°, roll {roll}°.',
    '快检超过仿真选模参考值（P95 5 倍或最大 6 倍体重）。请复查峰值姿态，摩擦系数 {mu}、俯仰 {pitch}°、横滚 {roll}°。': 'Quick test exceeds the simulation reference (P95 5× or maximum 6× body weight). Review the peak case at friction {mu}, pitch {pitch}°, roll {roll}°.',
    '峰值保护 · 导出策略在训练探测中站稳 {s}/24，头部 P95 {p} 倍、最大 {max} 倍体重。': 'Peak protection · Exported policy stood in {s}/24 training probes. P95 head load {p}×, maximum {max}× body weight.',
    '先比较站稳数、确认起身数和基础动作，再比较超限程度、载荷、起身时间和倾角。探测阈值仅用于仿真选模。': 'Rank stable poses, confirmed rises and prerequisites first, then exceedance, load, rise time and tilt. Thresholds apply only to simulation selection.',
    '最大 {max} 倍 · 确认起身 {n}/24': 'Max {max}× · {n}/24 confirmed rises',
    '平均起身 {t} 秒': 'Mean rise time {t} s',
    '峰值保护记录缺失，请核对训练端版本。': 'Peak protection log missing. Check the trainer version.',
    '自适应课程 · 探测 {n} 次，回退 {r} 次，导出检查点 {source}': 'Adaptive curriculum · {n} probes, {r} restores, exported checkpoint {source}',
    '检查点从 0 编号。每次探测 {n} 个仰卧姿态，另测坐起与俯卧。以下为回退前的训练探测，未计入正式评测。': 'Zero-based checkpoints. {n} supine poses plus sitting and prone. Training probes precede any restore and are excluded from formal scores.',
    '检查点 {i} · 仰卧 {s}/{n} · 基础 {b}/2 · 头部 P95 {p} 倍体重': 'Checkpoint {i} · supine {s}/{n} · prerequisites {b}/2 · head P95 {p}× body weight',
    '回退至 {i}': 'Restored checkpoint {i}',
    '下一阶段仰卧 {pct}% · 头部奖励权重 {w}': 'Next supine share {pct}% · head reward weight {w}',
    '课程依据训练端探测日志还原，概率不代表实际抽样次数。': 'Schedule from recorded training probes. Probabilities are not sample counts.',
    '未收到完整的自适应记录，请检查训练 Worker 版本。': 'Adaptive log missing or incomplete. Check the training worker version.',
  '全部 {n} 例 · 确认起身 {rise} 例，末段平均倾角 {tilt}°，平均高度 {height} mm。头部峰值 P95 为 {p95} 倍体重，最大 {max} 倍。':
    'All {n} trials · {rise} confirmed rises. Mean final tilt {tilt}°, mean height {height} mm. Peak head load P95 {p95}× body weight, maximum {max}×.',
  '全量姿态统计不可用，不能用失败样例推算整组指标。':
    'Full-grid statistics unavailable. Failure examples do not represent the entire grid.',
  '训练种子 {seed} · 每环境 {iterations} 轮 × {per} 步，共 {steps} 步。':
    'Training seed {seed} · {iterations} iterations × {per} steps = {steps} steps per environment. ',
  '课程未设置仰卧起姿。': 'No supine resets configured.',
  '第 {first} 步引入仰卧，末段配置概率为 {prob}%。':
    'Supine resets scheduled at step {first}. Final configured probability {prob}%.',
  '本轮训练未到仰卧阶段。': 'Training ended before the supine stage. ',
  '仰卧阶段覆盖不足总步数的三分之一。':
    'Supine resets enabled for less than a third of training steps. ',
  '固定种子、预算和奖励，仅提前首次引入仰卧的时间做对照。':
    'Introduce supine resets earlier, keeping seed, budget and rewards fixed.',
  '固定预算和种子，仅调整起姿配比。':
    'Vary only the initial pose mix, keeping budget and seed fixed.',
  '缺少已核对的训练课程配置，无法判断仰卧阶段覆盖。':
    'No verified curriculum configuration. Supine stage coverage is unknown.',
  '课程依据训练端保存的配置推算，概率不代表实际抽样次数。':
    'Curriculum coverage uses the saved training configuration. Probabilities do not measure actual reset counts.',
  '连续动作先按单动作的载荷和倾角变化筛选，再用仿真验证。第二段从 320 毫秒持续至 520 毫秒。':
    'Sequences are shortlisted by load and tilt response to single actions, then tested in simulation. The second pulse lasts from 320 to 520 ms.',
  '其中连续动作实测 {n} 次，站稳 {ok} 次。': 'Includes {n} simulated sequences, {ok} stable.',
  '原策略': 'Original policy',
  '膝关节 +': 'Knees +',
  '膝关节 −': 'Knees −',
  '髋关节 +': 'Hips +',
  '髋关节 −': 'Hips −',
  '站稳': 'Stable',
  '未起身': 'Did not rise',
  '再次倒地': 'Fell again',
  '起身失败诊断': 'Stand-up diagnostics',
  '缺少与本轮策略匹配的逐例复查记录。请核对评测日志和训练端版本，旧记录不会自动重训。':
    'No case-level review matches this policy. Check evaluation logs and worker version. Older runs will not be retrained automatically.',
  '仿真快检 · 原策略站稳 {stood}/30，未起身 {miss} 例，起身后再次倒地 {fall} 例。':
    'Simulation check · Original policy stable in {stood}/30, failed to rise in {miss}, fell again in {fall}.',
  '仿真条件与证据来源': 'Simulation settings and evidence',
  'MuJoCo · 50 Hz 控制 · 20 ms 延迟 · 种子 0。每次仿真 6 秒，按最后 0.5 秒判断站稳。曲线每 0.1 秒采样。':
    'MuJoCo · 50 Hz control · 20 ms delay · seed 0. Each trial lasts 6 seconds. Stability uses the last 0.5 seconds. Traces are sampled every 0.1 seconds.',
  '第 120 至 320 毫秒对双侧关节施加相反方向的 0.18 rad 偏移。正负号表示左侧方向。载荷按体重倍数表示。':
    'From 120 to 320 ms, paired joints receive opposite offsets of 0.18 rad. The sign refers to the left joint. Load is in multiples of body weight.',
  '策略 SHA-256 · {value}': 'Policy SHA-256 · {value}',
  '评测 SHA-256 · {value}': 'Report SHA-256 · {value}',
  '标准姿态全部站稳，未追加仿真。快检不代表发布验收。':
    'Stable in all standard poses. No additional trials. A quick check does not grant release approval.',
  '已实测 {n} 个备选，{ok} 例找到站稳动作。备选不计入原成绩，也不会下发到设备。':
    'Tested {n} alternatives in simulation. Found stable actions for {ok} cases. These do not change the original score or go to a device.',
  '有 {n} 例复现或探索不完整。请检查评测日志，仅展示已验证的轨迹。':
    'Incomplete reproduction or exploration in {n} cases. Review evaluation logs. Only verified traces are shown.',
  '选择失败姿态': 'Select failed starting pose',
  '案例 {n} · {outcome}': 'Case {n} · {outcome}',
  '俯仰 {pitch}° · 横滚 {roll}° · 摩擦系数 {mu}': 'Pitch {pitch}° · Roll {roll}° · Friction {mu}',
  '其中 {n} 例的所有站稳备选都增加了头部峰值载荷，已优先列出。':
    'In {n} cases, all stable alternatives increased peak head load. These appear first.',
  ' · 载荷升高': ' · Higher load',
  '让助手分析本轮并设计对照实验': 'Ask the assistant to review and design a comparison',
  '原策略{outcome}。没有可供对照的备选轨迹，请核对仿真环境和策略摘要。':
    'Original policy result · {outcome}. No alternative traces. Check simulation settings and policy digest.',
  '对比动作': 'Action',
  '结果': 'Outcome',
  '首次起身': 'First rise',
  '头部峰值': 'Peak head load',
  '建议固定初姿和训练预算，只调整站立高度奖励，对照起身率和头部载荷。':
    'Keep initial poses and training budget fixed. Vary only the standing height reward and compare rise rates and head loads.',
  '建议检查起身后的倾角反弹，只调整躯干角速度惩罚，对照二次倒地率和头部载荷。':
    'Inspect tilt after rising. Vary only the angular velocity penalty and compare repeat falls and head loads.',
  '当前动作的头部峰值高于原策略，需人工复核。':
    'Peak head load exceeds the original. Manual review is required.',
  '该备选在此姿态站稳，头部峰值未增加。请用其他姿态复测。':
    'Stable without increasing peak head load in this pose. Test other poses.',
  '当前备选仍未站稳。可切换其他动作，检查倾角变化。':
    'This action did not stabilize the robot. Select another action to compare tilt.',
  '逐帧对照躯干倾角': 'Compare trunk tilt frame by frame',
  '躯干倾角 · 越低越接近直立': 'Trunk tilt · Lower means more upright',
};
if (globalThis.SimI18n) globalThis.SimI18n.register('en', messages);
export { t };
