import { isObject, isSlot, isText, LedgerError } from './facts.mjs';

export const COMMANDS = Object.freeze([
  'assign-job',
  'changeover',
  'roll-swap',
  'record-anchor',
  'record-bin',
  'record-inspection',
  'isolate',
  'release',
  'reprint',
  'void-label',
]);

const text = value => isText(value);
const slot = value => isSlot(value);
const optionalSlot = value => value === undefined || value === null || isSlot(value);

function field(value, name, predicate, expectation) {
  if (!predicate(value[name])) {
    throw new LedgerError(`命令字段 ${name} ${expectation}`, 'invalid-command-field', 400, { field: name });
  }
}

function optional(value, name, predicate, expectation) {
  if (value[name] !== undefined && value[name] !== null && !predicate(value[name])) {
    throw new LedgerError(`命令字段 ${name} ${expectation}`, 'invalid-command-field', 400, { field: name });
  }
}

/**
 * 班长办理命令的规范化。命令与设备来件一样进入账本，之后按到达顺序重放。
 * 命令只描述“谁在什么时候做了什么”，判定仍由投影统一计算。
 */
export function normalizeCommand(input) {
  if (!isObject(input)) throw new LedgerError('命令须为 JSON 对象', 'invalid-command', 400);
  const command = { ...input };
  if (!text(command.type)) throw new LedgerError('命令须带 type', 'invalid-command', 400);
  if (!command.type || !COMMANDS.includes(command.type)) {
    throw new LedgerError(`未知命令类型 ${command.type}`, 'unknown-command', 400, {
      allowed: COMMANDS,
    });
  }
  if (command.id === undefined) command.id = `${command.type}-${Date.now().toString(36)}`;
  field(command, 'id', text, '须为非空字符串');
  if (command.witness !== undefined && command.witness !== null) {
    field(command, 'witness', text, '须为非空字符串');
  }
  switch (command.type) {
    case 'assign-job': {
      const jobs = command.jobs ?? (command.job ? [command.job] : null);
      if (!Array.isArray(jobs) || jobs.length === 0 || !jobs.every(isObject)) {
        throw new LedgerError('assign-job 须带 job 或非空 jobs 数组', 'invalid-command-field', 400,
          { field: 'job' });
      }
      command.jobs = jobs.map(job => {
        const copy = { ...job };
        field(copy, 'id', text, '须为非空字符串');
        field(copy, 'lot', text, '须为非空字符串');
        optional(copy, 'sku', text, '须为非空字符串');
        return copy;
      });
      break;
    }
    case 'changeover':
      field(command, 'roll', text, '须为非空字符串');
      field(command, 'job', text, '须为非空字符串');
      field(command, 'at', slot, '须为非负安全整数');
      optional(command, 'fromJob', text, '须为非空字符串');
      optional(command, 'station', text, '须为非空字符串');
      optionalSlot(command, 'fromSlot');
      field(command, 'mode', value => ['continue-old', 'isolate-remainder'].includes(value),
        '须为 continue-old 或 isolate-remainder');
      if (command.mode === 'isolate-remainder') {
        optional(command, 'fromSlot', slot, '须为非负安全整数');
        field(command, 'witness', text, '须为非空字符串');
      }
      break;
    case 'roll-swap':
      field(command, 'fromRoll', text, '须为非空字符串');
      field(command, 'toRoll', text, '须为非空字符串');
      optionalSlot(command, 'at');
      optional(command, 'job', text, '须为非空字符串');
      break;
    case 'record-anchor':
      field(command, 'run', text, '须为非空字符串');
      field(command, 'tick', slot, '须为非负安全整数');
      field(command, 'roll', text, '须为非空字符串');
      field(command, 'from', slot, '须为非负安全整数');
      break;
    case 'record-bin':
      field(command, 'run', text, '须为非空字符串');
      field(command, 'tick', slot, '须为非负安全整数');
      field(command, 'path', value => ['pass', 'isolate'].includes(value), '须为 pass 或 isolate');
      field(command, 'roll', text, '须为非空字符串');
      field(command, 'slot', slot, '须为非负安全整数');
      break;
    case 'record-inspection':
      optional(command, 'run', text, '须为非空字符串');
      optional(command, 'roll', text, '须为非空字符串');
      optionalSlot(command, 'slot');
      optional(command, 'carton', text, '须为非空字符串');
      optional(command, 'label', text, '须为非空字符串');
      field(command, 'witness', text, '须为非空字符串');
      field(command, 'action',
        value => ['destroyed', 'absent', 'sealed', 'present', 'verified'].includes(value),
        '须为 destroyed、absent、sealed、present 或 verified');
      if (!((command.roll !== undefined && command.slot !== undefined) || command.carton !== undefined)) {
        throw new LedgerError('record-inspection 须给出卷号与槽位或箱号', 'invalid-command-field', 400,
          { field: 'roll/slot/carton' });
      }
      break;
    case 'isolate':
      optional(command, 'label', text, '须为非空字符串');
      optional(command, 'roll', text, '须为非空字符串');
      optionalSlot(command, 'slot');
      optionalSlot(command, 'fromSlot');
      optionalSlot(command, 'toSlot');
      optional(command, 'carton', text, '须为非空字符串');
      field(command, 'reason', text, '须为非空字符串');
      field(command, 'witness', text, '须为非空字符串');
      if (!command.label && !command.carton && command.roll === undefined) {
        throw new LedgerError('isolate 须给出 label、carton 或 roll/范围', 'invalid-command-field', 400,
          { field: 'label/carton/roll' });
      }
      if (command.roll !== undefined && command.fromSlot !== undefined &&
          command.toSlot !== undefined && command.toSlot < command.fromSlot) {
        throw new LedgerError('隔离范围 toSlot 不得小于 fromSlot', 'invalid-command-field', 400,
          { field: 'toSlot' });
      }
      break;
    case 'release':
      optional(command, 'label', text, '须为非空字符串');
      optional(command, 'carton', text, '须为非空字符串');
      optional(command, 'roll', text, '须为非空字符串');
      optionalSlot(command, 'slot');
      if (!command.label && !command.carton && !(command.roll !== undefined && command.slot !== undefined)) {
        throw new LedgerError('release 须给出 label、carton 或 roll+slot', 'invalid-command-field', 400,
          { field: 'label/carton/roll' });
      }
      break;
    case 'reprint':
      field(command, 'job', text, '须为非空字符串');
      field(command, 'label', text, '须为非空字符串');
      optional(command, 'supersedes', text, '须为非空字符串');
      optional(command, 'roll', text, '须为非空字符串');
      optionalSlot(command, 'slot');
      if ((command.roll === undefined) !== (command.slot === undefined)) {
        throw new LedgerError('补打的 roll 与 slot 须同时给出', 'invalid-command-field', 400,
          { field: 'roll/slot' });
      }
      break;
    case 'void-label':
      field(command, 'label', text, '须为非空字符串');
      field(command, 'reason', text, '须为非空字符串');
      optional(command, 'witness', text, '须为非空字符串');
      break;
    default:
      throw new LedgerError(`未知命令类型 ${command.type}`, 'unknown-command', 400);
  }
  // 便于重放：去掉明显无关的 undefined 字段。
  for (const key of Object.keys(command)) if (command[key] === undefined) delete command[key];
  return command;
}
