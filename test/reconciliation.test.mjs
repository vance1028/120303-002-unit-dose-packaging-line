import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createServer as createTcpServer } from 'node:net';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { Workstation } from '../src/workstation.mjs';
import { Ledger } from '../src/ledger.mjs';
import { startServer } from '../src/http.mjs';
import { TerminalPoller, pollTerminal } from '../src/terminals.mjs';
import { buildState } from '../src/state.mjs';
import { normalizeFact } from '../src/facts.mjs';

const input = JSON.parse(await readFile(new URL('../inputs.json', import.meta.url), 'utf8'));

const STREAM_ORDER = ['jobs', 'print', 'scan', 'anchors', 'bins', 'inspection', 'changes',
  'spoolWire', 'cartonWire', 'powerWire', 'controllerWire'];

async function fed(records = input, order = STREAM_ORDER) {
  const workstation = await Workstation.open(null);
  for (const stream of order) {
    for (const record of records[stream] ?? []) workstation.ingest(stream, record);
  }
  return workstation;
}

function instance(workstation, label, roll, slot) {
  return workstation.snapshot().results.find(item =>
    item.label === label &&
    (roll === undefined || item.roll === roll) &&
    (slot === undefined || item.slot === slot));
}

test('样本资料：通过位放行，换批后的标签不会继承旧批，销毁标签不再可用', async () => {
  const workstation = await fed();
  assert.equal(instance(workstation, 'LBL-08').state, 'released');
  assert.equal(instance(workstation, 'LBL-08').batch.job, 'job-5');
  assert.equal(instance(workstation, 'LBL-10').state, 'released');
  assert.equal(instance(workstation, 'LBL-10').batch.job, 'job-6');
  assert.equal(instance(workstation, 'LBL-10', 'r7', 415).batch.lot, 'LB');
  const nine = workstation.label('LBL-09');
  assert.equal(nine.usable, false);
  assert.equal(nine.state, 'retired');
  assert.ok(nine.instances.every(item => item.state === 'retired'));
});

test('首次放行证据被冻结：之后才到的冲突把状态改为召回，但保留原证据', async () => {
  const workstation = await fed();
  const before = workstation.label('LBL-08');
  const first = before.firstRelease;
  assert.ok(first, '首次放行须留档');
  assert.equal(before.instances[0].cartons[0].location, 'shipped');

  // 迟到复验：同标签在另一槽位仍可能存在 => 下游隔离，不抹掉首次证据。
  workstation.ingest('scan', { run: 's2', tick: 3, label: 'LBL-08' });
  const after = workstation.label('LBL-08');
  assert.deepEqual(after.firstRelease, first);
  assert.equal(after.usable, false);
  const shipped = after.instances.find(item => item.slot === 412);
  assert.equal(shipped.recall.required, true);
  assert.deepEqual(shipped.recall.firstEvidence, first.evidence);
  assert.ok(['recall', 'downstream-isolate'].includes(after.instances[0].state));
  assert.ok(after.instances[0].blockers.some(item => item.code === 'duplicate-label'));
});

test('无法判定的走带边界隔离可能受影响的实体范围，其余连续包装仍放行', async () => {
  const data = structuredClone(input);
  // 本卷存在两条互相矛盾的标定：r7/414 与 r7/416 都能解释同一读数，边界不清。
  data.anchors.push({ run: 's2', tick: 2, roll: 'r7', from: 414 });
  const workstation = await fed(data, STREAM_ORDER.filter(stream => stream !== 'cartonWire'));
  const state = workstation.snapshot();
  const boundary = state.boundaries.find(item => item.kind === 'position-boundary');
  assert.ok(boundary);
  // 可能受影响的实体范围覆盖候选槽位。
  const spans = state.boundaries.filter(item => item.kind === 'position-boundary');
  assert.ok(spans.some(item => item.range.from <= 414 && item.range.to >= 415));
  // 有完整证据且不经过边界的包装继续放行。
  const eight = state.results.find(item => item.label === 'LBL-08');
  assert.equal(eight.state, 'released');
  // LBL-10 落在受影响范围，进入隔离；LBL-08 仍在首次放行后保持可用。
  const ten = state.results.find(item => item.label === 'LBL-10');
  assert.notEqual(ten.state, 'released');
  assert.equal(ten.disposition, 'isolate');
  assert.equal(workstation.label('LBL-08').usable, true);
});

