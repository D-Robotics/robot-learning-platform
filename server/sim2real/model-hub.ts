import { checkFor, qualifies, validCases } from './model-hub-protocols.js';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { isSim2RealStorageReadOnly, sim2RealStorageInfo } from './sim2real-store.js';

export class HubError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}
export const digest = (data: Buffer) => createHash('sha256').update(data).digest('hex');
export type HubAccount = { owner: string | undefined; reviewer: boolean; editor: boolean };
type State = 'pending' | 'published' | 'rejected' | 'withdrawn';
export type Submission = {
  title: string;
  author: string;
  robot: string;
  task: string;
  description: string;
  sha256: string;
  videoType: string;
  videoHash: string;
  goals: number | null;
  fromRun: number;
};
type Entry = Submission & {
  id: string;
  owner: string;
  status: State;
  reason: string;
  created: number;
  size: number;
  reproduced: number | null;
};

const schema = `
CREATE TABLE IF NOT EXISTS works(
 id TEXT PRIMARY KEY, owner TEXT NOT NULL, title TEXT NOT NULL, author TEXT NOT NULL,
 robot TEXT NOT NULL, task TEXT NOT NULL, description TEXT NOT NULL,
 sha256 TEXT NOT NULL UNIQUE, size INTEGER NOT NULL, videoType TEXT NOT NULL,
 videoHash TEXT NOT NULL, goals INTEGER, fromRun INTEGER NOT NULL,
 status TEXT NOT NULL, reason TEXT NOT NULL DEFAULT '', created INTEGER NOT NULL,
 reviewer TEXT, reviewed INTEGER, reproducer TEXT, reproduced INTEGER
);
CREATE TABLE IF NOT EXISTS motion_checks(
 id TEXT PRIMARY KEY REFERENCES works(id) ON DELETE CASCADE,
 protocol TEXT NOT NULL, cases TEXT NOT NULL, repeated TEXT
);
CREATE TABLE IF NOT EXISTS files(
 id TEXT PRIMARY KEY REFERENCES works(id), model BLOB NOT NULL, video BLOB
);
CREATE TABLE IF NOT EXISTS rewards(
 work TEXT NOT NULL REFERENCES works(id), kind TEXT NOT NULL, amount INTEGER NOT NULL,
 created INTEGER NOT NULL, PRIMARY KEY(work,kind)
);
CREATE INDEX IF NOT EXISTS works_by_owner ON works(owner,created);
CREATE INDEX IF NOT EXISTS works_by_status ON works(status,created);
`;

