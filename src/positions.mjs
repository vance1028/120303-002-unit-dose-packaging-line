/**
 * 位置与走带推断。
 *
 * 规则来源：
 * - 扫码只在同一 run 的同一连续段内，借助锚点 (tick -> 卷/槽位) 才能定位。
 * - 控制器重启可能把计数清零；重启前后的 tick 不能直接比较，必须重新锚定。
 * - 换批按卷上的物理位置切段；落在段内的包才属于该工单。
 * - 印字头取消后，取消点至收卷/对齐点之间的带子仍可能带旧标签。
 */

export function buildRunIndex(facts) {
  const anchorsByRun = new Map();
  const resetsByRun = new Map();

  const add = (map, key, value) => {
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(value);
  };

  for (const fact of facts) {
    if (fact.stream === 'anchors') {
      const record = fact.record;
      add(anchorsByRun, record.run, { ...record, seq: fact.seq });
    } else if (fact.stream === 'powerWire' || fact.stream === 'controllerWire') {
      const record = fact.record;
      if (record.run && ['reset', 'restart', 'power-loss', 'uncertain'].includes(record.kind)) {
        add(resetsByRun, record.run, { ...record, seq: fact.seq, stream: fact.stream });
      }
    }
  }
  for (const list of anchorsByRun.values()) list.sort((a, b) => a.seq - b.seq);
  for (const list of resetsByRun.values()) list.sort((a, b) => a.seq - b.seq);
  return { anchorsByRun, resetsByRun };
}

/** 一条来件属于该 run 的第几个走带段（以到达顺序划分）。 */
export function segmentOf(index, run, seq) {
  const resets = index.resetsByRun.get(run) ?? [];
  let segment = 0;
  for (const reset of resets) {
    if (reset.seq <= seq) segment += 1;
  }
  return segment;
}

/**
 * 把一次扫码解析为物理位置。
 * 返回 resolved / ambiguous / unplaced 三种结果，绝不把模糊位置四舍五入到某一槽位。
 */
export function resolveScanPosition(index, scan) {
  const all = index.anchorsByRun.get(scan.run) ?? [];
  if (all.length === 0) {
    return { status: 'unplaced', reason: 'no-anchor', run: scan.run, tick: scan.tick };
  }
  const segment = segmentOf(index, scan.run, scan.seq);
  const anchors = all.filter(anchor => segmentOf(index, scan.run, anchor.seq) === segment);
  if (anchors.length === 0) {
    return {
      status: 'unplaced',
      reason: 'segment-without-anchor',
      run: scan.run,
      tick: scan.tick,
      segment,
      hint: '该走带段发生在控制器重启之后且尚无锚点',
    };
  }
  const groups = new Map();
  for (const anchor of anchors) {
    const offset = anchor.from - anchor.tick;
    const slot = offset + scan.tick;
    if (slot < 0) continue;
    const key = `${anchor.roll}\u0000${offset}`;
    if (!groups.has(key)) {
      groups.set(key, { roll: anchor.roll, offset, slot, anchors: [] });
    }
    groups.get(key).anchors.push(anchor);
  }
  const candidates = [...groups.values()];
  if (candidates.length === 0) {
    return { status: 'unplaced', reason: 'negative-slot', run: scan.run, tick: scan.tick };
  }
  if (candidates.length === 1) {
    const only = candidates[0];
    return {
      status: 'resolved',
      roll: only.roll,
      slot: only.slot,
      run: scan.run,
      tick: scan.tick,
      segment,
      anchors: only.anchors,
    };
  }
  const rolls = new Set(candidates.map(candidate => candidate.roll));
  return {
    status: 'ambiguous',
    run: scan.run,
    tick: scan.tick,
    segment,
    rolls: [...rolls],
    candidates: candidates.map(candidate => ({
      roll: candidate.roll,
      slot: candidate.slot,
      anchors: candidate.anchors,
    })),
    range: {
      roll: rolls.size === 1 ? [...rolls][0] : null,
      from: Math.min(...candidates.map(candidate => candidate.slot)),
      to: Math.max(...candidates.map(candidate => candidate.slot)),
    },
    reason: 'multiple-calibrations',
  };
}

/** 按换批记录找出某卷槽位所属工单；没有覆盖该槽位的记录则批次未知。 */
export function batchAt(changesByRoll, roll, slot) {
  const changes = (changesByRoll.get(roll) ?? [])
    .filter(change => change.at <= slot)
    .sort((a, b) => a.at - b.at || a.seq - b.seq);
  if (changes.length === 0) return null;
  return changes[changes.length - 1];
}

