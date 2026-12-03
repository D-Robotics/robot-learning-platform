/**
 * Minimal zero-dependency PostgreSQL v3 wire-protocol pool (`PostgresPoolLike`)
 * for local verification drills against a real PostgreSQL server without adding
 * runtime npm dependencies. Supports local trust auth, persistent TCP sockets,
 * simple queries, and extended parameterized ($1..$N) transactions.
 */
import net from 'node:net';

function encodeCString(text) {
  return Buffer.concat([Buffer.from(String(text), 'utf8'), Buffer.from([0])]);
}

function buildStartupMessage(user, database) {
  const params = Buffer.concat([
    encodeCString('user'),
    encodeCString(user),
    encodeCString('database'),
    encodeCString(database),
    encodeCString('client_encoding'),
    encodeCString('UTF8'),
    Buffer.from([0]),
  ]);
  const buf = Buffer.alloc(8 + params.length);
  buf.writeInt32BE(buf.length, 0);
  buf.writeInt32BE(196608, 4); // protocol 3.0
  params.copy(buf, 8);
  return buf;
}

function buildTypedMessage(typeByte, body) {
  const buf = Buffer.alloc(1 + 4 + body.length);
  buf[0] = typeByte.charCodeAt(0);
  buf.writeInt32BE(4 + body.length, 1);
  body.copy(buf, 5);
  return buf;
}

function buildExtendedQuery(sql, params) {
  // Parse (unnamed statement)
  const parseBody = Buffer.concat([
    encodeCString(''),
    encodeCString(sql),
    Buffer.from([0, 0]), // 0 explicit parameter type OIDs (server infers)
  ]);
  const parseMsg = buildTypedMessage('P', parseBody);

  // Bind (unnamed portal -> unnamed statement)
  const paramBuffers = [];
  const countBuf = Buffer.alloc(2);
  countBuf.writeInt16BE(params.length, 0);
  for (const raw of params) {
    if (raw === null || raw === undefined) {
      const lenBuf = Buffer.alloc(4);
      lenBuf.writeInt32BE(-1, 0);
      paramBuffers.push(lenBuf);
    } else {
      const text = typeof raw === 'string' ? raw : String(raw);
      const valBuf = Buffer.from(text, 'utf8');
      const lenBuf = Buffer.alloc(4);
      lenBuf.writeInt32BE(valBuf.length, 0);
      paramBuffers.push(lenBuf, valBuf);
    }
  }
  const bindBody = Buffer.concat([
    encodeCString(''),
    encodeCString(''),
    Buffer.from([0, 0]), // text format for all params
    countBuf,
    ...paramBuffers,
    Buffer.from([0, 0]), // text format for all result columns
  ]);
  const bindMsg = buildTypedMessage('B', bindBody);

  // Describe portal
  const descBody = Buffer.concat([Buffer.from('P'), encodeCString('')]);
  const descMsg = buildTypedMessage('D', descBody);

  // Execute (0 = unlimited rows)
  const execBody = Buffer.concat([encodeCString(''), Buffer.alloc(4)]);
  const execMsg = buildTypedMessage('E', execBody);

  // Sync
  const syncMsg = buildTypedMessage('S', Buffer.alloc(0));

  return Buffer.concat([parseMsg, bindMsg, descMsg, execMsg, syncMsg]);
}

function parseErrorFields(payload) {
  const fields = {};
  let offset = 0;
  while (offset < payload.length && payload[offset] !== 0) {
    const code = String.fromCharCode(payload[offset]);
    offset += 1;
    const end = payload.indexOf(0, offset);
    if (end < 0) break;
    fields[code] = payload.subarray(offset, end).toString('utf8');
    offset = end + 1;
  }
  return fields;
}

function parseRowDescription(payload) {
  const fieldCount = payload.readInt16BE(0);
  const cols = [];
  let offset = 2;
  for (let i = 0; i < fieldCount; i += 1) {
    const end = payload.indexOf(0, offset);
    const name = payload.subarray(offset, end).toString('utf8');
    offset = end + 1;
    // tableOid(4), colAttr(2), typeOid(4), typeSize(2), typeMod(4), format(2) = 18 bytes
    const typeOid = payload.readInt32BE(offset + 6);
    offset += 18;
    cols.push({ name, typeOid });
  }
  return cols;
}

function decodeColumnValue(rawText, typeOid) {
  if (rawText === null) return null;
  // 16=bool, 20/21/23=int, 114/3802=json/jsonb
  if (typeOid === 16) return rawText === 't';
  if (typeOid === 21 || typeOid === 23) return Number.parseInt(rawText, 10);
  if (typeOid === 114 || typeOid === 3802) {
    try {
      return JSON.parse(rawText);
    } catch {
      return rawText;
    }
  }
  return rawText;
}

