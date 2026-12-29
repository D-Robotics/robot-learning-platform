import {
  checkFor,
  hubChecks,
  validCases,
  qualifies,
  type HubCheck,
} from '../sim2real/model-hub-protocols.js';
import express, { type Request, type Response, type Router } from 'express';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { type Sim2RealAuthPort } from '../sim2real/sim2real-auth.js';
import { principalCan, SIM2REAL_PERMISSIONS } from '../sim2real/sim2real-rbac.js';
import { AsyncSemaphore, isConcurrencyLimitError } from '../sim2real/concurrency-control.js';
import { sendApiError, sendInternalApiError, wrapAsync } from '../sim2real/http-helpers.js';
import {
  createSim2RealArtifact,
  getSim2RealRun,
  isSim2RealStorageReadOnly,
} from '../sim2real/sim2real-store.js';
import { resolveRunPolicyDownload } from '../sim2real/run-policy.js';
import { retainPolicyArtifact } from '../sim2real/policy-artifact-store.js';
import { type HubAccount, HubError, digest, withHub } from '../sim2real/model-hub.js';

const limit = new AsyncSemaphore({ maxConcurrent: 2, maxQueued: 0 });
const checker = fileURLToPath(new URL('../../engines/model_hub.py', import.meta.url));
const MiB = 1024 ** 2;
function probe(cmd: string, args: string[], input: Buffer, error: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const proc = execFile(
      cmd,
      args,
      {
        timeout: 25000,
        killSignal: 'SIGKILL',
        maxBuffer: 65536,
        env: {
          PATH: process.env.PATH,
          HOME: process.env.HOME,
          PYTHONDONTWRITEBYTECODE: '1',
          OPENBLAS_NUM_THREADS: '1',
          OMP_NUM_THREADS: '1',
          VECLIB_MAXIMUM_THREADS: '1',
        },
      },
      (err, out, stderr) => {
        if (!err) return resolve(out);
        if (
          err.killed ||
          err.code === 'ENOENT' ||
          (err.code === 1 && cmd !== (process.env.RDK_MODEL_HUB_FFPROBE || 'ffprobe')) ||
          err.signal ||
          stderr.includes('bwrap:') ||
          stderr.includes('ImportError') ||
          stderr.includes('ModuleNotFoundError')
        )
          return reject(
            new HubError(503, '校验服务不可用，请管理员检查 Python、onnx、MuJoCo 和 ffprobe。'),
          );
        reject(new HubError(422, error));
      },
    );
    proc.stdin?.on('error', () => {}).end(input);
  });
}
async function inspect(bytes: Buffer, check?: HubCheck) {
  const protocol = check?.protocol ?? 'inspect';
  const report = JSON.parse(
    await probe(
      process.env.RDK_MODEL_HUB_PYTHON || 'python3',
      [checker, protocol],
      bytes,
      !check
        ? '无法校验模型，请提供包含全部权重的标准 ONNX 文件。'
        : protocol === 'football-v1'
          ? '需要单球门高层策略，输入 20 维，输出 4 维，使用平台足球引擎的三层网络。'
          : check.robot === 'OriginMan'
            ? '动作模型不匹配，请使用支持的 78 维输入、18 维输出的舞蹈策略，或改为仅展示回放。'
            : '请使用含关节顺序与默认姿态的 61 维输入、14 维输出的前馈策略，或改为仅展示回放。',
    ),
  );
  if (report.sha256 !== digest(bytes) || report.protocol !== protocol)
    throw new HubError(503, '校验结果不一致。');
  if (!check) return { goals: null };
  if (
    protocol === 'football-v1' &&
    Number.isInteger(report.goals) &&
    report.goals >= 0 &&
    report.goals <= 20
  )
    return { goals: Number(report.goals) };
  if (protocol !== 'football-v1' && validCases(report.cases, check))
    return { goals: null, cases: report.cases as boolean[] };
  throw new HubError(503, '仿真返回的测试组数不正确。');
}
async function videoFormat(bytes: Buffer) {
  const mp4 = bytes.toString('ascii', 4, 8) === 'ftyp';
  if (!mp4 && bytes.subarray(0, 4).toString('hex') !== '1a45dfa3')
    throw new HubError(422, '请上传 MP4 或 WebM 仿真视频。');
  const data = JSON.parse(
    await probe(
      process.env.RDK_MODEL_HUB_FFPROBE || 'ffprobe',
      [
        '-v',
        'error',
        '-protocol_whitelist',
        'pipe',
        '-f',
        mp4 ? 'mov' : 'matroska',
        '-select_streams',
        'v:0',
        '-show_entries',
        'stream=width,height,codec_name',
        '-of',
        'json',
        'pipe:0',
      ],
      bytes,
      '视频无法读取，请重新导出。',
    ),
  );
  const stream = data.streams?.[0];
  if (
    !stream ||
    !(stream.width > 0 && stream.height > 0 && stream.width <= 4096 && stream.height <= 4096) ||
    !(mp4 ? ['h264'] : ['vp8', 'vp9', 'av1']).includes(stream.codec_name)
  )
    throw new HubError(422, '请使用 H.264 MP4 或 WebM，最大边长 4096。');
  return mp4 ? 'video/mp4' : 'video/webm';
}
function field(value: unknown, max: number) {
  if (
    typeof value !== 'string' ||
    !value.trim() ||
    value.trim().length > max ||
    /\p{Cc}/u.test(value.trim().replace(/[\r\n\t]/g, ''))
  )
    throw new HubError(400, '请检查必填字段和长度。');
  return value.trim();
}
async function readForm(req: Request, res: Response) {
  if (!req.is('multipart/form-data')) throw new HubError(415, '请通过分享表单提交文件。');
  await new Promise<void>((resolve, reject) =>
    express.raw({ type: 'multipart/form-data', limit: 81 * MiB, inflate: false })(
      req,
      res,
      (err) => (err ? reject(new HubError(413, '上传内容过大或不完整。')) : resolve()),
    ),
  );
  try {
    return await new globalThis.Response(req.body, {
      headers: { 'Content-Type': req.get('Content-Type')! },
    }).formData();
  } catch {
    throw new HubError(400, '表单不完整，请重新提交。');
  }
}
async function upload(req: Request, res: Response, account: HubAccount) {
  const form = await readForm(req, res);
  if (form.get('consent') !== 'yes') throw new HubError(400, '请确认分享权限和学习使用许可。');
  const title = field(form.get('title'), 64),
    author = field(form.get('author'), 32),
    description = field(form.get('description'), 600);
  const rawRobot = field(form.get('robot'), 40);
  const rawTask = field(form.get('task'), 64);
  const action = form.get('danceAction');
  const task =
    rawTask === 'originman-dance' && action ? rawTask + ':' + field(action, 32) : rawTask;
  const rule = checkFor(task);
  if (task.startsWith('originman-dance:') && !rule) throw new HubError(400, '请选择支持的动作。');
  if (rule && rule.robot.toLowerCase() !== rawRobot.toLowerCase().replace(/[ _-]/g, ''))
    throw new HubError(400, '机型与任务不匹配。');
  const robot = rule?.robot ?? rawRobot;
  const check = form.get('mode') === 'manual' ? undefined : rule;
  const videoFile = form.get('video');
  let video: Buffer | null = null;
  if (videoFile instanceof File && videoFile.size) {
    if (videoFile.size > 30 * MiB) throw new HubError(413, '视频不能超过 30 MiB。');
    video = Buffer.from(await videoFile.arrayBuffer());
  }
  if (!video && !check) throw new HubError(400, '请提供仿真视频。');
  const file = form.get('model');
  const runId = form.get('runId');
  let model: Buffer;
  if (runId) {
    if (file instanceof File && file.size) throw new HubError(400, '请只选择一种模型来源。');
    const run = await getSim2RealRun(field(runId, 120), account.owner);
    if (!run || run.mock !== false || run.status !== 'completed')
      throw new HubError(404, '找不到当前账号已完成的真实训练。');
    if (
      (run.taskId && run.taskId !== rawTask) ||
      (run.productId && run.productId.toLowerCase() !== robot.toLowerCase())
    )
      throw new HubError(409, '机型或任务与训练记录不一致。');
    const fetched = await resolveRunPolicyDownload(
      run,
      account.owner,
      account.owner ?? 'local-dev',
    );
    if (!fetched.ok || digest(fetched.bytes) !== run.artifact?.sha256)
      throw new HubError(409, '无法获取或核验训练模型。');
    model = fetched.bytes;
  } else {
    if (
      !(file instanceof File) ||
      !file.size ||
      file.size > 50 * MiB ||
      !file.name.toLowerCase().endsWith('.onnx')
    )
      throw new HubError(400, '请选择不超过 50 MiB 的 ONNX 模型。');
    model = Buffer.from(await file.arrayBuffer());
  }
  if (!model.length || model.length > 50 * MiB) throw new HubError(413, '模型大小不符合要求。');
  const videoType = video ? await videoFormat(video) : '';
  const { goals, cases } = await inspect(model, check);
  const item = withHub(account, true, (hub) =>
    hub.submit(
      {
        title,
        author,
        description,
        robot,
        task,
        goals,
        fromRun: Number(!!runId),
        sha256: digest(model),
        videoType,
        videoHash: video ? digest(video) : '',
      },
      model,
      video,
      cases,
    ),
  );
  res.json({ ok: true, item });
}