/**
 * 印字头缓存/取消带来的旧标签风险段。
 * 仅对明确取消且尚未观察到下一次走带（对齐/收卷/新缓存）的区段生效。
 */
export function spoolHazards(facts, commands = []) {
  const byHead = new Map();
  for (const fact of facts) {
    if (fact.stream !== 'spoolWire') continue;
    const record = fact.record;
    const head = record.head ?? `head:${record.id}`;
    if (!byHead.has(head)) byHead.set(head, []);
    byHead.get(head).push({ ...record, seq: fact.seq });
  }
  const hazards = [];
  // 班长在设备未见“收卷/对齐”来件时补记的走带位置，也结束旧标签风险段。
  const manual = commands
    .filter(command => command.type === 'record-anchor' && command.roll)
    .map(command => ({
      kind: 'alignment', head: command.head ?? null, roll: command.roll,
      fromSlot: command.from, manual: true,
      at: Number.isFinite(command.at) ? command.at : command.seq, seq: command.seq,
    }));
  for (const [head, events] of byHead) {
    const manualEvents = manual.filter(item => !item.head || item.head === head || !byHead.has(item.head));
    events.sort((a, b) => (a.at ?? a.seq) - (b.at ?? b.seq) || a.seq - b.seq);
    for (const cancel of events.filter(event => event.kind === 'cancel')) {
      const buffered = [...events]
        .filter(event => event.kind === 'buffered' && event.epoch === cancel.epoch &&
          (event.at ?? event.seq) <= (cancel.at ?? cancel.seq))
        .pop();
      const from = cancel.fromSlot;
      if (from === undefined) continue;
      // 设备事件按设备时间比较；班长补记没有设备时间，只能按到达顺序比较。
      const isLater = event => event.manual
        ? event.seq > cancel.seq
        : (event.at ?? event.seq) > (cancel.at ?? cancel.seq);
      const later = [...events, ...manualEvents].filter(event =>
        isLater(event) &&
        (event.kind === 'alignment' || event.kind === 'retired'
          ? event.fromSlot !== undefined && event.fromSlot > from
          : event.fromSlot !== undefined ? event.fromSlot > from : event.roll === cancel.roll) &&
        (!event.head || event.head === cancel.head || event.head === head));
      const ends = later
        .filter(event => event.kind === 'retired' || event.kind === 'alignment')
        .map(event => event.fromSlot);
      let to = ends.length ? Math.min(...ends) : undefined;
      if (to === undefined) {
        const next = later.find(event =>
          event.kind === 'buffered' && (event.roll === undefined || event.roll === cancel.roll));
        if (next) to = next.fromSlot ?? undefined;
      }
      hazards.push({
        kind: 'stale-print-segment',
        head,
        epoch: cancel.epoch,
        job: buffered?.job ?? cancel.job ?? null,
        roll: cancel.roll ?? buffered?.roll ?? null,
        from,
        to: to ?? null,
        source: [cancel.id],
        reason: '取消前已装入的标签可能留在带子上，须等下一次走带或复验',
      });
    }
  }
  return hazards;
}

/** 断电/重启造成的计数不可信范围。 */
export function resetHazards(facts) {
  const hazards = [];
  for (const fact of facts) {
    if (fact.stream !== 'powerWire' && fact.stream !== 'controllerWire') continue;
    const record = fact.record;
    if (!['reset', 'restart', 'power-loss', 'uncertain'].includes(record.kind)) continue;
    if (!record.roll) continue;
    const lost = record.lostSlots ?? record.lost ?? 0;
    let from = record.fromSlot;
    let to = record.toSlot;
    if (from === undefined || from === null) continue;
    if (to === undefined || to === null) to = from + Math.max(lost, record.kind === 'uncertain' ? 1 : 0);
    if (to <= from) to = from + 1;
    hazards.push({
      kind: 'position-reset',
      roll: record.roll,
      from,
      to,
      run: record.run ?? null,
      source: [record.id],
      reason: '控制器重启后计数归零，通道内残余带子的槽位归属不能确定',
    });
  }
  return hazards;
}

export function hazardCovers(hazard, roll, slot) {
  return hazard.roll === roll && slot >= hazard.from && (hazard.to === null || slot < hazard.to);
}

export function describeRange(hazard) {
  return {
    roll: hazard.roll,
    from: hazard.from,
    to: hazard.to,
    reason: hazard.reason,
    kind: hazard.kind,
    sources: hazard.source ?? [],
  };
}
