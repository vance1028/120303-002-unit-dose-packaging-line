import { createServer } from 'node:http';
import { LedgerError, STREAMS } from './facts.mjs';
import { Workstation } from './workstation.mjs';
import { isObject } from './facts.mjs';

const MAX_BODY = 1 << 20;

function json(response, status, body) {
  const text = JSON.stringify(body);
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
    'cache-control': 'no-store',
  });
  response.end(text);
}

async function readJson(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_BODY) throw new LedgerError('请求体过大', 'body-too-large', 413);
    chunks.push(chunk);
  }
  if (!size) return null;
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new LedgerError('请求体不是有效 JSON', 'invalid-json', 400);
  }
}

/**
 * 本地 HTTP 接口。设备终端仍走各自的 TCP 通讯协议（src/terminals.mjs），
 * 这里给班长表单、下游收卷站和查询工具使用。
 *
 *   GET  /health
 *   GET  /state?label=&roll=&carton=
 *   GET  /labels/:label
 *   GET  /labels/:label/proof
 *   GET  /cartons/:id
 *   GET  /slots
 *   GET  /events?since=
 *   POST /streams/:stream      设备来件 { record } 或 { records: [] }
 *   POST /commands             班长办理 { type, ... }
 *   POST /commands/:type       同上
 *   POST /cartons/:id/receipt  收卷站接收回执
 */
