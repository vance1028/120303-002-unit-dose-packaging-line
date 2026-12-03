import { appendFile, mkdir, readFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { factId, factKey, hashFact, isObject, LedgerError, normalizeFact, STREAMS } from './facts.mjs';

/**
 * 追加式事实账本。设备来件与班长办理都按到达顺序编号；
 * 内容相同的重复来件只记一次，同 id 异内容视为现场资料矛盾。
 */
export class Ledger {
  #facts = [];
  #byKey = new Map();
  #byId = new Map();
  #writeChain = Promise.resolve();
  #file;
  #lastSeq = 0;

  constructor(file = null) {
    this.#file = file;
  }

  get size() {
    return this.#facts.length;
  }

  get version() {
    return this.#lastSeq;
  }

  static async open(file) {
    const ledger = new Ledger(file);
    if (file) {
      await mkdir(dirname(file), { recursive: true });
      let text = '';
      try {
        text = await readFile(file, 'utf8');
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
      for (const line of text.split('\n')) {
        if (!line.trim()) continue;
        const entry = JSON.parse(line);
        ledger.#appendEntry(entry.stream, entry.record, {
          seq: entry.seq,
          receivedAt: entry.receivedAt,
          source: entry.source,
          persist: false,
        });
      }
    }
    return ledger;
  }

  append(stream, record, { source = 'device' } = {}) {
    return this.#appendEntry(stream, record, { source, persist: true });
  }

  appendCommand(record, { source = 'supervisor' } = {}) {
    return this.#appendEntry('command', record, { source, persist: true });
  }

  #appendEntry(stream, inputRecord, { seq, receivedAt, source = 'device', persist = false } = {}) {
    let record;
    if (stream === 'command') {
      if (!isObject(inputRecord)) throw new LedgerError('命令须为 JSON 对象', 'invalid-command', 400);
      record = { ...inputRecord };
    } else {
      if (!STREAMS.includes(stream)) {
        throw new LedgerError(`未知数据流 ${stream}`, 'unknown-stream', 404, { stream });
      }
      record = normalizeFact(stream, inputRecord);
    }
    if (stream === 'command') {
      if (typeof record.id !== 'string' || !record.id) {
        throw new LedgerError('命令须带非空 id', 'invalid-command', 400);
      }
      if (typeof record.type !== 'string' || !record.type) {
        throw new LedgerError('命令须带非空 type', 'invalid-command', 400);
      }
    }
    const key = stream === 'command' ? `command:${record.id}` : factKey(stream, record);
    const id = stream === 'command' ? record.id : factId(stream, record);
    const hash = hashFact(stream, record);
    const existing = this.#byKey.get(key);
    if (existing) {
      if (existing.hash !== hash) {
        throw new LedgerError(
          `同一身份 ${stream}:${id} 出现了不同内容`,
          'conflicting-fact',
          409,
          { stream, id, existing: existing.record, incoming: record },
        );
      }
      return { duplicate: true, fact: existing };
    }
    const idKey = `${stream}:${id}`;
    const sameId = this.#byId.get(idKey);
    if (sameId && sameId.hash !== hash) {
      throw new LedgerError(
        `同一业务 id ${idKey} 出现了不同内容`,
        'conflicting-fact',
        409,
        { stream, id, existing: sameId.record, incoming: record },
      );
    }
    const entry = {
      seq: seq ?? this.#lastSeq + 1,
      stream,
      id,
      key,
      hash,
      record,
      receivedAt: receivedAt ?? new Date().toISOString(),
      source,
    };
    this.#facts.push(entry);
    if (entry.seq > this.#lastSeq) this.#lastSeq = entry.seq;
    this.#byKey.set(key, entry);
    this.#byId.set(idKey, entry);
    if (persist && this.#file) {
      const line = JSON.stringify({
        seq: entry.seq,
        stream,
        record,
        receivedAt: entry.receivedAt,
        source,
      }) + '\n';
      this.#writeChain = this.#writeChain
        .then(() => appendFile(this.#file, line, 'utf8'))
        .catch(error => {
          this.#writeChain = Promise.resolve();
          throw error;
        });
    }
    return { duplicate: false, fact: entry };
  }

  get facts() {
    return this.#facts;
  }

  getByKey(key) {
    return this.#byKey.get(key);
  }

  getById(stream, id) {
    return this.#byId.get(`${stream}:${id}`);
  }

  since(seq) {
    return this.#facts.filter(fact => fact.seq > seq);
  }

  async flush() {
    await this.#writeChain;
  }
}