// Never keep a connection or transaction open across file validation, inference or HTTP I/O.
// A local workspace and an SSO deployment must not see each other's files, even on the same disk.
export function withHub<T>(account: HubAccount, write: boolean, fn: (hub: Hub) => T): T {
  const storage = sim2RealStorageInfo();
  const root = process.env.RDK_SIM2REAL_STORAGE_DIR?.trim();
  if (!root || storage.readable === false)
    throw new HubError(503, '请配置可用的学习平台存储目录。');
  const readOnly = isSim2RealStorageReadOnly() || !storage.writable;
  if (write && readOnly) throw new HubError(503, '存储为只读，暂时不能修改分享。');
  const directory = path.join(root, 'model-hub');
  if (!readOnly) mkdirSync(directory, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(
    path.join(directory, account.owner ? 'community.sqlite' : 'local.sqlite'),
    { readOnly },
  );
  try {
    db.exec('PRAGMA busy_timeout=1500; PRAGMA foreign_keys=ON;');
    if (!readOnly) db.exec(schema);
    db.exec(write ? 'BEGIN IMMEDIATE' : 'BEGIN');
    const result = fn(new Hub(db, account));
    db.exec('COMMIT');
    return result;
  } finally {
    db.close();
  }
}

export class Hub {
  constructor(
    private db: DatabaseSync,
    private account: HubAccount,
  ) {}
  private get owner() {
    return this.account.owner ?? '';
  }
  private visible(row: Entry) {
    return (
      row.owner === this.owner ||
      row.status === 'published' ||
      (row.status === 'pending' && this.account.reviewer)
    );
  }
  private evaluation(row: Entry) {
    const check = checkFor(row.task);
    if (!check) return null;
    if (check.protocol === 'football-v1')
      return row.goals === null
        ? null
        : { ...check, passed: row.goals, cases: null, repeated: null };
    const record = this.db
      .prepare('SELECT protocol,cases,repeated FROM motion_checks WHERE id=?')
      .get(row.id);
    if (!record || record.protocol !== check.protocol) return null;
    const cases = JSON.parse(String(record.cases));
    if (!validCases(cases, check)) return null;
    return {
      ...check,
      cases,
      passed: cases.filter(Boolean).length,
      repeated: record.repeated ? JSON.parse(String(record.repeated)) : null,
    };
  }
  private project(row: Entry) {
    const evaluation = this.evaluation(row);
    const mine = row.owner === this.owner;
    return {
      id: row.id,
      title: row.title,
      author: row.author,
      robot: row.robot,
      task: row.task,
      description: row.description,
      sha256: row.sha256,
      size: row.size,
      hasVideo: !!row.videoType,
      videoHash: row.videoHash,
      fromRun: !!row.fromRun,
      goals: row.goals,
      evaluation,
      created: row.created,
      status: row.status,
      reproduced: row.reproduced,
      mine,
      ...(mine ? { reason: row.reason } : {}),
      canReview: this.account.reviewer && !mine && row.status === 'pending',
      canReproduce:
        this.account.editor &&
        !mine &&
        row.status === 'published' &&
        evaluation !== null &&
        qualifies(evaluation.passed, evaluation) &&
        row.reproduced === null,
    };
  }
  list() {
    const items = (
      this.db
        .prepare(
          "SELECT * FROM works WHERE owner=? OR status='published' OR (status='pending' AND ?=1) ORDER BY created DESC",
        )
        .all(this.owner, Number(this.account.reviewer)) as Entry[]
    ).map((row) => this.project(row));
    const ledger = this.db
      .prepare(
        'SELECT work,kind,amount,rewards.created,title FROM rewards JOIN works ON works.id=work WHERE owner=? ORDER BY rewards.created DESC,rewards.rowid DESC',
      )
      .all(this.owner);
    return { items, ledger, balance: ledger.reduce((n, r) => n + Number(r.amount), 0) };
  }
  get(id: string) {
    const row = this.db.prepare('SELECT * FROM works WHERE id=?').get(id) as Entry | undefined;
    if (!row || !this.visible(row)) throw new HubError(404, '分享不存在或不可见。');
    return row;
  }
  submit(input: Submission, model: Buffer, video: Buffer | null, cases?: boolean[]) {
    const check = checkFor(input.task);
    if (cases && (!check || check.protocol === 'football-v1' || !validCases(cases, check)))
      throw new HubError(422, '仿真结果无效。');
    const existing = this.db.prepare('SELECT * FROM works WHERE sha256=?').get(input.sha256) as
      Entry | undefined;
    if (existing) {
      if (existing.owner !== this.owner || existing.status === 'withdrawn')
        throw new HubError(409, '相同模型已经登记，不能重复投稿。');
      if (existing.status !== 'rejected') {
        if (
          Boolean(cases) === Boolean(this.evaluation(existing)?.cases) &&
          (Object.keys(input) as (keyof Submission)[]).every((key) => input[key] === existing[key])
        )
          return this.project(existing);
        throw new HubError(409, '已提交过此模型，请查看我的分享。');
      }
    }
    const count = this.db
      .prepare('SELECT count(*) AS n, sum(owner=?) AS mine FROM works')
      .get(this.owner)!;
    if (!existing && (Number(count.n) >= 2000 || Number(count.mine) >= 50))
      throw new HubError(409, '投稿数量已达到上限，请联系管理员。');
    // A stale review of the rejected file must never approve its replacement.
    const id = randomUUID();
    if (existing)
      this.db.prepare("DELETE FROM works WHERE id=? AND status='rejected'").run(existing.id);
    this.db
      .prepare(
        `INSERT INTO works(id,owner,title,author,robot,task,description,sha256,size,videoType,videoHash,goals,fromRun,status,created)
 VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        id,
        this.owner,
        input.title,
        input.author,
        input.robot,
        input.task,
        input.description,
        input.sha256,
        model.length,
        input.videoType,
        input.videoHash,
        input.goals,
        input.fromRun,
        this.owner ? 'pending' : 'published',
        Date.now(),
      );
    if (check && cases)
      this.db
        .prepare('INSERT INTO motion_checks(id,protocol,cases) VALUES(?,?,?)')
        .run(id, check.protocol, JSON.stringify(cases));
    this.db.prepare('INSERT INTO files VALUES(?,?,?)').run(id, model, video);
    return this.project(this.get(id));
  }
  private points(id: string, kind: string, amount: number) {
    this.db.prepare('INSERT INTO rewards VALUES(?,?,?,?)').run(id, kind, amount, Date.now());
  }
  review(id: string, approve: boolean, reason: string) {
    const row = this.get(id);
    if (!this.account.reviewer || this.owner === row.owner)
      throw new HubError(403, '仅其他审核员可审核该投稿。');
    if (row.status !== 'pending') throw new HubError(409, '投稿已处理，请刷新。');
    this.db
      .prepare('UPDATE works SET status=?,reason=?,reviewer=?,reviewed=? WHERE id=?')
      .run(approve ? 'published' : 'rejected', reason, this.owner, Date.now(), id);
    if (approve) this.points(id, 'publish', 10);
    else this.db.prepare('DELETE FROM files WHERE id=?').run(id);
  }
  withdraw(id: string) {
    const row = this.get(id);
    if (this.owner !== row.owner) throw new HubError(403, '只有作者能撤回。');
    if (row.status === 'withdrawn') return;
    const total = Number(
      this.db.prepare('SELECT sum(amount) AS total FROM rewards WHERE work=?').get(id)?.total,
    );
    if (total) this.points(id, 'withdraw', -total);
    this.db.prepare("UPDATE works SET status='withdrawn' WHERE id=?").run(id);
    this.db.prepare('DELETE FROM files WHERE id=?').run(id);
  }
  reproduction(id: string) {
    const row = this.get(id);
    if (!this.project(row).canReproduce)
      throw new HubError(409, '需要其他账号复测已发布、达标且未获复现奖励的模型。');
    return row;
  }
  confirm(id: string, sha256: string, goals: number, cases?: boolean[]) {
    const row = this.reproduction(id);
    const check = this.evaluation(row);
    if (
      !check ||
      row.sha256 !== sha256 ||
      !qualifies(goals, check) ||
      (check.cases && (!validCases(cases, check) || cases.filter(Boolean).length !== goals))
    )
      throw new HubError(409, '复测未通过。');
    if (check.cases)
      this.db
        .prepare('UPDATE motion_checks SET repeated=? WHERE id=?')
        .run(JSON.stringify(cases), id);
    this.db
      .prepare('UPDATE works SET reproducer=?,reproduced=? WHERE id=?')
      .run(this.owner, goals, id);
    this.points(id, 'reproduce', 30);
  }
  file(id: string, kind: 'model' | 'video') {
    const row = this.get(id);
    const value = this.db
      .prepare(
        kind === 'model'
          ? 'SELECT model AS data FROM files WHERE id=?'
          : 'SELECT video AS data FROM files WHERE id=?',
      )
      .get(id)?.data;
    if (!(value instanceof Uint8Array)) throw new HubError(404, '该文件已移除或不可用。');
    const bytes = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
    if (digest(bytes) !== (kind === 'model' ? row.sha256 : row.videoHash))
      throw new HubError(503, '文件摘要不匹配，已停止下载。');
    return { row, bytes };
  }
}
