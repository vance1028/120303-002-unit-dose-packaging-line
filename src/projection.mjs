import { isObject, isSlot, LedgerError, stableStringify } from './facts.mjs';

export const instanceKey = (roll, slot) => `${roll}\u0000${slot}`;


function addTo(map, key, value) {
  if (!map.has(key)) map.set(key, []);
  map.get(key).push(value);
}

/** 收集工单、换批、印字意图、复验、箱流与隔离范围，供实例判定使用。 */
export function collectContext(facts) {
  const jobs = new Map();
  const rollAssign = new Map();
  const changesByRoll = new Map();
  const prints = new Map();
  const reprints = [];
  const voids = new Map();
  const isolates = [];
  const inspections = [];
  const scanFacts = [];
  const binFacts = [];
  const cartonFacts = [];
  const releaseFacts = [];
  const commands = [];
  const rollSwaps = [];
  const implicitIsolates = [];

  for (const fact of facts) {
    const record = fact.record;
    switch (fact.stream) {
      case 'jobs':
        jobs.set(record.id, { ...record, factId: fact.id, seq: fact.seq });
        break;
      case 'changes': {
        const change = { ...record, seq: fact.seq, factId: fact.id, source: 'device' };
        addTo(changesByRoll, record.roll, change);
        break;
      }
      case 'print':
        addTo(prints, record.label, { ...record, seq: fact.seq, factId: fact.id });
        break;
      case 'scan':
        scanFacts.push({ ...record, seq: fact.seq, factId: fact.id });
        break;
      case 'bins':
        binFacts.push({ ...record, seq: fact.seq, factId: fact.id });
        break;
      case 'inspection':
        inspections.push({ ...record, seq: fact.seq, factId: fact.id });
        break;
      case 'cartonWire':
        cartonFacts.push({ ...record, seq: fact.seq, factId: fact.id });
        break;
      case 'command':
        commands.push({ ...record, seq: fact.seq, factId: fact.id });
        break;
      default:
        break;
    }
  }

  // 命令进入后与设备来件一样参与投影，但保留来源，便于证明链回溯。
  for (const command of commands) {
    switch (command.type) {
      case 'assign-job': {
        for (const job of command.jobs ?? (command.job ? [command.job] : [])) {
          jobs.set(job.id, { ...job, factId: command.factId, seq: command.seq, source: 'supervisor' });
        }
        if (command.roll && command.job) rollAssign.set(command.roll, { job: command.job, ...command });
        break;
      }
      case 'changeover': {
        addTo(changesByRoll, command.roll, {
          at: command.at,
          roll: command.roll,
          job: command.job,
          station: command.station,
          mode: command.mode,
          fromSlot: command.fromSlot,
          witness: command.witness,
          seq: command.seq,
          factId: command.factId,
          source: 'supervisor',
        });
        if (command.mode === 'isolate-remainder' && Number.isSafeInteger(command.fromSlot)) {
          implicitIsolates.push({
            kind: 'range',
            roll: command.roll,
            from: command.fromSlot,
            to: command.at - 1,
            command: { ...command, reason: '换批收尾：旧工单残余段明确作废' },
          });
        }
        break;
      }
      case 'roll-swap':
        rollSwaps.push(command);
        if (command.job) rollAssign.set(command.toRoll, { job: command.job, ...command });
        break;
      case 'record-bin':
        binFacts.push({
          run: command.run,
          tick: command.tick,
          path: command.path,
          roll: command.roll,
          slot: command.slot,
          seq: command.seq,
          factId: command.factId,
          source: 'supervisor',
        });
        break;
      case 'record-inspection':
        inspections.push({ ...command, seq: command.seq, factId: command.factId });
        break;
      case 'isolate':
        isolates.push(command);
        break;
      case 'release':
      case 'auto-release':
        releaseFacts.push(command);
        break;
      case 'reprint':
        reprints.push(command);
        break;
      case 'void-label':
        voids.set(command.label, command);
        break;
      default:
        break;
    }
  }

  for (const list of changesByRoll.values()) list.sort((a, b) => a.at - b.at || a.seq - b.seq);

  // 补打单会使被替代的旧印字意图失效；生效补打在新打印确认前不能当作已打印。
  const superseded = new Set();
  for (const list of prints.values()) {
    for (const print of list) {
      if (print.supersedes) superseded.add(print.supersedes);
    }
  }
  for (const reprint of reprints) {
    if (reprint.supersedes) superseded.add(reprint.supersedes);
  }
  const printIntents = new Map();
  for (const [label, list] of prints) {
    const intents = list.map(print => ({
      ...print,
      active: !superseded.has(print.id) && !superseded.has(label),
      supersededByReprint: reprints.find(reprint => reprint.supersedes === print.id) ?? null,
    }));
    printIntents.set(label, intents);
  }
  for (const reprint of reprints) {
    const lookups = [];
    if (reprint.supersedes) lookups.push(reprint.supersedes);
    lookups.push(reprint.label);
    const targets = [];
    for (const key of lookups) {
      for (const intents of printIntents.values()) {
        for (const intent of intents) if (intent.id === key) targets.push(intent);
      }
    }
    for (const target of targets) target.active = false;
    addTo(printIntents, reprint.label, {
      ...reprint,
      job: reprint.job,
      active: false,
      order: true,
      seq: reprint.seq,
      factId: reprint.factId,
    });
  }

  return {
    jobs,
    rollAssign,
    changesByRoll,
    printIntents,
    reprints,
    voids,
    isolates,
    inspections,
    scanFacts,
    binFacts,
    cartonFacts,
    releaseFacts,
    commands,
    rollSwaps,
    implicitIsolates,
  };
}

/** 一条印字意图是否仍可作为该标签/工单的打印证据。 */
export function effectivePrint(printIntents, label, job) {
  const intents = printIntents.get(label) ?? [];
  const printed = intents.filter(intent => !intent.order && intent.active &&
    (job === undefined || job === null || intent.job === job));
  if (printed.length) return { status: 'printed', intent: printed[printed.length - 1] };
  const ordered = intents.filter(intent => intent.order && !intent.active);
  if (ordered.length) return { status: 'reprint-ordered', order: ordered[ordered.length - 1] };
  if (intents.some(intent => !intent.active)) return { status: 'superseded' };
  return { status: 'none' };
}