type Owner = (req: Request, res: Response) => string | undefined | null;
export function registerModelHub(
  router: Router,
  base: string,
  auth: Sim2RealAuthPort,
  ownerFor: Owner,
) {
  const handle = (fn: (req: Request, res: Response, account: HubAccount, id: string) => unknown) =>
    wrapAsync(async (req, res) => {
      res.set({ 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' });
      const owner = ownerFor(req, res);
      if (owner === null) return;
      const principal = auth.resolvePrincipal(req);
      const editor = !owner || principalCan(principal, SIM2REAL_PERMISSIONS.edit);
      const reviewer =
        !!owner &&
        editor &&
        (principalCan(principal, SIM2REAL_PERMISSIONS.admin) ||
          (process.env.RDK_MODEL_HUB_REVIEWERS || '').split(',').some((id) => id.trim() === owner));
      try {
        if (req.method === 'POST' && (!editor || isSim2RealStorageReadOnly()))
          throw new HubError(403, '当前账号或存储为只读。');
        await fn(req, res, { owner, reviewer, editor }, String(req.params.id ?? ''));
      } catch (err) {
        if (err instanceof HubError)
          return sendApiError(res, err.status, 'MODEL_HUB_REQUEST', err.message);
        if (isConcurrencyLimitError(err))
          return sendApiError(res, 429, 'MODEL_HUB_BUSY', '仿真校验繁忙，请稍后重试。');
        sendInternalApiError(res, err, {
          code: 'MODEL_HUB_ERROR',
          message: '共享服务暂不可用，请检查存储或稍后重试。',
          request: req,
        });
      }
    });
  router.get(
    base,
    handle((_req, res, a) =>
      res.json({
        ok: true,
        shared: !!a.owner,
        checks: hubChecks,
        reviewer: a.reviewer,
        editor: a.editor && !isSim2RealStorageReadOnly(),
        identity: a.owner ? 'account:' + a.owner : 'local',
        ...withHub(a, false, (h) => h.list()),
      }),
    ),
  );
  router.post(
    base,
    handle((req, res, a) => limit.run(() => upload(req, res, a))),
  );
  router.get(
    base + '/:id/files/:kind',
    handle((req, res, a, id) => {
      const kind = req.params.kind;
      if (kind !== 'model' && kind !== 'video') throw new HubError(404, '文件不存在。');
      const { row, bytes } = withHub(a, false, (h) => h.file(id, kind));
      if (kind === 'model') {
        res.set({
          'Content-Disposition': 'attachment; filename="policy-' + id + '.onnx"',
          'X-Artifact-Sha256': row.sha256,
        });
        res.type('application/octet-stream').send(bytes);
        return;
      }
      res.set({ 'Accept-Ranges': 'bytes', 'Content-Type': row.videoType });
      const ranges = req.range(bytes.length);
      if (ranges === -1) {
        res.set('Content-Range', 'bytes */' + bytes.length).sendStatus(416);
        return;
      }
      if (Array.isArray(ranges) && ranges.type === 'bytes' && ranges.length === 1) {
        const { start, end } = ranges[0];
        res
          .status(206)
          .set('Content-Range', `bytes ${start}-${end}/${bytes.length}`)
          .send(bytes.subarray(start, end + 1));
      } else res.send(bytes);
    }),
  );
  router.post(
    base + '/:id/review',
    handle((req, res, a, id) => {
      const decision = req.body?.decision;
      if (!['approve', 'reject'].includes(decision)) throw new HubError(400, '请选择通过或退回。');
      const reason = decision === 'reject' ? field(req.body.reason, 240) : '';
      withHub(a, true, (h) => h.review(id, decision === 'approve', reason));
      res.json({ ok: true });
    }),
  );
  router.post(
    base + '/:id/withdraw',
    handle((_req, res, a, id) => {
      withHub(a, true, (h) => h.withdraw(id));
      res.json({ ok: true });
    }),
  );
  router.post(
    base + '/:id/import',
    handle(async (_req, res, a, id) => {
      const { row, bytes } = withHub(a, false, (h) => h.file(id, 'model'));
      if (row.status !== 'published') throw new HubError(409, '请先等待模型发布。');
      if (!(await retainPolicyArtifact(row.sha256, bytes, a.owner)))
        throw new HubError(503, '无法保存文件，请检查存储。');
      const artifact = await createSim2RealArtifact(
        {
          artifactId: 'hub-' + id,
          version: 'v1',
          name: row.title,
          role: 'policy',
          kind: 'source',
          format: 'onnx',
          ref: 'artifact://hub/' + id + '/policy.onnx',
          sha256: row.sha256,
          sizeBytes: bytes.length,
          datasetIds: [],
          evaluationIds: [],
          status: 'draft',
          metadata: { author: row.author, robot: row.robot, task: row.task, hubId: id },
        },
        a.owner,
      );
      res.json({ ok: true, artifactId: artifact.id, status: artifact.status });
    }),
  );
  router.post(
    base + '/:id/reproduce',
    handle((_req, res, a, id) =>
      limit.run(async () => {
        const { row, bytes } = withHub(a, false, (h) => {
          h.reproduction(id);
          return h.file(id, 'model');
        });
        const check = checkFor(row.task);
        if (!check) throw new HubError(409, '此任务暂不支持复测。');
        const report = await inspect(bytes, check);
        const goals = report.goals ?? report.cases?.filter(Boolean).length ?? -1;
        if (!qualifies(goals, check)) throw new HubError(422, '复测未达到任务标准，未发放积分。');
        withHub(a, true, (h) => h.confirm(id, row.sha256, goals, report.cases));
        res.json({
          ok: true,
          goals: report.goals,
          passed: goals,
          episodes: check.episodes,
          protocol: check.protocol,
          cases: report.cases,
        });
      }),
    ),
  );
}
