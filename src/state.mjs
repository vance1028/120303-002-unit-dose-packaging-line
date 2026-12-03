import { batchAt, buildRunIndex, resetHazards, resolveScanPosition, spoolHazards } from './positions.mjs';
import { collectContext, effectivePrint, instanceKey } from './projection.mjs';

const HARD_DESTRUCTION = new Set(['destroyed', 'absent']);
// 复验写明“实物在”“封签完好”只补证据，不解除位置边界或印字风险段。
const PRESENCE_ACTIONS = new Set(['sealed', 'present', 'verified']);
const PRESENCE = PRESENCE_ACTIONS;

function bySeq(a, b) {
  return a.seq - b.seq;
}

function pushBlocker(target, code, message, sources = []) {
  if (target.some(item => item.code === code)) {
    const existing = target.find(item => item.code === code);
    for (const source of sources) if (!existing.sources.includes(source)) existing.sources.push(source);
    return;
  }
  target.push({ code, message, sources: [...sources] });
}

/**
 * 从全部事实计算逐包投影。每次读取都重算，保证迟到消息、终端重连、
 * 重复投递都得到同一结论；首次放行的证据由账本中的 auto-release 事实固定。
 */
export function buildState(facts) {
  const context = collectContext(facts);
  const runIndex = buildRunIndex(facts);
  // 本工位只对该 run 中确有换批记录的卷作定位；其他卷是标定噪点。
  const runRolls = (run, anchorRolls = []) => {
    const rolls = new Set(anchorRolls.filter(roll => context.changesByRoll.has(roll)));
    if (!rolls.size) for (const roll of context.changesByRoll.keys()) rolls.add(roll);
    return rolls;
  };
  const staleHazards = spoolHazards(facts, context.commands);
  const resetRanges = resetHazards(facts);

  const scanResolutions = [];
  const boundaries = [];
  const instancesByLabel = new Map();
  const unlabeledPositions = new Map(); // position -> { roll, slot, bin, scans: [] }
  const occupied = new Set();
  const blankScans = [];
  const unresolvedClaims = new Map();

  const ensureLabel = label => {
    if (!instancesByLabel.has(label)) {
      instancesByLabel.set(label, {
        label,
        positions: new Map(),
        unplaced: [],
        cartons: new Map(),
        voided: context.voids.get(label) ?? null,
      });
    }
    return instancesByLabel.get(label);
  };

  const ensurePosition = (label, roll, slot, source) => {
    const entity = ensureLabel(label);
    const key = instanceKey(roll, slot);
    if (!entity.positions.has(key)) {
      entity.positions.set(key, { roll, slot, evidences: [], inspections: [], bins: [] });
    }
    const position = entity.positions.get(key);
    if (source) position.evidences.push(source);
    occupied.add(key);
    if (!unlabeledPositions.has(key)) unlabeledPositions.set(key, { roll, slot, scans: [], bins: [] });
    return position;
  };

  // 扫码：能定位的落到物理槽位；不能定位的全部进入边界，绝不强行归一。
  for (const scan of context.scanFacts.sort(bySeq)) {
    let resolution = resolveScanPosition(runIndex, scan);
    if (resolution.status === 'ambiguous') {
      const scope = runRolls(scan.run, resolution.candidates.map(candidate => candidate.roll));
      const candidates = resolution.candidates.filter(candidate => scope.has(candidate.roll));
      if (candidates.length === 1) {
        const only = candidates[0];
        resolution = {
          status: 'resolved', roll: only.roll, slot: only.slot, run: scan.run,
          tick: scan.tick, segment: resolution.segment, anchors: only.anchors,
          filteredFrom: resolution.rolls,
        };
      } else if (candidates.length > 1) {
        resolution = { ...resolution, candidates, rolls: [...new Set(candidates.map(item => item.roll))],
          range: { roll: null,
            from: Math.min(...candidates.map(item => item.slot)),
            to: Math.max(...candidates.map(item => item.slot)) } };
      }
    }
    scanResolutions.push({ scan, resolution });
    if (resolution.status === 'resolved') {
      const key = instanceKey(resolution.roll, resolution.slot);
      const bucket = unlabeledPositions.get(key) ??
        (unlabeledPositions.set(key, { roll: resolution.roll, slot: resolution.slot, scans: [], bins: [] }),
        unlabeledPositions.get(key));
      bucket.scans.push({ ...scan, resolution });
      if (scan.label) ensurePosition(scan.label, resolution.roll, resolution.slot, {
        kind: 'scan', factId: scan.factId, seq: scan.seq, run: scan.run, tick: scan.tick,
        anchors: resolution.anchors.map(anchor => ({
          run: anchor.run, tick: anchor.tick, roll: anchor.roll, from: anchor.from,
        })),
      });
    } else if (resolution.status === 'ambiguous') {
      boundaries.push({
        kind: 'position-boundary',
        label: scan.label,
        run: scan.run,
        tick: scan.tick,
        rolls: resolution.rolls,
        range: resolution.range,
        candidates: resolution.candidates,
        reason: resolution.reason,
        sources: [scan.factId],
      });
      if (scan.label) {
        const entity = ensureLabel(scan.label);
        entity.unplaced.push({
          reason: 'ambiguous-position',
          scan,
          resolution,
          sources: [scan.factId],
        });
        // 候选槽位整体保留，不能用于补打；但不凭猜测造出“实体”，
        // 已由其他证据落到范围内的实体在判定阶段统一加上边界阻断。
        for (const candidate of resolution.candidates) {
          occupied.add(instanceKey(candidate.roll, candidate.slot));
        }
      }
      // 可能受影响的实体范围：候选位置内已存在或之后出现的实体都暂停放行，
      // 不依赖消息到达顺序。实体判定阶段会按下方的边界范围再核对一次。
      const boundary = boundaries[boundaries.length - 1];
      boundary.scope = resolution.candidates.map(candidate => ({
        roll: candidate.roll, slot: candidate.slot,
      }));
    } else {
      boundaries.push({
        kind: 'run-boundary',
        label: scan.label,
        run: scan.run,
        tick: scan.tick,
        reason: resolution.reason,
        sources: [scan.factId],
      });
      if (scan.label) {
        ensureLabel(scan.label).unplaced.push({
          reason: resolution.reason,
          scan,
          resolution,
          sources: [scan.factId],
        });
        // 无法定位的标签使该 run 的所有空位证据都失去“有把握”的资格。
        if (!unresolvedClaims.has(scan.run)) unresolvedClaims.set(scan.run, []);
        unresolvedClaims.get(scan.run).push({ label: scan.label, tick: scan.tick,
          factId: scan.factId, reason: resolution.reason });
      }
    }
    if (!scan.label && resolution.status === 'resolved') {
      blankScans.push({
        kind: 'blank-scan',
        roll: resolution.roll,
        slot: resolution.slot,
        run: scan.run,
        tick: scan.tick,
        factId: scan.factId,
      });
    }
  }

  // 分流盒：位置证据与未知实体的占位。
  for (const bin of context.binFacts.sort(bySeq)) {
    const key = instanceKey(bin.roll, bin.slot);
    occupied.add(key);
    if (!unlabeledPositions.has(key)) {
      unlabeledPositions.set(key, { roll: bin.roll, slot: bin.slot, scans: [], bins: [] });
    }
    unlabeledPositions.get(key).bins.push(bin);
    for (const entity of instancesByLabel.values()) {
      const position = entity.positions.get(key);
      if (position) position.bins.push(bin);
    }
  }

  // 分箱流：只有分箱后的实际扫码才能把标签钉到某一箱。
  const cartons = new Map();
  for (const event of context.cartonFacts.sort(bySeq)) {
    if (event.kind === 'cut') {
      for (const child of event.children) {
        if (!cartons.has(child)) cartons.set(child, { id: child, cuts: [], sends: [], receipts: [], seen: new Set() });
        cartons.get(child).cuts.push(event);
      }
    } else if (event.kind === 'send') {
      if (!cartons.has(event.carton)) cartons.set(event.carton, { id: event.carton, cuts: [], sends: [], receipts: [], seen: new Set() });
      cartons.get(event.carton).sends.push(event);
    } else if (event.kind === 'receipt') {
      if (!cartons.has(event.carton)) cartons.set(event.carton, { id: event.carton, cuts: [], sends: [], receipts: [], seen: new Set() });
      cartons.get(event.carton).receipts.push(event);
    } else if (event.kind === 'seen') {
      if (!cartons.has(event.carton)) cartons.set(event.carton, { id: event.carton, cuts: [], sends: [], receipts: [], seen: new Set() });
      cartons.get(event.carton).seen.add(event.label);
      ensureLabel(event.label).cartons.set(event.carton, {
        carton: event.carton, seen: event, seq: event.seq, factId: event.factId,
      });
    }
  }
  const cartonHistory = new Map();
  for (const event of context.cartonFacts.sort(bySeq)) {
    if (!cartonHistory.has(event.carton ?? event.id)) cartonHistory.set(event.carton ?? event.id, []);
    cartonHistory.get(event.carton ?? event.id).push(event);
  }

  // 只出现印字意图、尚无扫码/落盒的标签也要进入投影，状态为待定而不是消失。
  for (const label of context.printIntents.keys()) ensureLabel(label);
  for (const label of context.voids.keys()) ensureLabel(label);
  for (const command of context.releaseFacts) if (command.label) ensureLabel(command.label);
  // 班长指定了补打槽位时，该槽位在设备扫码到达前就属于这张新标签。
  for (const command of context.reprints) {
    const entity = ensureLabel(command.label);
    if (command.roll !== undefined && command.slot !== undefined) {
      ensurePosition(command.label, command.roll, command.slot, {
        kind: 'reprint-order', factId: command.factId, seq: command.seq,
      });
    }
    void entity;
  }

  // 复验：位置证据或箱号证据。销毁/不在场解除实体本身，不解除同标签的其他实体。
  const inspectionsAt = new Map();
  const inspectionsByCarton = new Map();
  for (const inspection of context.inspections.sort(bySeq)) {
    if (inspection.roll !== undefined && inspection.slot !== undefined) {
      const key = instanceKey(inspection.roll, inspection.slot);
      if (!inspectionsAt.has(key)) inspectionsAt.set(key, []);
      inspectionsAt.get(key).push(inspection);
    } else if (inspection.carton) {
      if (!inspectionsByCarton.has(inspection.carton)) inspectionsByCarton.set(inspection.carton, []);
      inspectionsByCarton.get(inspection.carton).push(inspection);
    }
  }

  // 班长隔离范围。
  const isolateScopes = [...context.isolates, ...context.implicitIsolates].map(command => {
    if (command.label) return { kind: 'label', label: command.label, command };
    if (command.carton) return { kind: 'carton', carton: command.carton, command };
    return {
      kind: 'range',
      roll: command.roll,
      from: command.fromSlot ?? command.slot ?? 0,
      to: command.toSlot ?? command.slot ?? Number.MAX_SAFE_INTEGER,
      command,
    };
  });

  // 首次放行证据：账本里的 auto-release 事实。释放判定只依赖证据，不依赖该事实是否存在。
  const firstReleases = new Map();
  for (const command of context.releaseFacts.sort(bySeq)) {
    if (command.type !== 'auto-release' && command.type !== 'release') continue;
    const key = command.positionKey
      ? `${command.label}\u0000${command.positionKey}`
      : `${command.label}\u0000*`;
    if (!firstReleases.has(command.label)) firstReleases.set(command.label, []);
    firstReleases.get(command.label).push({ ...command, key });
  }

  // 边界/重启/旧印字风险段的解除证据，只按槽位本身计算。
  const resolvedAt = new Map();
  const addResolution = (roll, slot, code, inspection) => {
    const key = instanceKey(roll, slot);
    if (!resolvedAt.has(key)) resolvedAt.set(key, new Map());
    const codes = resolvedAt.get(key);
    if (!codes.has(code)) codes.set(code, []);
    codes.get(code).push(inspection);
  };
  for (const [key, inspections] of inspectionsAt) {
    const [inspectionRoll, inspectionSlotText] = key.split('\u0000');
    const inspectionSlot = Number(inspectionSlotText);
    const inBoundaryScope = boundaries.some(boundary => boundary.kind === 'position-boundary' &&
      boundary.scope?.some(candidate => candidate.roll === inspectionRoll &&
        candidate.slot === inspectionSlot));
    if (!unlabeledPositions.has(key) && !inBoundaryScope) continue;
    const [roll, slotText] = key.split('\u0000');
    const slot = Number(slotText);
    const presence = inspections.find(item => PRESENCE_ACTIONS.has(item.action));
    // 位置边界只能由“该槽位实物在”的复验解除；封签证据补在别的槽位不算。
    if (!presence) continue;
    for (const hazard of staleHazards.filter(h => h.roll === roll && slot >= h.from &&
      (h.to === null || slot < h.to))) addResolution(roll, slot, hazard.kind, presence);
    for (const hazard of resetRanges.filter(h => h.roll === roll && slot >= h.from && slot < h.to)) {
      addResolution(roll, slot, hazard.kind, presence);
    }
    // 同一标签在其他槽位重新锚定造成的边界，只解除本槽位。
    for (const boundary of boundaries.filter(item => item.kind === 'position-boundary')) {
      if (boundary.scope?.some(candidate => candidate.roll === roll && candidate.slot === slot)) {
        addResolution(roll, slot, 'uncertain-boundary', presence);
      }
    }
  }

  // 候选槽位是否对该标签的工单合理。槽位落在别的工单段内时，
  // 不应仅凭一次模糊读数把它当成该标签的第二只实物。
  const plausibleFor = (label, roll, slot) => {
    const change = batchAt(context.changesByRoll, roll, slot);
    if (!change) return true;
    const intents = context.printIntents.get(label) ?? [];
    const jobs = new Set(intents.filter(intent => !intent.order).map(intent => intent.job));
    return jobs.size === 0 || jobs.has(change.job);
  };

  // 无法定位的扫码仍可能对应实体：在其每个候选槽位为它保留“可能实体”，
  // 否则单个正确扫码会被误当成整张标签的唯一实物。
  for (const [label, entity] of instancesByLabel) {
    for (const item of entity.unplaced) {
      const scope = runRolls(item.scan.run,
        (item.resolution.candidates ?? []).map(candidate => candidate.roll));
      for (const candidate of item.resolution.candidates ?? []) {
        if (!scope.has(candidate.roll)) continue;
        if (!plausibleFor(label, candidate.roll, candidate.slot)) continue;
        const candidateKey = instanceKey(candidate.roll, candidate.slot);
        if (entity.positions.has(candidateKey)) continue;
        occupied.add(candidateKey);
        const position = ensurePosition(label, candidate.roll, candidate.slot, {
          kind: 'unplaced-claim', factId: item.sources[0], seq: item.scan.seq,
          run: item.scan.run, tick: item.scan.tick,
        });
        (position.claims ??= []).push(item);
      }
    }
  }

  const results = [];
  for (const entity of instancesByLabel.values()) {
    const batchFor = (roll, slot) => batchAt(context.changesByRoll, roll, slot);
    const label = entity.label;
    const printInfo = effectivePrint(context.printIntents, label);
    const intents = context.printIntents.get(label) ?? [];
    const activeIntents = intents.filter(intent => !intent.order && intent.active);
    const entityVoid = entity.voided;

    for (const position of entity.positions.values()) {
      const key = instanceKey(position.roll, position.slot);
      const blockers = [];
      const notes = [];
      const change = batchFor(position.roll, position.slot);
      const batch = change
        ? { job: change.job, lot: context.jobs.get(change.job)?.lot ?? null, at: change.at,
            source: change.source ?? 'device', factId: change.factId }
        : null;
      const print = activeIntents.find(intent => !batch || intent.job === batch.job) ?? null;
      const matchingIntent = batch ? activeIntents.find(intent => intent.job === batch.job) : null;
      const anyIntent = activeIntents[0] ?? null;
      const printEvidence = print ?? anyIntent;
      const inspections = (inspectionsAt.get(key) ?? []).filter(item =>
        !item.label || item.label === label);
      const cartonInspections = [...entity.cartons.keys()]
        .flatMap(carton => (inspectionsByCarton.get(carton) ?? []).filter(item =>
          !item.label || item.label === label));
      const allInspections = [...inspections, ...cartonInspections].sort(bySeq);
      const destroyed = allInspections.find(item => HARD_DESTRUCTION.has(item.action)) ?? null;
      const presence = allInspections.find(item => PRESENCE.has(item.action)) ?? null;
      // 只要有一条复验明确写了该标签已被销毁/不在场，标签本身即视为已终结。
      // 之后迟到的旧扫描不能把它重新变回可放行标签，只能进入冲突核查。
      const disposedLabel = context.inspections.some(item =>
        item.label === label && HARD_DESTRUCTION.has(item.action));

      // 边界/异常段
      const inStale = staleHazards.filter(hazard => hazard.roll === position.roll &&
        position.slot >= hazard.from && (hazard.to === null || position.slot < hazard.to));
      const inReset = resetRanges.filter(hazard => hazard.roll === position.roll &&
        position.slot >= hazard.from && position.slot < hazard.to);
      const resolvedCodes = resolvedAt.get(key) ?? new Map();
      for (const hazard of [...inStale, ...inReset]) {
        if (!resolvedCodes.has(hazard.kind) && !presence) {
          pushBlocker(blockers, hazard.kind,
            hazard.kind === 'stale-print-segment'
              ? '取消时已装入的标签可能仍在这段带子上，须在本槽位补齐复验'
              : '控制器重启后计数不可信，这段带子的槽位归属未定',
            hazard.source ?? []);
        }
      }
      const boundaryHits = boundaries.filter(boundary =>
        boundary.scope?.some(candidate => candidate.roll === position.roll &&
          candidate.slot === position.slot));
      if (boundaryHits.length && !resolvedCodes.has('uncertain-boundary')) {
        pushBlocker(blockers, 'uncertain-boundary',
          '同一读数存在多个可解释的卷/槽位，可能受影响的实体须隔离核查',
          boundaryHits.flatMap(boundary => boundary.sources));
      }
      if (destroyed) {
        pushBlocker(blockers, 'destroyed', '复验确认该实体已销毁或不在场', [destroyed.factId]);
      } else if (disposedLabel) {
        pushBlocker(blockers, 'disposed-label-rescan',
          '该标签已由复验确认在隔离盒中处置，迟到的旧扫描不能重新赋给它流通资格',
          context.inspections.filter(item => item.label === label &&
            HARD_DESTRUCTION.has(item.action)).map(item => item.factId));
      }

      // 标签状态
      if (entityVoid) {
        pushBlocker(blockers, 'label-voided', '该流通标签已声明作废，查明去向前不得重复使用',
          [entityVoid.factId]);
      }
      if (!activeIntents.length) {
        const anyPrint = intents.some(intent => !intent.order);
        const ordered = intents.some(intent => intent.order);
        pushBlocker(blockers,
          anyPrint ? 'print-superseded' : ordered ? 'reprint-ordered' : 'no-print-intent',
          anyPrint
            ? '旧印字结果已被补打单替代，不能再当作同一打印意图'
            : ordered
              ? '该标签只有补打单，新的打印确认到达前不能当作已打印'
              : '没有该标签的印字意图记录');
      }
      if (batch && activeIntents.length && !matchingIntent) {
        pushBlocker(blockers, 'lot-mismatch',
          `该槽位属于工单 ${batch.job}，但标签的印字意图属于 ` +
          `${[...new Set(activeIntents.map(intent => intent.job))].join('、')}`,
          activeIntents.map(intent => intent.factId));
      }
      if (!batch) {
        pushBlocker(blockers, 'batch-unknown', '该槽位没有可覆盖的换批记录，不能给出批次证明',
          position.evidences.map(item => item.factId));
      }

      // 同标签的实体冲突：销毁只解除被销毁的那一只。
      const isHardDisposed = other => {
        const otherKey = instanceKey(other.roll, other.slot);
        const otherInspections = inspectionsAt.get(otherKey) ?? [];
        return otherInspections.some(item => HARD_DESTRUCTION.has(item.action) &&
          (!item.label || item.label === label));
      };
      const isReleased = other => (firstReleases.get(label) ?? []).some(item =>
        item.positionKey === instanceKey(other.roll, other.slot));
      const livingPositions = [...entity.positions.values()].filter(other =>
        isReleased(other) || !isHardDisposed(other));
      const lagKilled = [...entity.positions.values()].find(other => isHardDisposed(other));
      if (lagKilled && !isHardDisposed(position) && !isReleased(position) &&
          livingPositions.length === 1) {
        // 另一只已确认销毁，但迟到的本槽位扫码仍声称标签存在；不能静默继承该标签。
        pushBlocker(blockers, 'disposed-duplicate-scan',
          `标签 ${label} 已在 ${lagKilled.roll}/${lagKilled.slot} 被复验处置，` +
          '本槽位的迟到扫码只能进入隔离核查',
          lagKilled.evidences.map(item => item.factId));
      }
      if (livingPositions.length > 1) {
        pushBlocker(blockers, 'duplicate-label',
          `标签 ${label} 同时对应 ${livingPositions.length} 只可能的实物，须逐只查明`,
          livingPositions.flatMap(other => other.evidences.map(item => item.factId)));
      }
      // 本槽位可能是某个无法定位扫码的另一实体。只有本槽位自己的复验
      // 能把它从“未定位威胁”里排除；别的槽位的复验不解除这里。
      const unresolvedHere = (position.claims ?? []).filter(() => {
        const ownInspections = inspectionsAt.get(key) ?? [];
        return !ownInspections.some(inspection =>
          (PRESENCE.has(inspection.action) || HARD_DESTRUCTION.has(inspection.action)) &&
          (!inspection.label || inspection.label === label));
      });
      if (unresolvedHere.length) {
        pushBlocker(blockers, 'unplaced-claim',
          '该槽位可能是未能定位的扫码所对应的另一只实物，须逐槽复验',
          unresolvedHere.flatMap(item => item.sources));
      }
      // 完全无法落到候选槽位的扫码仍让整个标签不能放行。
      const trulyUnplaced = entity.unplaced.filter(item => item.reason !== 'ambiguous-position');
      if (trulyUnplaced.length) {
        pushBlocker(blockers, 'unplaced-claim',
          '该标签还有未能定位的扫码记录，可能对应另一只实物',
          trulyUnplaced.flatMap(item => item.sources));
      }

      // 分流盒与班长隔离
      if (position.bins.some(bin => bin.path === 'isolate')) {
        pushBlocker(blockers, 'binned-isolate', '分流器把该槽位送入隔离位',
          position.bins.filter(bin => bin.path === 'isolate').map(bin => bin.factId));
      }
      for (const scope of isolateScopes) {
        const hit = scope.kind === 'label' ? scope.label === label
          : scope.kind === 'carton' ? entity.cartons.has(scope.carton)
            : scope.roll === position.roll && position.slot >= scope.from && position.slot <= scope.to;
        if (hit) pushBlocker(blockers, 'supervisor-isolate', '班长已把该实体范围划入隔离',
          [scope.command.factId]);
      }

      // 箱内位置：确认死于隔离盒时解除；否则应给出箱状态。
      const cartonEntries = [...entity.cartons.values()].map(entry => {
        const history = cartons.get(entry.carton) ?? { sends: [], receipts: [], cuts: [] };
        const cut = history.cuts[0] ?? null;
        let location = 'sealed-in-plant';
        if (history.receipts.length) location = 'delivered';
        else if (history.sends.length) location = 'shipped';
        else if (cut) location = 'sealed-in-plant';
        return {
          carton: entry.carton,
          seen: entry.seen,
          location,
          destination: history.sends[0]?.destination ?? null,
          roll: cut?.roll ?? null,
        };
      });

      const replenishable = Boolean(print) || Boolean(presence) ||
        position.bins.some(bin => bin.path === 'pass');

      results.push({
        label,
        roll: position.roll,
        slot: position.slot,
        positionKey: key,
        batch,
        print: printEvidence
          ? { id: printEvidence.id, job: printEvidence.job, active: Boolean(print) }
          : null,
        printStatus: printInfo.status,
        cartons: cartonEntries,
        evidences: position.evidences.map(item => ({ ...item })),
        bins: position.bins.map(bin => ({ path: bin.path, run: bin.run, tick: bin.tick,
          factId: bin.factId })),
        inspections: allInspections.map(item => ({
          action: item.action, witness: item.witness, run: item.run,
          factId: item.factId, carton: item.carton ?? null,
        })),
        destroyed: Boolean(destroyed),
        presence: presence ? presence.action : null,
        blockers: blockers.map(item => ({ ...item })),
        releasedAt: null,
        firstRelease: null,
        replenishable,
      });
    }

    // 只在箱流中出现、或扫码无法定位的标签，作为“存在但位置未证”的实体保留。
    if (entity.positions.size === 0) {
      const blockers = [];
      if (entityVoid) pushBlocker(blockers, 'label-voided', '该流通标签已声明作废', [entityVoid.factId]);
      if (!activeIntents.length) {
        pushBlocker(blockers, 'no-print-intent', '没有可用的印字意图记录',
          intents.map(intent => intent.factId));
      }
      for (const item of entity.unplaced) {
        pushBlocker(blockers, 'unplaced-claim', '该标签的扫码无法定位到物理槽位', item.sources);
      }
      for (const scope of isolateScopes) {
        if (scope.kind === 'label' && scope.label === label) {
          pushBlocker(blockers, 'supervisor-isolate', '班长已把该标签划入隔离', [scope.command.factId]);
        }
        if (scope.kind === 'carton' && entity.cartons.has(scope.carton)) {
          pushBlocker(blockers, 'supervisor-isolate', '班长已把该箱划入隔离', [scope.command.factId]);
        }
      }
      const cartonEntries = [...entity.cartons.values()].map(entry => {
        const history = cartons.get(entry.carton) ?? { sends: [], receipts: [], cuts: [] };
        let location = 'sealed-in-plant';
        if (history.receipts.length) location = 'delivered';
        else if (history.sends.length) location = 'shipped';
        return {
          carton: entry.carton, seen: entry.seen, location,
          destination: history.sends[0]?.destination ?? null,
          roll: history.cuts[0]?.roll ?? null,
        };
      });
      if (!cartonEntries.length) {
        pushBlocker(blockers, 'no-physical-evidence', '没有可定位的实物或箱内扫码证据');
      } else if (!entity.unplaced.length) {
        pushBlocker(blockers, 'position-unproven', '只有箱内扫码，尚不能证明具体槽位与批次');
      }
      results.push({
        label,
        roll: null,
        slot: null,
        positionKey: null,
        batch: null,
        print: null,
        printStatus: printInfo.status,
        cartons: cartonEntries,
        evidences: entity.unplaced.flatMap(item => item.scan
          ? [{ kind: 'scan', factId: item.scan.factId, run: item.scan.run, tick: item.scan.tick }]
          : []),
        bins: [],
        inspections: [],
        destroyed: false,
        presence: null,
        blockers: blockers.map(item => ({ ...item })),
        releasedAt: null,
        firstRelease: null,
        replenishable: false,
      });
    }
  }

  for (const result of results) {
    const releases = firstReleases.get(result.label) ?? [];
    const own = result.positionKey
      ? releases.filter(item => item.positionKey === result.positionKey || item.positionKey === undefined)
      : releases;
    if (own.length) {
      const first = own[0];
      result.firstRelease = {
        at: first.at ?? null,
        seq: first.seq,
        factId: first.factId,
        evidence: first.evidence ?? null,
        witness: first.witness ?? null,
      };
      result.releasedAt = first.seq;
    }
    const destroyed = result.blockers.some(item => item.code === 'destroyed');
    const hard = result.blockers.filter(item =>
      !['print-superseded', 'print-unconfirmed', 'reprint-ordered', 'no-print-intent']
        .includes(item.code));
    const printReady = result.blockers.some(item => item.code === 'print-superseded' ||
      item.code === 'reprint-ordered' || item.code === 'no-print-intent' ||
      item.code === 'print-unconfirmed');
    result.autoReleaseEligible = hard.length === 0 && !printReady && !result.firstRelease &&
      result.printStatus === 'printed' && result.batch !== null &&
      result.roll !== null && result.slot !== null && Boolean(result.print?.active);
    if (destroyed) {
      result.state = 'retired';
      result.disposition = 'retired';
    } else if (result.firstRelease && hard.length) {
      const downstream = result.cartons.some(carton =>
        carton.location === 'shipped' || carton.location === 'delivered');
      result.state = downstream ? 'downstream-isolate' : 'recall';
      result.disposition = 'isolate';
      result.recall = {
        required: downstream,
        at: result.firstRelease.seq,
        firstEvidence: result.firstRelease.evidence,
        currentEvidence: {
          label: result.label, roll: result.roll, slot: result.slot,
          batch: result.batch, cartons: result.cartons, inspections: result.inspections,
        },
      };
    } else if (result.blockers.some(item => item.code === 'disposed-label-rescan') &&
      !result.firstRelease) {
      result.state = 'quarantine';
      result.disposition = 'isolate';
    } else if (result.blockers.some(item => item.code === 'print-superseded' ||
      item.code === 'reprint-ordered' || item.code === 'no-print-intent' ||
      item.code === 'print-unconfirmed')) {
      result.state = 'pending';
      result.disposition = 'hold';
    } else if (hard.length === 0) {
      result.state = 'released';
      result.disposition = 'release';
    } else if (result.blockers.some(item => item.code === 'uncertain-boundary' ||
      item.code === 'stale-print-segment' || item.code === 'position-reset' ||
      item.code === 'duplicate-label' || item.code === 'lot-mismatch' ||
      item.code === 'unplaced-claim' || item.code === 'binned-isolate' ||
      item.code === 'supervisor-isolate' || item.code === 'label-voided' ||
      item.code === 'disposed-label-rescan' || item.code === 'disposed-duplicate-scan')) {
      result.state = 'quarantine';
      result.disposition = 'isolate';
    } else {
      result.state = 'pending';
      result.disposition = 'hold';
    }
    result.reasons = result.firstRelease ? result.blockers.filter(item => hard.includes(item))
      : result.blockers;
  }

  const released = results.filter(item => item.state === 'released' ||
    (item.firstRelease && !item.blockers.some(blocker => blocker.code === 'destroyed')));
  const cartonStatus = new Map();
  for (const [id, history] of cartons) {
    let location = 'sealed-in-plant';
    if (history.receipts.length) location = 'delivered';
    else if (history.sends.length) location = 'shipped';
    cartonStatus.set(id, {
      carton: id,
      location,
      destination: history.sends[0]?.destination ?? null,
      receivedBy: history.receipts[0]?.receivedBy ?? null,
      cuts: history.cuts.map(cut => cut.roll),
      seen: [...history.seen],
    });
  }

  const slots = buildVacancies(results, occupied, context, blankScans, unresolvedClaims);

  return {
    context,
    runIndex,
    boundaries,
    staleHazards,
    resetRanges,
    slots,
    unresolvedClaims: [...unresolvedClaims.values()].flat(),
    results: results.sort((a, b) => {
      if (a.roll === b.roll) return (a.slot ?? -1) - (b.slot ?? -1);
      if (a.roll === null) return 1;
      if (b.roll === null) return -1;
      return String(a.roll).localeCompare(String(b.roll));
    }),
    cartons: cartonStatus,
    unlabeledPositions,
    occupied,
    scanResolutions,
    released,
  };
}

/**
 * 补打空位：扫过但无标签的槽位，以及按工单/卷推算的已知空位候选。
 * 只把“有把握的空位”列为可补打；已分配给任何实体（含未能定位的标签）的槽位不在此列。
 */
function buildVacancies(results, occupied, context, blankScans, unresolvedClaims) {
  const slots = [];
  const seen = new Set();
  const addSlot = (roll, slot, reason, evidence = [], run = null) => {
    if (!roll || !Number.isSafeInteger(slot)) return;
    const key = `${roll}\u0000${slot}`;
    if (seen.has(key) || occupied.has(key)) return;
    const claims = run ? unresolvedClaims.get(run) ?? [] : [];
    seen.add(key);
    slots.push({
      roll, slot, reason, evidence, run,
      confident: claims.length === 0,
      ...(claims.length ? { unresolvedClaims: claims } : {}),
    });
  };
  for (const evidence of blankScans) {
    addSlot(evidence.roll, evidence.slot, 'blank-scan', [evidence.factId], evidence.run);
  }
  return slots;
}