export function createWorkstationServer(workstation, options = {}) {
  const server = createServer(async (request, response) => {
    try {
      const url = new URL(request.url, 'http://127.0.0.1');
      const path = url.pathname.replace(/\/+$/, '') || '/';
      const method = request.method;

      if (method === 'GET' && path === '/health') {
        json(response, 200, { ok: true, version: workstation.version });
        return;
      }

      // 终端直接向工位推送一条来件，body 即记录本身；与 /streams/:stream 等价。
      if (method === 'POST' && path === '/ingest') {
        const body = await readJson(request);
        if (!body || typeof body.stream !== 'string' || !isObject(body.record)) {
          throw new LedgerError('请提供 stream 与 record', 'invalid-body', 400);
        }
        const outcome = workstation.ingest(body.stream, body.record);
        json(response, outcome.duplicate ? 200 : 201, {
          duplicate: outcome.duplicate, factId: outcome.fact.id, seq: outcome.fact.seq,
          released: outcome.released, version: outcome.version,
        });
        return;
      }

      if (method === 'GET' && path === '/state') {
        const state = workstation.snapshot();
        const label = url.searchParams.get('label');
        const roll = url.searchParams.get('roll');
        const carton = url.searchParams.get('carton');
        let results = state.results;
        if (label) results = results.filter(item => item.label === label);
        if (roll) results = results.filter(item => item.roll === roll);
        if (carton) results = results.filter(item =>
          item.cartons.some(itemCarton => itemCarton.carton === carton));
        json(response, 200, {
          version: workstation.version,
          boundaries: state.boundaries,
          hazards: [...state.staleHazards, ...state.resetRanges],
          slots: state.slots,
          cartons: [...state.cartons.values()],
          results: results.map(item => ({
            label: item.label, roll: item.roll, slot: item.slot, batch: item.batch,
            state: item.state, disposition: item.disposition, reasons: item.reasons,
            firstRelease: item.firstRelease, cartons: item.cartons,
          })),
        });
        return;
      }

      if (method === 'GET' && path === '/slots') {
        json(response, 200, { version: workstation.version, slots: workstation.snapshot().slots });
        return;
      }

      const labelMatch = path.match(/^\/labels\/([^/]+)(\/proof)?$/);
      if (method === 'GET' && labelMatch) {
        let label;
      try {
        label = decodeURIComponent(labelMatch[1]);
      } catch {
        throw new LedgerError('标签含无效百分号编码', 'invalid-label', 400);
      }
        const view = workstation.label(label);
        json(response, 200, labelMatch[2] ? view.proof : view);
        return;
      }

      const cartonMatch = path.match(/^\/cartons\/([^/]+)(\/receipt)?$/);
      if (cartonMatch) {
        let id;
        try {
          id = decodeURIComponent(cartonMatch[1]);
        } catch {
          throw new LedgerError('箱号含无效百分号编码', 'invalid-carton', 400);
        }
        if (method === 'GET' && !cartonMatch[2]) {
          json(response, 200, workstation.carton(id));
          return;
        }
        if (method === 'POST' && cartonMatch[2]) {
          const body = await readJson(request);
          if (!body || typeof body !== 'object') {
            throw new LedgerError('回执须为 JSON 对象', 'invalid-body', 400);
          }
          const recordId = body.id ?? `receipt-${id}-${Date.now().toString(36)}`;
          const outcome = workstation.receipt(recordId, { ...body, carton: id });
          json(response, outcome.duplicate ? 200 : 201, {
            duplicate: outcome.duplicate,
            carton: workstation.carton(id),
            version: outcome.version,
          });
          return;
        }
      }

      const streamMatch = path.match(/^\/streams\/([^/]+)$/);
      if (method === 'POST' && streamMatch) {
        let stream;
        try {
          stream = decodeURIComponent(streamMatch[1]);
        } catch {
          throw new LedgerError('流名含无效百分号编码', 'invalid-stream', 400);
        }
        if (!STREAMS.includes(stream)) {
          throw new LedgerError(`未知数据流 ${stream}`, 'unknown-stream', 404, { stream });
        }
        const body = await readJson(request);
        // 兼容 { stream, record } 的联调发送端、直接记录以及批量 records。
        const records = Array.isArray(body?.records) ? body.records
          : body && isObject(body.record) ? [body.record]
            : body && isObject(body) && !Array.isArray(body) ? [body] : null;
        if (!records) throw new LedgerError('请提供 record 或 records', 'invalid-body', 400);
        const accepted = [];
        for (const record of records) {
          const outcome = workstation.ingest(stream, record);
          accepted.push({
            duplicate: outcome.duplicate,
            factId: outcome.fact.id,
            seq: outcome.fact.seq,
            released: outcome.released,
          });
        }
        json(response, accepted.some(item => !item.duplicate) ? 201 : 200, {
          stream, accepted, version: workstation.version,
        });
        return;
      }

      if (method === 'POST' && (path === '/commands' || path.startsWith('/commands/'))) {
        const body = await readJson(request);
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          throw new LedgerError('命令须为 JSON 对象', 'invalid-command', 400);
        }
        if (path.startsWith('/commands/')) {
          const type = decodeURIComponent(path.slice('/commands/'.length));
          if (body.type && body.type !== type) {
            throw new LedgerError('路径与命令 type 不一致', 'invalid-command', 400);
          }
          body.type = type;
        }
        const outcome = workstation.command(body);
        json(response, outcome.duplicate ? 200 : 201, outcome);
        return;
      }

      if (method === 'GET' && path === '/events') {
        const since = Number(url.searchParams.get('since') ?? 0);
        if (!Number.isSafeInteger(since) || since < 0) {
          throw new LedgerError('since 须为非负整数', 'invalid-query', 400);
        }
        json(response, 200, {
          version: workstation.version,
          facts: workstation.ledger.since(since).map(fact => ({
            seq: fact.seq,
            stream: fact.stream,
            id: fact.id,
            record: fact.record,
            receivedAt: fact.receivedAt,
            source: fact.source,
          })),
        });
        return;
      }

      json(response, 404, { error: 'not-found' });
    } catch (error) {
      if (error instanceof LedgerError) {
        json(response, error.status, {
          error: error.code,
          message: error.message,
          ...(error.details === undefined ? {} : { details: error.details }),
        });
        return;
      }
      if (options.onError) options.onError(error);
      json(response, 500, { error: 'internal', message: '内部错误' });
    }
  });
  return server;
}

export async function startServer(workstation, { port = 0, host = '127.0.0.1' } = {}) {
  const server = createWorkstationServer(workstation);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      resolve();
    });
  });
  return server;
}