test('边界后补的逐槽复验只解除对应槽位，不解除同段其他实体', async () => {
  const workstation = await fed();
  workstation.ingest('anchors', { run: 's2', tick: 2, roll: 'r7', from: 414 });
  assert.equal(instance(workstation, 'LBL-10', 'r7', 415).state, 'recall');
  workstation.ingest('inspection', {
    roll: 'r7', slot: 415, label: 'LBL-10', witness: 'W-1', action: 'sealed',
  });
  assert.equal(instance(workstation, 'LBL-10', 'r7', 415).state, 'released');
  // 412 没有落在边界内，保持原状态；若将来落入边界，也必须有本槽复验才解除。
  assert.equal(instance(workstation, 'LBL-08').state, 'released');
});

test('收到后一条正确扫码不能抹去前一处归属冲突', async () => {
  const workstation = await fed();
  // 先制造双实体冲突，再补一条“正确”扫码；冲突必须保留。
  workstation.ingest('scan', { run: 's2', tick: 3, label: 'LBL-10' });
  assert.ok(workstation.label('LBL-10').instances
    .some(item => item.blockers.some(blocker => blocker.code === 'duplicate-label')));
  workstation.ingest('scan', { run: 's2', tick: 2, label: 'LBL-10' });
  assert.ok(workstation.label('LBL-10').instances
    .some(item => item.blockers.some(blocker => blocker.code === 'duplicate-label')));
  assert.equal(workstation.label('LBL-10').usable, false);
});

test('无批次证据的槽位不能借同批标签的印字意图获得批次证明', async () => {
  const data = structuredClone(input);
  data.changes = [{ at: 1, station: 'line-2', roll: 'r8', job: 'job-6' }];
  const workstation = await fed(data, STREAM_ORDER.filter(stream => stream !== 'cartonWire'));
  const ten = instance(workstation, 'LBL-10');
  assert.equal(ten.batch, null);
  assert.ok(ten.blockers.some(item => item.code === 'batch-unknown'));
  assert.notEqual(ten.state, 'released');
});

test('电源恢复后计数归零：未走完的带子作为位置边界隔离，不影响已锚定段', async () => {
  const data = structuredClone(input);
  data.powerWire = [{
    id: 'pw-1', kind: 'reset', run: 's2', roll: 'r7', fromSlot: 415, toSlot: 417,
  }];
  const workstation = await fed(data);
  const state = workstation.snapshot();
  assert.ok(state.resetRanges.some(hazard => hazard.roll === 'r7' && hazard.from === 415));
  // 415 在断电不确定段内，没有逐槽复验就不能继续放行。
  const ten = state.results.find(item => item.label === 'LBL-10' && item.slot === 415);
  assert.ok(ten.blockers.some(item => item.code === 'position-reset'));
  assert.notEqual(ten.state, 'released');
  // 412 在段外，放行不受影响。
  assert.equal(state.results.find(item => item.label === 'LBL-08').state, 'released');

  // 精确的逐槽复验可解除该槽位，不能顺带解除同段其他槽位。
  workstation.command({
    id: 'ins-1', type: 'record-inspection', roll: 'r7', slot: 415, label: 'LBL-10',
    witness: 'W-9', action: 'sealed',
  });
  const after = workstation.snapshot();
  assert.equal(after.results.find(item => item.label === 'LBL-10' && item.slot === 415).state,
    'released');
});

test('取消打印后已装入的标签段不能当作已清空，须复验才解除', async () => {
  const workstation = await fed();
  const nine413 = instance(workstation, 'LBL-09', 'r7', 413);
  assert.ok(nine413.blockers.some(item => item.code === 'stale-print-segment'));
  // 该槽位已有 destroyed 复验，因此最终是 retired；另建一个只有风险段、没有复验的样本。
  const data = structuredClone(input);
  data.inspection = [];
  const other = await fed(data);
  const risk = instance(other, 'LBL-09', 'r7', 413);
  assert.equal(risk.state, 'quarantine');
  assert.ok(risk.blockers.some(item => item.code === 'stale-print-segment'));
});

