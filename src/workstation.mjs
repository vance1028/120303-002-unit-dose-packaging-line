import { Ledger } from './ledger.mjs';
import { LedgerError, STREAMS } from './facts.mjs';
import { normalizeCommand } from './commands.mjs';
import { buildState } from './state.mjs';
import { instanceKey } from './projection.mjs';

const RELEASE_TYPE = 'auto-release';

function evidenceOf(result) {
  return {
    label: result.label,
    roll: result.roll,
    slot: result.slot,
    batch: result.batch,
    print: result.print,
    scans: result.evidences.filter(item => item.kind === 'scan'),
    bins: result.bins,
    cartons: result.cartons,
  };
}

/**
 * 工位服务引擎：一个追加账本、一个投影、一个自动放行记录器。
 * 设备来件与班长办理共享同一条事实序列，因此重放即可复现判定。
 */
export class Workstation {
  #ledger;
  #listeners = new Set();
  #clock;

  constructor(ledger, { clock = () => new Date().toISOString() } = {}) {
    this.#ledger = ledger;
    this.#clock = clock;
  }

  static async open(file, options = {}) {
    const ledger = await Ledger.open(file);
    return new Workstation(ledger, options);
  }

  get ledger() {
    return this.#ledger;
  }

  get version() {
    return this.#ledger.version;
  }