function parseDataRow(payload, cols) {
  const colCount = payload.readInt16BE(0);
  const row = {};
  let offset = 2;
  for (let i = 0; i < colCount; i += 1) {
    const len = payload.readInt32BE(offset);
    offset += 4;
    if (len < 0) {
      row[cols[i]?.name ?? `col_${i}`] = null;
    } else {
      const text = payload.subarray(offset, offset + len).toString('utf8');
      offset += len;
      row[cols[i]?.name ?? `col_${i}`] = decodeColumnValue(text, cols[i]?.typeOid ?? 25);
    }
  }
  return row;
}

class PgWireConnection {
  constructor(socket) {
    this.socket = socket;
    this.buffer = Buffer.alloc(0);
    this.closed = false;
    this.waiter = null;

    socket.on('data', (chunk) => {
      this.buffer = Buffer.concat([this.buffer, chunk]);
      this.drainMessages();
    });
    socket.on('error', (error) => {
      this.closed = true;
      if (this.waiter) {
        const w = this.waiter;
        this.waiter = null;
        w.reject(error);
      }
    });
    socket.on('close', () => {
      this.closed = true;
      if (this.waiter) {
        const w = this.waiter;
        this.waiter = null;
        w.reject(new Error('PostgreSQL socket closed unexpectedly'));
      }
    });
  }

  drainMessages() {
    while (this.buffer.length >= 5) {
      const type = String.fromCharCode(this.buffer[0]);
      const length = this.buffer.readInt32BE(1);
      if (this.buffer.length < 1 + length) break;
      const payload = this.buffer.subarray(5, 1 + length);
      this.buffer = this.buffer.subarray(1 + length);
      this.handleMessage(type, payload);
    }
  }

  handleMessage(type, payload) {
    if (!this.waiter) return;
    const w = this.waiter;
    if (type === 'R') {
      const authCode = payload.readInt32BE(0);
      if (authCode !== 0) {
        this.waiter = null;
        w.reject(new Error(`Unsupported PostgreSQL auth code: ${authCode}`));
      }
      return;
    }
    if (type === 'T') {
      w.cols = parseRowDescription(payload);
      return;
    }
    if (type === 'D') {
      w.rows.push(parseDataRow(payload, w.cols));
      return;
    }
    if (type === 'C') {
      const tag = payload.subarray(0, payload.length - 1).toString('utf8');
      const parts = tag.split(' ');
      const maybeCount = Number(parts[parts.length - 1]);
      if (Number.isSafeInteger(maybeCount)) w.rowCount = maybeCount;
      return;
    }
    if (type === 'E') {
      const fields = parseErrorFields(payload);
      const err = new Error(fields.M || 'PostgreSQL error');
      err.code = fields.C;
      err.detail = fields.D;
      w.error = err;
      return;
    }
    if (type === 'Z') {
      this.waiter = null;
      if (w.error) w.reject(w.error);
      else w.resolve({ rows: w.rows, rowCount: w.rowCount ?? w.rows.length });
    }
  }

  sendAndWait(packet) {
    if (this.closed) return Promise.reject(new Error('PostgreSQL connection closed'));
    return new Promise((resolve, reject) => {
      this.waiter = { resolve, reject, cols: [], rows: [], rowCount: null, error: null };
      this.socket.write(packet);
    });
  }

  query(sql, params = []) {
    if (!params || params.length === 0) {
      const msg = buildTypedMessage('Q', encodeCString(sql));
      return this.sendAndWait(msg);
    }
    return this.sendAndWait(buildExtendedQuery(sql, params));
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    try {
      this.socket.end(buildTypedMessage('X', Buffer.alloc(0)));
    } catch {
      this.socket.destroy();
    }
  }
}

export function createPgWirePool({ host = '127.0.0.1', port, user, database }) {
  const openConns = new Set();

  async function openConnection() {
    const socket = await new Promise((resolve, reject) => {
      const s = net.createConnection({ host, port }, () => resolve(s));
      s.once('error', reject);
    });
    const conn = new PgWireConnection(socket);
    openConns.add(conn);
    await conn.sendAndWait(buildStartupMessage(user, database));
    return conn;
  }

  return {
    async connect() {
      const conn = await openConnection();
      let released = false;
      return {
        query: (sql, params) => conn.query(sql, params),
        release() {
          if (released) return;
          released = true;
          conn.close();
          openConns.delete(conn);
        },
      };
    },
    async end() {
      for (const conn of openConns) {
        conn.close();
      }
      openConns.clear();
    },
  };
}