test('补打：允许处理有把握的空位，已分配给未知实体的标签不能重复使用', async () => {
  const workstation = await fed();
  const slots = workstation.snapshot().slots;
  assert.ok(slots.some(item => item.roll === 'r7' && item.slot === 416));
  const outcome = workstation.command({
    id: 'rp-1', type: 'reprint', job: 'job-5', label: 'LBL-11', roll: 'r7', slot: 416,
  });
  assert.equal(outcome.duplicate, false);

  // 412 已分配给 LBL-08，不能补打。
  assert.throws(() => workstation.command({
    id: 'rp-2', type: 'reprint', job: 'job-5', label: 'LBL-12', roll: 'r7', slot: 412,
  }), error => error.code === 'slot-occupied');

  // LBL-09 迟到扫描后仍对应未查明的实体，不能重新分配。
  workstation.ingest('scan', { run: 's2', tick: 3, label: 'LBL-09' });
  assert.throws(() => workstation.command({
    id: 'rp-3', type: 'reprint', job: 'job-6', label: 'LBL-09',
  }), error => error.code === 'label-in-use');
});

test('补打单生效后，旧印字结果不再代表同一打印意图', async () => {
  const workstation = await fed();
  // LBL-08 已分配给在途实体，不能复用；补打使用新的流通标签并替代旧印字意图。
  workstation.command({
    id: 'rp-9', type: 'reprint', job: 'job-5', label: 'LBL-20', supersedes: 'p1',
  });
  const twenty = workstation.label('LBL-20');
  assert.equal(twenty.usable, false);
  const p1 = workstation.ledger.getById('print', 'p1');
  assert.ok(p1);
  // 原标签的印字意图被替代后，其证据链中已无有效印字记录。
  const eight = instance(workstation, 'LBL-08');
  assert.ok(eight.blockers.some(item => item.code === 'print-superseded'));

  // 生效的补打单本身在新打印确认前不是打印证据。
  assert.equal(twenty.instances[0].printStatus, 'reprint-ordered');
  workstation.ingest('print', { id: 'p-20', job: 'job-5', label: 'LBL-20' });
  // LBL-20 尚无扫码，仍不能在工位放行。
  assert.equal(workstation.label('LBL-20').usable, false);
});

test('换卷收尾两种方式：继续旧工单，或明确把残余段作废入隔离盒', async () => {
  const data = structuredClone(input);
  const continueOld = await fed(data, STREAM_ORDER.filter(stream => stream !== 'cartonWire'));
  continueOld.command({
    id: 'co-1', type: 'changeover', roll: 'r7', at: 416, job: 'job-6', fromJob: 'job-5',
    mode: 'continue-old',
  });
  assert.equal(instance(continueOld, 'LBL-10', 'r7', 415).batch.job, 'job-6');

  const isolate = await fed(data, STREAM_ORDER.filter(stream => stream !== 'cartonWire'));
  isolate.command({
    id: 'co-2', type: 'changeover', roll: 'r7', at: 417, job: 'job-6', fromJob: 'job-5',
    mode: 'isolate-remainder', fromSlot: 415, witness: 'W-77',
  });
  const ten = instance(isolate, 'LBL-10', 'r7', 415);
  assert.ok(ten.blockers.some(item => item.code === 'supervisor-isolate'));
  assert.notEqual(ten.state, 'released');
  assert.equal(ten.disposition, 'isolate');
});

test('隔离盒已确认处置后，迟到的旧扫描不能把标签重新当作有效', async () => {
  const workstation = await fed();
  assert.equal(workstation.label('LBL-09').usable, false);
  workstation.ingest('scan', { run: 's2', tick: 3, label: 'LBL-09' });
  const nine = workstation.label('LBL-09');
  assert.equal(nine.usable, false);
  assert.ok(nine.instances.some(item =>
    item.blockers.some(blocker => blocker.code === 'disposed-label-rescan')));
});