  snapshot() {
    return buildState(this.#ledger.facts);
  }

  onChange(listener) {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  #emit(event) {
    for (const listener of this.#listeners) {
      try {
        listener(event);
      } catch {
        // 监听器故障不影响账本。
      }
    }
  }

  /**
   * 接收现场设备来件。重复来件返回 duplicate；同 id 异内容抛 409。
   * 接收后立即投影并尽可能放行已有完整证据的实体。
   */
  ingest(stream, record) {
    if (!STREAMS.includes(stream)) {
      throw new LedgerError(`未知数据流 ${stream}`, 'unknown-stream', 404, { stream });
    }
    const { duplicate, fact } = this.#ledger.append(stream, record, { source: 'device' });
    let release = [];
    if (!duplicate) {
      release = this.#autoRelease();
      this.#emit({ kind: 'ingest', stream, factId: fact.id, seq: fact.seq, released: release });
    }
    return { duplicate, fact, released: release, version: this.version };
  }

  /** 班长办理：先在当前投影上校验，再写入事实。 */
  command(input) {
    const command = normalizeCommand({ ...input, at: input.at ?? this.#clock() });
    const before = this.snapshot();
    const decision = this.#validate(command, before);
    if (decision) throw new LedgerError(decision.message, decision.code, decision.status, decision.details);
    const { duplicate, fact } = this.#ledger.appendCommand(command, { source: 'supervisor' });
    let release = [];
    if (!duplicate) {
      release = this.#autoRelease();
      this.#emit({ kind: 'command', type: command.type, factId: fact.id, seq: fact.seq, released: release });
    }
    const after = this.snapshot();
    return {
      duplicate,
      command: fact.record,
      factId: fact.id,
      seq: fact.seq,
      released: release,
      ...this.#commandResult(command, after),
      version: this.version,
    };
  }

  #validate(command, state) {
    const resultAt = (roll, slot) => state.results.find(item =>
      item.roll === roll && item.slot === slot);
    switch (command.type) {
      case 'assign-job':
        break;
      case 'changeover':
      case 'roll-swap':
        break;
      case 'record-anchor':
        break;
      case 'record-bin':
        break;
      case 'record-inspection': {
        if (command.label && command.roll !== undefined) {
          const target = resultAt(command.roll, command.slot);
          if (target && target.label !== command.label) {
            return {
              code: 'witness-mismatch',
              message: `槽位 ${command.roll}/${command.slot} 当前属于 ${target.label}，与复验标签 ` +
                `${command.label} 不一致`,
              status: 409,
              details: { expected: target.label, given: command.label },
            };
          }
        }
        if (command.carton && command.label === undefined) {
          const known = state.cartons.get(command.carton);
          if (!known) {
            return {
              code: 'unknown-carton',
              message: `没有箱 ${command.carton} 的分箱记录`,
              status: 404,
              details: { carton: command.carton },
            };
          }
        }
        break;
      }
      case 'isolate': {
        // 隔离是安全动作，永远允许；但范围必须至少命中一个当前实体或候选位置，
        // 避免班长把“总隔离”记成一条落不到实物的空命令。
        const hit = command.label
          ? state.results.some(item => item.label === command.label)
          : command.carton
            ? state.results.some(item => item.cartons.some(carton => carton.carton === command.carton))
            : state.results.some(item => item.roll === command.roll &&
              item.slot >= (command.fromSlot ?? command.slot ?? 0) &&
              item.slot <= (command.toSlot ?? command.slot ?? Number.MAX_SAFE_INTEGER));
        if (!hit) {
          return {
            code: 'no-target',
            message: '隔离范围没有命中任何已登记实体或候选位置',
            status: 409,
            details: { label: command.label ?? null, carton: command.carton ?? null,
              roll: command.roll ?? null },
          };
        }
        break;
      }
      case 'release': {
        const target = command.label
          ? state.results.filter(item => item.label === command.label)
          : command.carton
            ? state.results.filter(item => item.cartons.some(carton => carton.carton === command.carton))
            : [resultAt(command.roll, command.slot)].filter(Boolean);
        if (!target.length) {
          return {
            code: 'unknown-entity',
            message: '没有匹配的实体可供放行',
            status: 404,
            details: { label: command.label ?? null, carton: command.carton ?? null },
          };
        }
        if (command.label && target.length > 1) {
          return {
            code: 'ambiguous-entity',
            message: `标签 ${command.label} 对应多个实体，须逐只放行或先隔离`,
            status: 409,
            details: { positions: target.map(item => [item.roll, item.slot]) },
          };
        }
        // 放行必须有完整证据；实物见证不能代替缺失的位置、批次或印字证据。
        const blocked = target.filter(item => item.blockers.length > 0);
        if (blocked.length) {
          return {
            code: 'not-releasable',
            message: '证据不完整，不能放行',
            status: 409,
            details: { blockers: blocked.flatMap(item => item.blockers.map(blocker => blocker.code)) },
          };
        }
        break;
      }
      case 'reprint': {
        if (command.roll !== undefined && command.slot !== undefined) {
          const occupied = state.occupied.has(instanceKey(command.roll, command.slot));
          const vacancy = state.slots.find(item => item.roll === command.roll && item.slot === command.slot);
          if (vacancy && !vacancy.confident) {
            return {
              code: 'slot-unresolved',
              message: `槽位 ${command.roll}/${command.slot} 所在走带段存在无法定位的扫码，` +
                '补打归属不明确',
              status: 409,
              details: { unresolvedClaims: vacancy.unresolvedClaims },
            };
          }
          if (occupied) {
            return {
              code: 'slot-occupied',
              message: `槽位 ${command.roll}/${command.slot} 已分配给实物，不能用于补打`,
              status: 409,
            };
          }
          if (!vacancy) {
            return {
              code: 'slot-unproven',
              message: `槽位 ${command.roll}/${command.slot} 没有空白扫码或其他空位证据，不能补打`,
              status: 409,
            };
          }
        }
        const target = state.results.filter(item => item.label === command.label);
        // 仍可能对应实体的标签不能重新分配：在途、待定、隔离、召回、已放行都算。
        // 已确认销毁/不在场（retired）的实体不再占用标签；若整张标签均如此即可重发。
        const unresolved = target.filter(item => item.state !== 'retired');
        if (unresolved.length) {
          return {
            code: 'label-in-use',
            message: `标签 ${command.label} 仍分配给可能存在的实体，查明去向前不能重复使用`,
            status: 409,
            details: { positions: unresolved.map(item => [item.roll, item.slot]),
              states: unresolved.map(item => item.state) },
          };
        }
        break;
      }
      case 'void-label': {
        const target = state.results.filter(item => item.label === command.label);
        if (target.some(item => item.state === 'released' &&
          item.cartons.some(carton => carton.location !== 'sealed-in-plant'))) {
          return {
            code: 'already-downstream',
            message: `标签 ${command.label} 已随箱出站，不能只在工位作废；应标记下游隔离`,
            status: 409,
          };
        }
        break;
      }
      default:
        break;
    }
    return null;
  }

  #commandResult(command, state) {
    switch (command.type) {
      case 'release': {
        const target = command.label
          ? state.results.filter(item => item.label === command.label)
          : command.carton
            ? state.results.filter(item => item.cartons.some(carton => carton.carton === command.carton))
            : state.results.filter(item => item.roll === command.roll && item.slot === command.slot);
        return { released: target.map(item => ({
          label: item.label, roll: item.roll, slot: item.slot, state: item.state,
        })) };
      }
      case 'changeover':
        return { changeover: { roll: command.roll, at: command.at, job: command.job,
          mode: command.mode } };
      case 'roll-swap':
        return { rollSwap: { fromRoll: command.fromRoll, toRoll: command.toRoll } };
      default:
        return {};
    }
  }

  /**
   * 自动放行：对证据完整且首次放行的实体写一条冻结证据的 auto-release。
   * 该事实不可撤销；之后出现冲突只会让当前状态变为 recall/downstream-isolate。
   */
  #autoRelease() {
    const state = this.snapshot();
    const releasedByLabel = new Map();
    for (const fact of this.#ledger.facts) {
      if (fact.stream !== 'command' || fact.record.type !== RELEASE_TYPE) continue;
      const key = `${fact.record.label}\u0000${fact.record.roll}\u0000${fact.record.slot}`;
      releasedByLabel.set(key, fact);
    }
    const newly = [];
    for (const item of state.results) {
      if (!item.autoReleaseEligible) continue;
      if (item.firstRelease) continue;
      const key = `${item.label}\u0000${item.roll}\u0000${item.slot}`;
      if (releasedByLabel.has(key)) continue;
      const fact = this.#ledger.appendCommand({
        id: `release-${item.label}-${item.roll}-${item.slot}`,
        type: RELEASE_TYPE,
        label: item.label,
        roll: item.roll,
        slot: item.slot,
        positionKey: instanceKey(item.roll, item.slot),
        at: this.#clock(),
        evidence: evidenceOf(item),
      }, { source: 'workstation' });
      newly.push({
        label: item.label, roll: item.roll, slot: item.slot,
        firstRelease: fact.fact.seq,
      });
    }
    return newly;
  }

  /** 患者药包标签的当前可用性与批次证明。 */
  label(label) {
    const state = this.snapshot();
    const instances = state.results.filter(item => item.label === label);
    if (!instances.length) {
      throw new LedgerError(`没有标签 ${label} 的记录`, 'unknown-label', 404, { label });
    }
    return {
      label,
      version: this.version,
      usable: instances.some(item => item.state === 'released'),
      state: instances.length === 1 ? instances[0].state
        : instances.some(item => item.state === 'released') ? 'partially-released' : instances[0].state,
      instances: instances.map(item => publicResult(item)),
      firstRelease: instances.map(item => item.firstRelease).find(Boolean) ?? null,
      proof: buildProof(label, instances),
    };
  }

  /** 下游收卷站：按箱对账，给出实际需隔离、仍可领用与可补打空位。 */
  carton(id) {
    const state = this.snapshot();
    const history = state.cartons.get(id);
    if (!history) throw new LedgerError(`没有箱 ${id} 的记录`, 'unknown-carton', 404, { carton: id });
    const members = state.results.filter(item => item.cartons.some(carton => carton.carton === id));
    const allInstances = state.results;
    // 箱内实际扫码证明该标签的实物在箱里。若该标签的所有实例都已被复验
    // 判定销毁/不在场，箱内出现的就是无法解释的实物，必须开箱核对。
    const unexplained = history.seen.filter(label => {
      const instances = allInstances.filter(item => item.label === label);
      return instances.length > 0 && instances.every(item => item.state === 'retired');
    }).map(label => ({
      label,
      reason: 'carton-seen-but-label-disposed',
      instances: allInstances.filter(item => item.label === label).map(item => ({
        roll: item.roll, slot: item.slot,
        inspections: item.inspections,
      })),
    }));
    const unexplainedLabels = new Set(unexplained.map(item => item.label));
    // 已终结的实体本身不再需要隔离；但箱内出现了该标签的实际扫码时，
    // 由 unexplained 单独列出“箱里这只实物无法解释”，需开箱核对。
    const needsIsolation = members.filter(item =>
      item.state !== 'retired' &&
      (item.blockers.length > 0 || item.state === 'recall' ||
        item.state === 'downstream-isolate' || item.state === 'quarantine'));
    const witnessedAbsent = members.filter(item => item.state === 'retired');
    const claimable = members.filter(item => item.state === 'released' &&
      !unexplainedLabels.has(item.label));
    const otherClaimable = state.results.filter(item =>
      item.state === 'released' && !members.includes(item));
    const vacancies = state.slots.filter(item =>
      history.cuts.includes(item.roll) && item.confident !== false);
    const siblings = [...state.cartons.values()].filter(item => item.carton !== id &&
      item.cuts.some(roll => history.cuts.includes(roll)));
    return {
      carton: id,
      version: this.version,
      location: history.location,
      destination: history.destination,
      receivedBy: history.receivedBy,
      rolls: history.cuts,
      members: members.map(publicResult),
      unexplained,
      needsPhysicalIsolation: needsIsolation.map(item => ({
        label: item.label,
        roll: item.roll,
        slot: item.slot,
        state: item.state,
        reasons: item.reasons,
      })),
      witnessedAbsent: witnessedAbsent.map(item => ({
        label: item.label, roll: item.roll, slot: item.slot,
        inspections: item.inspections.filter(inspection =>
          inspection.action === 'absent' || inspection.action === 'destroyed'),
      })),
      claimable: claimable.map(item => ({
        label: item.label, roll: item.roll, slot: item.slot, batch: item.batch,
        firstRelease: item.firstRelease ? {
          seq: item.firstRelease.seq, at: item.firstRelease.at,
        } : null,
      })),
      otherClaimable: otherClaimable.map(item => ({
        label: item.label, roll: item.roll, slot: item.slot, batch: item.batch,
      })),
      reprintable: vacancies,
      siblingCartons: siblings.map(item => ({
        carton: item.carton, location: item.location, destination: item.destination,
      })),
    };
  }

  /** 收卷站继续办理：登记接收回执或新增分箱。 */
  receipt(id, data) {
    // 固定字段放在展开之后，避免请求体改写 kind/carton/id。
    return this.ingest('cartonWire', { ...data, id, kind: 'receipt', carton: data.carton });
  }
}

