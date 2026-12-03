import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import test from 'node:test';
import { packets, send } from '../tools/device-feed.mjs';

const file = new URL('../inputs.json', import.meta.url);
const input = JSON.parse(await readFile(file, 'utf8'));

const stream = "scan";

test('现场来件包含用于联调的字段关系', () => {
  const jobs = new Set(input.jobs.map(job => job.id));
  assert.ok(input.print.every(row => jobs.has(row.job)));
  const doubleLabels = input.scan.filter(row => row.label === 'LBL-09');
  assert.equal(new Set(doubleLabels.map(row => row.run)).size, 2);
  assert.ok(input.anchors.some(anchor => !input.scan.some(row => row.run === anchor.run && row.tick === anchor.tick)));
  assert.ok(input.inspection.every(row => input.bins.some(bin => bin.roll === row.roll && bin.slot === row.slot && bin.path === 'isolate')));
  assert.ok(input.spoolWire.some(row=>row.kind==='buffered' && row.epoch==='e1') && input.spoolWire.some(row=>row.epoch==='e2'));
  assert.ok(input.cartonWire.findIndex(row=>row.kind==='send') < input.cartonWire.findIndex(row=>row.kind==='seen'));
});

test('消息保持资料顺序并原样送达本机接收端', async t => {
  const received = [];
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    received.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    response.writeHead(204).end();
  });
  t.after(() => new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  await send(file, stream, 'http://127.0.0.1:' + server.address().port + '/packets');
  assert.deepEqual(received, input[stream].map(record => ({ stream, record })));
});

test('未公布的数据流会给出错误', async () => {
  await assert.rejects(packets(file, 'toString'), /对象数组/);
});
