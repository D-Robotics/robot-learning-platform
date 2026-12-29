import { t } from './i18n/recovery-review.i18n.mjs';

const actions = {
  original: t('原策略'),
  'knee+': t('膝关节 +'),
  'knee-': t('膝关节 −'),
  'hip+': t('髋关节 +'),
  'hip-': t('髋关节 −'),
};

const actionLabel = (action) =>
  action
    .split('>')
    .map((pulse) => actions[pulse])
    .join(' → ');

const verdict = (trial) =>
  trial.stood ? t('站稳') : trial.riseSec == null ? t('未起身') : t('再次倒地');
const hash = /^[a-f0-9]{64}$/;

export function renderRecoveryReview(document, run) {
  const panel = document.getElementById('recovery-review');
  if (!panel) return;
  panel.hidden = true;
  panel.replaceChildren();
  if (
    run?.taskId !== 'rdkdino-standup-supine' ||
    run.status !== 'completed' ||
    run.mock !== false ||
    (run.productId && run.productId !== 'rdkdino') ||
    run.metrics?.syntheticData ||
    run.evaluation?.replay?.source === 'demo-fixture'
  )
    return;
  const report = run.taskEvaluation;
  const review = report?.recoveryReview;
  const advice = run.recoveryAdvice;
  const make = (tag, text, cls) => {
    const node = document.createElement(tag);
    if (text != null) node.textContent = text;
    if (cls) node.className = cls;
    return node;
  };
  const note = (text) => make('p', text, 'recovery-note');
  // Keep the fixed language switch off the comparison and its controls.
  const language = document.querySelector('body > [data-i18n-switch]');
  if (language) document.querySelector('.experiment-header')?.append(language);
  panel.hidden = false;
  panel.append(make('h3', t('起身失败诊断')));
  if (run.training?.riskRecovery && !advice?.course?.risk)
    panel.append(make('p', t('独立验收记录缺失或与策略不符，请核对训练端版本与评测日志。'), 'recovery-warning'));
  else if (run.training?.adaptiveRecovery && !advice?.course?.adaptive)
    panel.append(make('p', t('未收到完整的自适应记录，请检查训练 Worker 版本。'), 'recovery-warning'));
  else if (run.training?.peakGuard && !advice?.course?.adaptive?.selectedProbe?.impact)
    panel.append(make('p', t('峰值保护记录缺失，请核对训练端版本。'), 'recovery-warning'));
  if (
    !review ||
    !advice ||
    report.taskId !== run.taskId ||
    !hash.test(report.reportSha256) ||
    !hash.test(review.policySha256) ||
    review.policySha256 !== run.artifact?.sha256 ||
    advice.policySha256 !== review.policySha256 ||
    !Array.isArray(review.failures)
  ) {
    panel.append(
      note(t('缺少与本轮策略匹配的逐例复查记录。请核对评测日志和训练端版本，旧记录不会自动重训。')),
    );
    return;
  }
  panel.append(
    make(
      'p',
      t('仿真快检 · 原策略站稳 {stood}/30，未起身 {miss} 例，起身后再次倒地 {fall} 例。', {
        stood: advice.originalStood,
        miss: advice.neverRose,
        fall: advice.refalls,
      }),
    ),
  );
  const { fullGrid, course, sequences } = advice;
  if (fullGrid) {
    panel.append(
      note(
        t(
          '全部 {n} 例 · 确认起身 {rise} 例，末段平均倾角 {tilt}°，平均高度 {height} mm。头部峰值 P95 为 {p95} 倍体重，最大 {max} 倍。',
          {
            n: fullGrid.episodes,
            rise: fullGrid.confirmedRises,
            tilt: fullGrid.endTiltDeg.mean.toFixed(2),
            height: fullGrid.endHeightMm.mean.toFixed(2),
            p95: fullGrid.peakHeadForceBW.p95.toFixed(2),
            max: fullGrid.peakHeadForceBW.max.toFixed(2),
          },
        ),
      ),
    );
    const load = fullGrid.peakHeadForceBW;
    if (course?.adaptive?.poses === 24 && (load.p95 > 5 || load.max > 6) &&
        Array.isArray(review.grid) && review.grid.length === fullGrid.episodes) {
      const worst = review.grid.reduce((a, b) => a.headBW >= b.headBW ? a : b);
      panel.append(make('p', t(
        '快检超过仿真选模参考值（P95 5 倍或最大 6 倍体重）。请复查峰值姿态，摩擦系数 {mu}、俯仰 {pitch}°、横滚 {roll}°。',
        { mu: worst.mu, pitch: worst.pitch, roll: worst.roll },
      ), 'recovery-warning'));
    }
  } else if (review.version === 2)
    panel.append(note(t('全量姿态统计不可用，不能用失败样例推算整组指标。')));
  if (course) {
    const message =
      t('训练种子 {seed} · 每环境 {iterations} 轮 × {per} 步，共 {steps} 步。', {
        seed: course.seed,
        iterations: course.iterations,
        per: course.stepsPerEnv,
        steps: course.steps,
      }) +
      (course.status === 'disabled'
        ? t('课程未设置仰卧起姿。')
        : t('第 {first} 步引入仰卧，末段配置概率为 {prob}%。', {
            first: course.firstSupineStep,
            prob: Number((course.finalSupineProbability * 100).toFixed(2)),
          }));
    panel.append(note(message));
    if (course.risk) {
      const { acceptance, budget, earlyStopped, lastMix, stopAttempts } = course.risk;
      const pct = (x) => (100 * x).toFixed(1);
      const safety = review.course?.risk?.safety;
      const worst = safety?.length ? safety.reduce((a, b) => a[5] >= b[5] ? a : b) : null;
      panel.append(
        make('p', acceptance.passed ? t('独立仿真验收通过') : t('独立仿真验收未通过，仅供仿真分析'), acceptance.passed ? '' : 'recovery-warning'),
        note(t('站稳 {stood}/60，确认起身 {rise}/60。头部冲击 P95 为 {p} 倍，最大 {max} 倍，最差 5% 平均 {tail} 倍体重。', {
          stood: acceptance.stood, rise: acceptance.confirmed, p: acceptance.headP95.toFixed(2),
          max: acceptance.headMax.toFixed(2), tail: acceptance.cvar95.toFixed(2),
        })),
        note(t('超过 6 倍体重 {n} 例。', { n: acceptance.overLimit })),
        note(t('需全部起身并站稳。P95、最大值、最差 5% 平均值上限分别为 5、6、5.7 倍体重。仅用于仿真筛选。')),
        note(t('{reason} · 已训练 {actual}/{budget} 轮，停训复核 {tries} 次。', {
          reason: earlyStopped ? t('通过复核，提前停止') : t('训练达到预算'),
          actual: course.iterations, budget, tries: stopAttempts,
        })),
        note(t('困难姿态采样 · 末段仰卧起姿中，深仰 {deep}%、中段 {mid}%、浅仰 {shallow}%，小幅横滚占 {flat}%。', {
          deep: pct(lastMix.deep), mid: pct(lastMix.mid), shallow: pct(lastMix.reclined), flat: pct(lastMix.flat),
        })),
      );
      if (worst) panel.append(note(t('验收峰值姿态 · 摩擦系数 {mu}，俯仰 {pitch}°，横滚 {roll}°。', { mu: worst[0], pitch: worst[1], roll: worst[2] })));
      const friction = course.risk.friction;
      if (friction) {
        panel.append(make('p', friction.passed ? t('摩擦变化验收通过') : t('摩擦变化验收未通过，仅供仿真分析'),
          friction.passed ? '' : 'recovery-warning'));
        panel.append(note(t('站稳 {stood}/60，确认起身 {rise}/60。头部冲击 P95 为 {p} 倍，最大 {max} 倍，最差 5% 平均 {tail} 倍体重。', {
          stood: friction.stood, rise: friction.confirmed, p: friction.headP95.toFixed(2),
          max: friction.headMax.toFixed(2), tail: friction.cvar95.toFixed(2),
        })));
        const rows = review.course?.risk?.friction;
        if (rows?.length === 60) {
          const peak = rows.reduce((a, b) => a[5] >= b[5] ? a : b);
          panel.append(note(t('验收峰值姿态 · 摩擦系数 {mu}，俯仰 {pitch}°，横滚 {roll}°。', {
            mu: peak[0], pitch: peak[1], roll: peak[2],
          })));
        }
      } else if (run.training?.reboundGuard) {
        panel.append(make('p', t('缺少摩擦变化验收记录，仅供仿真分析。'), 'recovery-warning'));
      }
      const start = course.risk.start;
      if (start) panel.append(note(t('检查点 {source} · 仰卧首帧幅度 {gain}%。12 个开发姿态前 200 毫秒的预测峰值为 {peak} 倍体重，早停上限为 5.5 倍。', {
        source: start.source, gain: Math.round(100 * start.gain), peak: start.peak.toFixed(2),
      })));
      const turn = course.risk.turn;
      if (turn) {
        panel.append(note(t('深仰首帧幅度 {gain}%，快速翻身时保留上一动作的 {blend}%。另测 12 个开发姿态，前 500 毫秒预测峰值为 {peak} 倍体重，早停上限为 5.8 倍。', {
          gain: Math.round(100 * turn.deepGain), blend: Math.round(100 * turn.blend),
          peak: turn.peak.toFixed(2),
        })));
        if (turn.bridges.length) panel.append(note(t('检查点 {i} 后增加浅仰练习，保留 40% 深仰。', {
          i: turn.bridges.join(', '),
        })));
      }
      if (course.risk.validationCases === 36) {
        const { trajectoryEpisodes, trajectoryOverLimit, recoveries } = course.risk;
        panel.append(note(t('停训要求连续两次通过开发探测和 36 例完整动作复核。两次复核使用不同扰动。')));
        if (trajectoryEpisodes)
          panel.append(note(t('训练约束生效期间共记录 {n} 个完整回合，{over} 个回合的头部峰值超过 6 倍体重。', {
            n: trajectoryEpisodes, over: trajectoryOverLimit,
          })));
        else panel.append(note(t('本轮没有完整的受约束回合，无法判断训练中的冲击风险。')));
        for (const event of recoveries) {
          panel.append(note(event.mode === 'explore'
            ? t('检查点 {i} 后扩大探索，保留仰卧训练。', { i: event.iteration })
            : t('检查点 {i} 后从本轮初始参数重启，已用预算不重置。', { i: event.iteration })));
        }
      }
    }
    if (course.risk && (!course.risk.acceptance.passed || course.risk.friction?.passed === false)) {
      panel.append(note(t('请先复查高冲击和未站稳姿态。若据此调整训练，下一次验收应换用新的独立姿态。')));
    }
    const adaptive = course.adaptive;
    if (adaptive && Array.isArray(review.course?.checks)) {
      const selected = adaptive.selectedProbe;
      if (selected?.impact)
        panel.append(note(t('峰值保护 · 导出策略在训练探测中站稳 {s}/24，头部 P95 {p} 倍、最大 {max} 倍体重。', {
          s: selected.stood, p: selected.headP95.toFixed(2), max: selected.impact.headMax.toFixed(2),
        })));
      const log = make('details');
      log.append(
        make('summary', t('自适应课程 · 探测 {n} 次，回退 {r} 次，导出检查点 {source}', {
          n: adaptive.probes, r: adaptive.rollbacks.length, source: adaptive.exportedFrom,
        })),
        note(t('检查点从 0 编号。每次探测 {n} 个仰卧姿态，另测坐起与俯卧。以下为回退前的训练探测，未计入正式评测。', { n: adaptive.poses ?? 6 })),
      );
      if (selected?.impact)
        log.append(note(t('先比较站稳数、确认起身数和基础动作，再比较超限程度、载荷、起身时间和倾角。探测阈值仅用于仿真选模。')));
      for (const c of review.course.checks) {
        const line = [t('检查点 {i} · 仰卧 {s}/{n} · 基础 {b}/2 · 头部 P95 {p} 倍体重', {
          i: c.iteration, n: adaptive.poses ?? 6, s: c.stood, b: c.baseStood, p: c.headP95.toFixed(2),
        })];
        if (c.impact) {
          line.push(t('最大 {max} 倍 · 确认起身 {n}/24', { max: c.impact.headMax.toFixed(2), n: c.impact.confirmed }));
          if (c.impact.meanRiseSec != null)
            line.push(t('平均起身 {t} 秒', { t: c.impact.meanRiseSec.toFixed(2) }));
        }
        const risk = review.course.risk?.decisions?.find((d) => d.iteration === c.iteration);
        if (course.risk?.start && risk?.screen) {
          const { peaks, gain } = risk.screen;
          const row = peaks?.[[0.22, 0.4, 0.65].indexOf(gain)];
          if (row?.length === 12) line.push(t('前 200 毫秒试算 · 首帧幅度 {gain}% · 峰值 {max} 倍体重', {
            gain: Math.round(100 * gain), max: Math.max(...row).toFixed(2),
          }));
        }
        if (course.risk?.turn && risk?.screen?.turn?.length === 12)
          line.push(t('前 500 毫秒复核 · 峰值 {peak} 倍体重', { peak: Math.max(...risk.screen.turn).toFixed(2) }));
        if (course.risk?.validationCases === 36 && risk?.stop) {
          const peaks = risk.stop.map((row) => row[2]);
          line.push(t('复核站稳并起身 {n}/36 · 最大 {max} 倍 · 连续达标 {streak} 次', {
            n: risk.stop.filter(([stood, rise]) => stood && rise != null).length,
            max: Math.max(...peaks).toFixed(2), streak: risk.streak,
          }));
        }
        if (risk?.active && risk.episodes !== 0) line.push(t('训练尾部均值 {tail} 倍体重 · 约束系数 {dual}', {
          tail: risk.tail.toFixed(2), dual: risk.dual.toFixed(3),
        }));
        if (c.restoredFrom != null) line.push(t('回退至 {i}', { i: c.restoredFrom }));
        if (c.iteration < course.iterations - 1)
          line.push(t('下一阶段仰卧 {pct}% · 头部奖励权重 {w}', {
            pct: [0, 10, 20, 40, 50][c.nextLevel], w: c.penalty,
          }));
        log.append(note(line.join(' · ')));
      }
      panel.append(log);
    }
    if (course.status !== 'covered') {
      const warning =
        course.status === 'unreached'
          ? t('本轮训练未到仰卧阶段。')
          : course.status === 'limited'
            ? t('仰卧阶段覆盖不足总步数的三分之一。')
            : '';
      const hint =
        advice.experiment?.varyOnly === 'ground_state_mix.firstSupineStep'
          ? t('固定种子、预算和奖励，仅提前首次引入仰卧的时间做对照。')
          : advice.experiment?.varyOnly === 'ground_state_mix'
            ? t('固定预算和种子，仅调整起姿配比。')
            : '';
      if (warning || hint) panel.append(make('p', warning + hint, 'recovery-warning'));
    }
  } else if (review.version === 2)
    panel.append(note(t('缺少已核对的训练课程配置，无法判断仰卧阶段覆盖。')));
  const source = make('details');
  source.append(
    make('summary', t('仿真条件与证据来源')),
    note(
      t(
        'MuJoCo · 50 Hz 控制 · 20 ms 延迟 · 种子 0。每次仿真 6 秒，按最后 0.5 秒判断站稳。曲线每 0.1 秒采样。',
      ),
    ),
    note(
      t(
        '第 120 至 320 毫秒对双侧关节施加相反方向的 0.18 rad 偏移。正负号表示左侧方向。载荷按体重倍数表示。',
      ),
    ),
    note(t('策略 SHA-256 · {value}', { value: review.policySha256 })),
    note(t('评测 SHA-256 · {value}', { value: report.reportSha256 })),
  );
  if (course) source.append(note(course.adaptive
    ? t('课程依据训练端探测日志还原，概率不代表实际抽样次数。')
    : t('课程依据训练端保存的配置推算，概率不代表实际抽样次数。')));
  if (sequences)
    source.append(
      note(
        t(
          '连续动作先按单动作的载荷和倾角变化筛选，再用仿真验证。第二段从 320 毫秒持续至 520 毫秒。',
        ),
      ),
    );
  if (!review.failures.length) {
    panel.append(note(course?.risk
      ? t('标准快检全部站稳，无需探索备选动作。请单独查看独立仿真验收结果。')
      : t('标准姿态全部站稳，未追加仿真。快检不代表发布验收。')), source);
    return;
  }
  const summary = note(
    t('已实测 {n} 个备选，{ok} 例找到站稳动作。备选不计入原成绩，也不会下发到设备。', {
      n: advice.explored,
      ok: advice.recovered,
    }),
  );
  panel.append(summary);
  if (sequences)
    panel.append(
      note(
        t('其中连续动作实测 {n} 次，站稳 {ok} 次。', { n: sequences.tested, ok: sequences.stable }),
      ),
    );
  if (advice.loadWarnings)
    panel.append(
      note(
        t('其中 {n} 例的所有站稳备选都增加了头部峰值载荷，已优先列出。', {
          n: advice.loadWarnings,
        }),
      ),
    );
  if (advice.partial)
    panel.append(
      make(
        'p',
        t('有 {n} 例复现或探索不完整。请检查评测日志，仅展示已验证的轨迹。', { n: advice.partial }),
        'recovery-warning',
      ),
    );
  const selector = make('select');
  selector.setAttribute('aria-label', t('选择失败姿态'));
  const order = review.failures
    .map((row, index) => ({
      row,
      index,
      risk:
        row.trials.some((v) => v.stood) &&
        row.trials.every((v) => !v.stood || v.headBW > row.trials[0].headBW),
    }))
    .sort((a, b) => Number(b.risk) - Number(a.risk));
  for (const { row, index, risk } of order) {
    const option = make(
      'option',
      t('案例 {n} · {outcome}', { n: index + 1, outcome: verdict(row) }) +
        (risk ? t(' · 载荷升高') : ''),
    );
    option.value = String(index);
    selector.append(option);
  }
  const view = make('div');
  view.setAttribute('aria-live', 'polite');
  const link = make('a', t('让助手分析本轮并设计对照实验'));
  link.href = document.getElementById('run-review-agent').href;
  panel.append(selector, view, source, link);

  function show() {
    const { trials, riseSec, pitch, roll, mu } = review.failures[Number(selector.value)];
    view.replaceChildren(
      note(t('俯仰 {pitch}° · 横滚 {roll}° · 摩擦系数 {mu}', { pitch, roll, mu })),
    );
    const [original, ...others] = trials;
    if (!original || !others.length) {
      view.append(
        note(
          t('原策略{outcome}。没有可供对照的备选轨迹，请核对仿真环境和策略摘要。', {
            outcome: verdict({ riseSec }),
          }),
        ),
      );
      return;
    }
    const successful = others.filter((v) => v.stood).sort((a, b) => a.headBW - b.headBW);
    let frame = Math.max(0, Math.min(59, Math.round((riseSec ?? 0.5) * 10)));
    let selected = successful[0] ?? others.find((v) => v.action.includes('>')) ?? others[0];
    const trialTable = make('table');
    const header = trialTable.createTHead().insertRow();
    for (const label of [t('对比动作'), t('结果'), t('首次起身'), t('头部峰值')])
      header.append(make('th', label));
    const body = trialTable.createTBody();
    const graph = make('div', null, 'recovery-graph');
    const warning = make('p');
    const guidance = note(
      riseSec == null
        ? t('建议固定初姿和训练预算，只调整站立高度奖励，对照起身率和头部载荷。')
        : t('建议检查起身后的倾角反弹，只调整躯干角速度惩罚，对照二次倒地率和头部载荷。'),
    );
    const buttons = new Map();
    for (const trial of trials) {
      const row = body.insertRow();
      const first = row.insertCell();
      if (trial === original) first.textContent = actions.original;
      else {
        const button = make('button', actionLabel(trial.action));
        button.type = 'button';
        button.onclick = () => {
          selected = trial;
          redraw();
        };
        first.append(button);
        buttons.set(trial, button);
      }
      row.insertCell().textContent = verdict(trial);
      row.insertCell().textContent = trial.riseSec == null ? '—' : trial.riseSec.toFixed(2) + ' s';
      row.insertCell().textContent = trial.headBW.toFixed(2) + '×';
    }
    view.append(trialTable, warning, graph);
    if (
      !advice.partial &&
      !course?.adaptive &&
      !advice.experiment?.varyOnly.startsWith('ground_state_mix') &&
      (review.version === 1 || course?.status === 'covered')
    )
      view.append(guidance);
    function redraw() {
      for (const [trial, button] of buttons)
        button.setAttribute('aria-pressed', String(selected === trial));
      const higher = selected.headBW > original.headBW;
      warning.className = higher ? 'recovery-warning' : 'recovery-note';
      warning.textContent = higher
        ? t('当前动作的头部峰值高于原策略，需人工复核。')
        : selected.stood
          ? t('该备选在此姿态站稳，头部峰值未增加。请用其他姿态复测。')
          : t('当前备选仍未站稳。可切换其他动作，检查倾角变化。');
      graph.replaceChildren();
      const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      svg.setAttribute('viewBox', '0 0 590 180');
      svg.setAttribute('preserveAspectRatio', 'none');
      svg.setAttribute('aria-hidden', 'true');
      const draw = (tag, attrs) => {
        const node = document.createElementNS(svg.namespaceURI, tag);
        for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
        svg.append(node);
        return node;
      };
      draw('rect', {
        x: 12,
        y: 0,
        width: selected.action.includes('>') ? 40 : 20,
        height: 180,
        fill: 'var(--accent-soft)',
      });
      for (const y of [0, 45, 90, 135, 180])
        draw('line', { x1: 0, x2: 590, y1: y, y2: y, stroke: 'var(--line-strong)' });
      for (const v of [original, selected])
        draw('polyline', {
          points: v.tiltDeg.map((angle, i) => [10 * i, 180 - angle].join(',')).join(' '),
          fill: 'none',
          stroke: v === original ? 'var(--cyan)' : 'var(--accent-text)',
          'stroke-width': 2,
          'vector-effect': 'non-scaling-stroke',
        });
      const cursor = draw('line', {
        y1: 0,
        y2: 180,
        stroke: 'var(--muted-strong)',
        'stroke-dasharray': '4 3',
      });
      const range = make('input');
      range.type = 'range';
      range.min = '0';
      range.max = '59';
      range.step = '1';
      range.value = String(frame);
      range.setAttribute('aria-label', t('逐帧对照躯干倾角'));
      const values = make('div', null, 'recovery-values');
      range.oninput = () => {
        const i = Number(range.value);
        frame = i;
        cursor.setAttribute('x1', String(i * 10));
        cursor.setAttribute('x2', String(i * 10));
        values.replaceChildren(
          make('strong', (i / 10).toFixed(1) + ' s'),
          ...[original, selected].map((v) =>
            make('span', actionLabel(v.action) + ' ' + v.tiltDeg[i].toFixed(1) + '°'),
          ),
        );
        range.setAttribute(
          'aria-valuetext',
          Array.from(values.children, (value) => value.textContent).join(', '),
        );
      };
      range.oninput();
      graph.append(make('strong', t('躯干倾角 · 越低越接近直立')), values, svg, range);
    }
    redraw();
  }
  selector.onchange = show;
  show();
}