function publicResult(item) {
  return {
    label: item.label,
    roll: item.roll,
    slot: item.slot,
    batch: item.batch,
    print: item.print,
    printStatus: item.printStatus,
    state: item.state,
    disposition: item.disposition,
    blockers: item.blockers,
    reasons: item.reasons,
    cartons: item.cartons,
    inspections: item.inspections,
    bins: item.bins,
    firstRelease: item.firstRelease,
    recall: item.recall ?? null,
    replenishable: item.replenishable,
  };
}

/**
 * 批次证明：把每条判定所依赖的证据按其本地键列出来。
 * 不做总数汇总，逐包给出槽位、批次、印字意图与首次放行记录。
 */
function buildProof(label, instances) {
  return {
    generatedFrom: 'ledger',
    label,
    usable: instances.some(item => item.state === 'released'),
    positions: instances.map(item => ({
      roll: item.roll,
      slot: item.slot,
      batch: item.batch,
      print: item.print,
      printStatus: item.printStatus,
      state: item.state,
      evidences: item.evidences,
      anchors: item.evidences.flatMap(evidence => evidence.anchors ?? []),
      bins: item.bins,
      inspections: item.inspections,
      cartons: item.cartons,
      firstRelease: item.firstRelease,
      blockers: item.blockers,
    })),
  };
}