test('认定冲突时区分已封箱在厂、已出站、收卷站见证不存在', async () => {
  const data = structuredClone(input);
  const workstation = await fed(data);
  // box-Q 仍在厂内；box-P 已 send。制造冲突：LBL-08 多出一个实体。
  workstation.ingest('scan', { run: 's2', tick: 3, label: 'LBL-08' });
  const state = workstation.snapshot();
  const eight = state.results.filter(item => item.label === 'LBL-08');
  const shipped = eight.find(item => item.slot === 412);
  const inPlant = eight.find(item => item.slot === 416);
  assert.equal(shipped.state, 'downstream-isolate');
  assert.equal(inPlant.state, 'quarantine');
  assert.equal(inPlant.disposition, 'isolate');
  const nine = state.results.filter(item => item.label === 'LBL-09');
  assert.ok(nine.every(item => item.state === 'retired'));
  assert.equal(state.cartons.get('box-P').location, 'shipped');
  assert.equal(state.cartons.get('box-Q').location, 'sealed-in-plant');
});

test('收卷站按箱对账：需隔离实体、仍可领用标签与可补打空位分开列出', async () => {
  const workstation = await fed();
  const q = workstation.carton('box-Q');
  // box-Q 的箱内扫码指向已被见证销毁的标签：箱里实际有无法解释的实物。
  assert.equal(q.needsPhysicalIsolation.length, 0);
  assert.equal(q.unexplained.length, 1);
  assert.equal(q.claimable.length, 0);
  assert.ok(q.witnessedAbsent.some(item => item.slot === 413));
  assert.ok(q.reprintable.some(item => item.slot === 416));
  const p = workstation.carton('box-P');
  assert.ok(p.claimable.some(item => item.label === 'LBL-08'));
});

test('收卷站新增分箱与接收回执后更新去向，不依据总数', async () => {
  const workstation = await fed();
  workstation.ingest('cartonWire', { id: 'p-50', kind: 'cut', roll: 'r7', children: ['box-R'] });
  workstation.ingest('cartonWire', { id: 'p-51', kind: 'seen', carton: 'box-R', label: 'LBL-10' });
  const r = workstation.carton('box-R');
  assert.equal(r.location, 'sealed-in-plant');
  assert.ok(r.claimable.some(item => item.label === 'LBL-10'));
  workstation.ingest('cartonWire', { id: 'p-52', kind: 'receipt', carton: 'box-R', receivedBy: 'cab-3' });
  const after = workstation.carton('box-R');
  assert.equal(after.location, 'delivered');
  assert.equal(after.receivedBy, 'cab-3');
});

test('账本重放与重复投递得到同一判定', async () => {
  const first = await fed();
  const facts = first.ledger.facts;
  const replay = await Workstation.open(null);
  for (const fact of facts) {
    if (fact.stream === 'command') replay.ledger.appendCommand(fact.record);
    else replay.ledger.append(fact.stream, fact.record);
  }
  assert.deepEqual(
    replay.snapshot().results.map(item => [item.label, item.roll, item.slot, item.state]),
    first.snapshot().results.map(item => [item.label, item.roll, item.slot, item.state]),
  );

  const duplicate = first.ingest('scan', input.scan[0]);
  assert.equal(duplicate.duplicate, true);
  assert.equal(first.version, facts.length);
});

test('同一 id 异内容拒绝静默覆盖', async () => {
  const workstation = await fed();
  assert.throws(() => workstation.ingest('print', { id: 'p1', job: 'job-6', label: 'LBL-08' }),
    error => error.code === 'conflicting-fact');
});

