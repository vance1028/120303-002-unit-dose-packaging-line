import { createHash } from 'node:crypto';

/** 现场来件的流名。所有流都是追加式事实，不是覆盖式状态。 */
export const STREAMS = Object.freeze([
  'jobs',
  'print',
  'scan',
  'anchors',
  'bins',
  'inspection',
  'changes',
  'spoolWire',
  'cartonWire',
  'powerWire',
  'controllerWire',
]);

export class LedgerError extends Error {
  constructor(message, code = 'invalid', status = 400, details = undefined) {
    super(message);
    this.name = 'LedgerError';
    this.code = code;
    this.status = status;
    if (details !== undefined) this.details = details;
  }
}

export const isObject = value =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
export const isText = value => typeof value === 'string' && value.length > 0;
export const isSlot = value => Number.isSafeInteger(value) && value >= 0;
export const isTick = value => Number.isSafeInteger(value) && value >= 0;

export function stableStringify(value) {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (isObject(value)) {
    const keys = Object.keys(value).sort();
    return `{${keys.map(key => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

export function hashFact(stream, record) {
  return createHash('sha256')
    .update(stream)
    .update('\u0000')
    .update(stableStringify(record))
    .digest('hex')
    .slice(0, 32);
}

function need(record, field, predicate, expectation) {
  if (!predicate(record[field])) {
    throw new LedgerError(`字段 ${field} ${expectation}`, 'invalid-field', 400, { field });
  }
}

function optional(record, field, predicate, expectation) {
  if (record[field] !== undefined && record[field] !== null && !predicate(record[field])) {
    throw new LedgerError(`字段 ${field} ${expectation}`, 'invalid-field', 400, { field });
  }
}

const text = value => isText(value);
const slot = value => isSlot(value);
const tick = value => isTick(value);
const int = value => Number.isSafeInteger(value) && value >= 0;
const oneOf = (...values) => value => values.includes(value);

/**
 * 校验一条来件并做浅拷贝。未知字段保留，便于现场逐步扩展，
 * 但所有参与判定的字段必须是明确的类型。
 */
export function normalizeFact(stream, record) {
  if (!STREAMS.includes(stream)) {
    throw new LedgerError(`未知数据流 ${stream}`, 'unknown-stream', 404, { stream });
  }
  if (!isObject(record)) {
    throw new LedgerError('来件须为 JSON 对象', 'invalid-record', 400);
  }
  const value = { ...record };
  switch (stream) {
    case 'jobs':
      need(value, 'id', text, '须为非空字符串');
      need(value, 'lot', text, '须为非空字符串');
      optional(value, 'sku', text, '须为非空字符串');
      break;
    case 'print':
      need(value, 'id', text, '须为非空字符串');
      need(value, 'job', text, '须为非空字符串');
      need(value, 'label', text, '须为非空字符串');
      optional(value, 'supersedes', text, '须为非空字符串');
      break;
    case 'scan':
      need(value, 'run', text, '须为非空字符串');
      need(value, 'tick', tick, '须为非负安全整数');
      optional(value, 'label', text, '须为非空字符串或 null');
      if (value.label === undefined) value.label = null;
      break;
    case 'anchors':
      need(value, 'run', text, '须为非空字符串');
      need(value, 'tick', tick, '须为非负安全整数');
      need(value, 'roll', text, '须为非空字符串');
      need(value, 'from', slot, '须为非负安全整数');
      break;
    case 'bins':
      need(value, 'run', text, '须为非空字符串');
      need(value, 'tick', tick, '须为非负安全整数');
      need(value, 'path', oneOf('pass', 'isolate'), '须为 pass 或 isolate');
      need(value, 'roll', text, '须为非空字符串');
      need(value, 'slot', slot, '须为非负安全整数');
      break;
    case 'inspection':
      optional(value, 'run', text, '须为非空字符串');
      optional(value, 'roll', text, '须为非空字符串');
      optional(value, 'slot', slot, '须为非负安全整数');
      optional(value, 'carton', text, '须为非空字符串');
      if (!((value.roll !== undefined && value.slot !== undefined) || value.carton !== undefined)) {
        throw new LedgerError('复验须给出卷号与槽位，或给出箱号', 'invalid-field', 400,
          { field: 'roll/slot/carton' });
      }
      if (value.roll !== undefined && value.slot === undefined ||
          value.slot !== undefined && value.roll === undefined) {
        throw new LedgerError('卷号与槽位须同时给出', 'invalid-field', 400, { field: 'slot' });
      }
      optional(value, 'label', text, '须为非空字符串');
      need(value, 'witness', text, '须为非空字符串');
      need(value, 'action', oneOf('destroyed', 'absent', 'sealed', 'present', 'verified'),
        '须为 destroyed、absent、sealed、present 或 verified');
      break;
    case 'changes':
      need(value, 'at', slot, '须为非负安全整数');
      need(value, 'roll', text, '须为非空字符串');
      need(value, 'job', text, '须为非空字符串');
      optional(value, 'station', text, '须为非空字符串');
      break;
    case 'spoolWire':
      need(value, 'id', text, '须为非空字符串');
      need(value, 'kind', oneOf('buffered', 'cancel', 'alignment', 'retired', 'loaded', 'void'),
        '须为 buffered、cancel、alignment、retired、loaded 或 void');
      optional(value, 'head', text, '须为非空字符串');
      optional(value, 'epoch', text, '须为非空字符串');
      optional(value, 'job', text, '须为非空字符串');
      optional(value, 'roll', text, '须为非空字符串');
      optional(value, 'lastSerial', int, '须为非负安全整数');
      optional(value, 'fromSlot', slot, '须为非负安全整数');
      optional(value, 'at', int, '须为非负安全整数');
      break;
    case 'cartonWire':
      need(value, 'id', text, '须为非空字符串');
      need(value, 'kind', oneOf('cut', 'send', 'seen', 'receipt'), '须为 cut、send、seen 或 receipt');
      if (value.kind === 'cut') {
        need(value, 'roll', text, '须为非空字符串');
        if (!Array.isArray(value.children) || value.children.length === 0 ||
            !value.children.every(isText)) {
          throw new LedgerError('分箱须给出非空 children 字符串数组', 'invalid-field', 400,
            { field: 'children' });
        }
        value.children = [...value.children];
      } else if (value.kind === 'send') {
        need(value, 'carton', text, '须为非空字符串');
        optional(value, 'destination', text, '须为非空字符串');
      } else if (value.kind === 'seen') {
        need(value, 'carton', text, '须为非空字符串');
        need(value, 'label', text, '须为非空字符串');
      } else {
        need(value, 'carton', text, '须为非空字符串');
        optional(value, 'receivedBy', text, '须为非空字符串');
      }
      break;
    case 'powerWire':
      need(value, 'id', text, '须为非空字符串');
      need(value, 'kind', oneOf('restart', 'power-loss', 'reset', 'uncertain'),
        '须为 restart、power-loss、reset 或 uncertain');
      optional(value, 'run', text, '须为非空字符串');
      optional(value, 'roll', text, '须为非空字符串');
      optional(value, 'fromSlot', slot, '须为非负安全整数');
      optional(value, 'toSlot', slot, '须为非负安全整数');
      optional(value, 'tick', tick, '须为非负安全整数');
      optional(value, 'counterBefore', int, '须为非负安全整数');
      optional(value, 'counterAfter', int, '须为非负安全整数');
      optional(value, 'lost', int, '须为非负安全整数');
      optional(value, 'lostSlots', int, '须为非负安全整数');
      break;
    case 'controllerWire':
      need(value, 'id', text, '须为非空字符串');
      need(value, 'kind', oneOf('reset', 'restart', 'position', 'uncertain'),
        '须为 reset、restart、position 或 uncertain');
      optional(value, 'run', text, '须为非空字符串');
      optional(value, 'roll', text, '须为非空字符串');
      optional(value, 'fromSlot', slot, '须为非负安全整数');
      optional(value, 'toSlot', slot, '须为非负安全整数');
      optional(value, 'tick', tick, '须为非负安全整数');
      optional(value, 'counterBefore', int, '须为非负安全整数');
      optional(value, 'counterAfter', int, '须为非负安全整数');
      optional(value, 'lost', int, '须为非负安全整数');
      optional(value, 'lostSlots', int, '须为非负安全整数');
      break;
    default:
      break;
  }
  return value;
}

/**
 * 事实身份。带业务 id 的流以 id 为准；其余流以整条内容的规范摘要为准，
 * 因此同一条消息即使从两个终端送达也只记一次，内容不同的两条仍然分开保留。
 */
export function factKey(stream, record) {
  switch (stream) {
    case 'jobs':
      return `job:${record.id}`;
    case 'print':
      return `print:${record.id}`;
    case 'spoolWire':
      return `spool:${record.id}`;
    case 'cartonWire':
      return `carton:${record.id}`;
    case 'powerWire':
      return `power:${record.id}`;
    case 'controllerWire':
      return `controller:${record.id}`;
    default:
      return `${stream}:${hashFact(stream, record)}`;
  }
}

/** 带 id 的流若同 id 异内容，说明现场资料自相矛盾，不能静默覆盖。 */
export const ID_STREAMS = new Set(['jobs', 'print', 'spoolWire', 'cartonWire', 'powerWire', 'controllerWire']);

export function factId(stream, record) {
  return ID_STREAMS.has(stream) ? record.id : factKey(stream, record);
}
