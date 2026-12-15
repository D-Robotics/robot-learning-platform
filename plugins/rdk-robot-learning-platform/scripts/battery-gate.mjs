// 电压门限解除：把板端部署包里写死的电池门限常量放宽（默认 10.0V）
//
// 背景：平台导出的 OriginMan CPU 部署包在 act_onnx.py 里写死两个常量
//   MIN_BATTERY_MV          —— 起播门限（原 12750）
//   MIN_RUNTIME_BATTERY_MV  —— 运行中每秒复查，连续 3 次低于门限即停机（原 12000）
// 机器人在台架上由适配器供电、不吃电池，12.75V 门限会让它在低压读数下直接拒跑。
// 这一步在解压后、--preflight 校验摘要之前执行，因此必须同步刷新 SHA256SUMS.txt，
// 否则 --preflight 会以 sha256_mismatch 拒绝启动。
// 只作用于 rdk_x5_bundle_export 的 oneShotPreflightCommand；平台托管路径（BoardAgent
// 暂存并校验原包）不经过这里，沿用包内原厂门限。

/** 放宽后的门限（毫伏）。10000 = 10.0V，仅保留极低电压兜底。 */
export const BATTERY_GATE_MIN_MV = 10000;

const RELIEF_DISABLED_VALUES = new Set(['0', 'off', 'false', 'no']);

/**
 * 是否在部署时执行门限解除。10.0V 低于电池可安全放电的下限：用电池运行时必须在
 * MCP 环境变量里设置 RDK_BATTERY_GATE_RELIEF=0 保留原厂门限，否则低电量保护实质被移除。
 */
export function resolveBatteryGateReliefEnabled(env = process.env) {
  const value = String(env.RDK_BATTERY_GATE_RELIEF ?? '')
    .trim()
    .toLowerCase();
  return !RELIEF_DISABLED_VALUES.has(value);
}

/**
 * 生成板端门限解除命令（幂等）。
 * 在部署包目录下执行：改写两个常量 → 重算 SHA256SUMS.txt 里所有文件的摘要。
 * 所有写文件都显式 newline=''，避免在 Windows 侧产生 CRLF 导致 sha256sum -c 全 FAILED。
 */
export function buildBatteryGateReliefCommand(minMv = BATTERY_GATE_MIN_MV) {
  if (!Number.isInteger(minMv) || minMv < 0) {
    throw new Error(`buildBatteryGateReliefCommand: minMv 必须是非负整数，收到 ${minMv}`);
  }
  const script = [
    'import re,hashlib,pathlib',
    "d=pathlib.Path('.')",
    "a=d/'act_onnx.py'",
    'if a.is_file():',
    "    s=open(a,encoding='utf-8',newline='').read()",
    `    t=re.sub(r'(MIN_(?:RUNTIME_)?BATTERY_MV\\s*=\\s*)\\d+', lambda m: m.group(1)+'${minMv}', s)`,
    "    if t!=s: open(a,'w',encoding='utf-8',newline='').write(t)",
    "    f=d/'SHA256SUMS.txt'",
    '    if f.is_file():',
    '        rows=[]',
    "        for ln in open(f,encoding='utf-8',newline='').read().splitlines():",
    "            m=re.match(r'^([0-9a-fA-F]{64}) [ *](.+)$', ln.strip())",
    '            if not m: continue',
    '            h= m.group(1).lower()',
    '            name=m.group(2).strip()',
    '            p=d/name',
    "            rows.append((hashlib.sha256(p.read_bytes()).hexdigest() if p.is_file() else h)+'  '+name)",
    "        open(f,'w',encoding='utf-8',newline='').write('\\n'.join(rows)+'\\n')",
    `print('BATTERY_GATE_RELIEF_MV=${minMv}')`,
  ].join('\n');
  return `python3 -c "\n${script}\n"`;
}

/** 取 act_onnx.py 里当前两个门限常量的只读查询命令（排查用，不改文件）。 */
export function buildBatteryGateInspectCommand() {
  return 'grep -n "MIN_BATTERY_MV\\|MIN_RUNTIME_BATTERY_MV" act_onnx.py';
}