test('HTTP 接口：来件、办理、标签可用性与批次证明', async t => {
  const workstation = await Workstation.open(null);
  const server = await startServer(workstation);
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;

  for (const stream of STREAM_ORDER) {
    const response = await fetch(`${base}/streams/${stream}`, {
      method: 'POST',
      body: JSON.stringify({ records: input[stream] ?? [] }),
    });
    assert.ok([200, 201].includes(response.status));
  }

  const label = await (await fetch(`${base}/labels/LBL-08`)).json();
  assert.equal(label.usable, true);
  assert.equal(label.instances[0].batch.job, 'job-5');
  assert.ok(label.firstRelease);

  const proof = await (await fetch(`${base}/labels/LBL-10/proof`)).json();
  assert.equal(proof.positions[0].batch.lot, 'LB');
  assert.ok(proof.positions[0].anchors.length > 0);

  const carton = await (await fetch(`${base}/cartons/box-Q`)).json();
  assert.equal(carton.location, 'sealed-in-plant');

  const command = await fetch(`${base}/commands`, {
    method: 'POST',
    body: JSON.stringify({ id: 'http-1', type: 'void-label', label: 'LBL-10',
      reason: '标签破损' }),
  });
  assert.equal(command.status, 201);
  const after = await (await fetch(`${base}/labels/LBL-10`)).json();
  assert.equal(after.usable, false);

  const missing = await fetch(`${base}/labels/NOPE`);
  assert.equal(missing.status, 404);
});

test('与现有终端协议联调：持续收新消息，不等待整表', async t => {
  const workstation = await Workstation.open(null);
  const records = {
    jobs: [], print: [], scan: [], anchors: [], bins: [], inspection: [], changes: [],
    spoolWire: [], cartonWire: [],
  };
  const peer = createTcpServer(socket => {
    const lines = createInterface({ input: socket });
    lines.on('line', line => {
      const request = JSON.parse(line);
      if (request.op === 'command') {
        socket.write(JSON.stringify({ kind: 'transport-ack', id: request.id }) + '\n');
        return;
      }
      const list = records[request.stream] ?? [];
      const end = Math.min(request.offset + request.limit, list.length);
      for (let index = request.offset; index < end; index++) {
        socket.write(JSON.stringify({
          kind: 'input', stream: request.stream, offset: index, record: list[index],
        }) + '\n');
      }
      socket.write(JSON.stringify({
        kind: 'end', next: end, complete: end === list.length,
      }) + '\n');
    });
  });
  peer.listen(0, '127.0.0.1');
  await once(peer, 'listening');
  t.after(() => new Promise(resolve => peer.close(resolve)));
  const port = peer.address().port;

  records.anchors = input.anchors;
  const page = await pollTerminal({ port, stream: 'anchors', offset: 0, limit: 2 });
  assert.equal(page.filter(frame => frame.kind === 'input').length, 2);
  assert.equal(page.at(-1).next, 2);

  const poller = new TerminalPoller(workstation, [
    { port, stream: 'scan' }, { port, stream: 'anchors' }, { port, stream: 'print' },
    { port, stream: 'changes' }, { port, stream: 'jobs' },
  ]);
  // 首轮：只有位置与工单，尚不能放行。
  records.anchors = input.anchors;
  records.jobs = input.jobs;
  records.print = input.print;
  records.changes = input.changes;
  records.scan = input.scan.slice(0, 1);
  await poller.tick();
  assert.equal(instance(workstation, 'LBL-08').state, 'released');

  // 新消息随后到达，无需重发旧消息。
  records.scan = input.scan.slice(0, 2);
  await poller.tick();
  assert.ok(instance(workstation, 'LBL-09'));
  records.scan = input.scan;
  records.bins = input.bins;
  records.inspection = input.inspection;
  records.spoolWire = input.spoolWire;
  records.cartonWire = input.cartonWire;
  await poller.tick();
  assert.equal(workstation.label('LBL-09').usable, false);
  // 仅轮询到的五个终端参与本次联调；未轮询的流不应凭空出现。
  const polled = ['jobs', 'print', 'scan', 'anchors', 'changes'];
  const inputCount = polled.reduce((sum, stream) => sum + input[stream].length, 0);
  const nonCommand = workstation.ledger.facts.filter(fact => fact.stream !== 'command');
  assert.equal(nonCommand.length, inputCount);
  assert.equal(nonCommand.filter(fact => fact.stream === 'scan').length, input.scan.length);
  assert.ok(workstation.version >= inputCount);
});

test('账本落盘后重开可继续办理', async t => {
  const file = new URL(`./tmp-${process.pid}-${Date.now()}.jsonl`, import.meta.url);
  t.after(async () => {
    const { rm } = await import('node:fs/promises');
    await rm(file, { force: true });
  });
  // 启动前清理上次异常退出留下的同名文件，避免读入旧事实。
  const { rm } = await import('node:fs/promises');
  await rm(file, { force: true });
  const workstation = await Workstation.open(file.pathname);
  for (const stream of STREAM_ORDER) {
    for (const record of input[stream] ?? []) workstation.ingest(stream, record);
  }
  await workstation.ledger.flush();
  const reopened = await Workstation.open(file.pathname);
  assert.equal(reopened.label('LBL-08').usable, true);
  assert.equal(reopened.version, workstation.version);
});

test('封签复验只补证据，不改写已确认销毁/不变的判定', async () => {
  const workstation = await fed();
  // LBL-09 的 413 已由 destroyed 确认；再补一条 sealed 不应让它重新可用。
  workstation.ingest('inspection', {
    roll: 'r7', slot: 413, label: 'LBL-09', witness: 'W-2', action: 'sealed',
  });
  const nine = workstation.label('LBL-09');
  assert.equal(nine.usable, false);
  const at413 = nine.instances.find(item => item.slot === 413);
  assert.equal(at413.state, 'retired');
});

test('走带定位存在分歧时，空白扫码不产生可补打空位', async () => {
  const data = structuredClone(input);
  // s2 增加第二个同卷锚点造成定位分歧：tick 3 的空白扫码也无法唯一归属。
  data.anchors.push({ run: 's2', tick: 2, roll: 'r7', from: 414 });
  const workstation = await fed(data);
  assert.equal(workstation.snapshot().slots.some(item => item.slot === 416), false);
  assert.throws(() => workstation.command({
    id: 'rp-x', type: 'reprint', job: 'job-5', label: 'LBL-30', roll: 'r7', slot: 416,
  }), error => error.code === 'slot-unproven');
});

test('同一 run 内无法定位的标签使该 run 的空白空位失去补打把握', async () => {
  const workstation = await Workstation.open(null);
  workstation.ingest('jobs', { id: 'j1', lot: 'LX', sku: 'M-17' });
  workstation.ingest('changes', { at: 1, roll: 'r1', job: 'j1' });
  workstation.ingest('anchors', { run: 's1', tick: 10, roll: 'r1', from: 10 });
  workstation.ingest('scan', { run: 's1', tick: 11, label: null });
  workstation.ingest('scan', { run: 's2', tick: 1, label: 'LBL-99' });
  const slot = workstation.snapshot().slots.find(item => item.roll === 'r1' && item.slot === 11);
  assert.ok(slot);
  // s2 的无法定位不应连累 s1；本段仍可补打。
  assert.equal(slot.confident, true);
  workstation.ingest('powerWire', { id: 'pw-x', kind: 'reset', run: 's1' });
  workstation.ingest('scan', { run: 's1', tick: 99, label: 'SAME-RUN-UNPLACED' });
  const after = workstation.snapshot().slots.find(item => item.roll === 'r1' && item.slot === 11);
  assert.equal(after.confident, false);
});

test('启动时接上已有账本、重复来件与迟到消息不会产生第二份判定', async t => {
  const file = new URL(`./tmp-${process.pid}-${Date.now()}.jsonl`, import.meta.url);
  const { rm } = await import('node:fs/promises');
  t.after(() => rm(file, { force: true }));
  await rm(file, { force: true });
  const first = await Workstation.open(file.pathname);
  for (const stream of STREAM_ORDER) {
    for (const record of input[stream] ?? []) first.ingest(stream, record);
  }
  await first.ledger.flush();
  const version = first.version;

  // 重启后继续从旧偏移收新消息，并且旧消息被重复投递。
  const reopened = await Workstation.open(file.pathname);
  assert.equal(reopened.version, version);
  const duplicate = reopened.ingest('scan', input.scan[0]);
  assert.equal(duplicate.duplicate, true);
  assert.equal(reopened.version, version);
  reopened.ingest('scan', { run: 's2', tick: 3, label: 'LBL-08' });
  assert.ok(reopened.version > version);
  assert.equal(reopened.label('LBL-08').usable, false);
  // 重开后的状态与未重启时对同一事实集合的判定一致。
  assert.equal(reopened.label('LBL-10').usable, true);
});
