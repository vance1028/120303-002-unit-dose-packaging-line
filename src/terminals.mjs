import { createConnection } from 'node:net';
import { createInterface } from 'node:readline';

/**
 * 现场终端通讯客户端。协议与 tools/fixture-peer.mjs 一致：
 * TCP 一行一个 UTF-8 JSON 对象。
 *
 * 拉取：{ op: 'poll', stream, offset, limit }
 *   -> 若干 { kind: 'input', stream, offset, record }，最后 { kind: 'end', next, complete }
 * 控制：{ op: 'command', id, data } -> { kind: 'transport-ack', id }
 *
 * transport-ack 只表示终端收到字节；业务结果仍以随后到达的设备来件为准。
 */
export function requestTerminal({ port, host = '127.0.0.1', payload, until }) {
  return new Promise((resolve, reject) => {
    const socket = createConnection({ host, port });
    const frames = [];
    const lines = createInterface({ input: socket, crlfDelay: Infinity });
    const finish = (error, value) => {
      socket.destroy();
      lines.close();
      if (error) reject(error);
      else resolve(value);
    };
    socket.setTimeout(10000, () => finish(new Error('终端通讯超时')));
    socket.once('error', error => finish(error));
    socket.once('close', () => {
      if (!frames.length) finish(new Error('终端在回应前关闭连接'));
    });
    lines.on('line', line => {
      let frame;
      try {
        frame = JSON.parse(line);
      } catch {
        finish(new Error('终端返回了非 JSON 行'));
        return;
      }
      frames.push(frame);
      if (until(frame, frames)) finish(null, frames);
    });
    socket.write(JSON.stringify(payload) + '\n');
  });
}

export function pollTerminal({ port, host, stream, offset = 0, limit = 100 }) {
  return requestTerminal({
    port, host,
    payload: { op: 'poll', stream, offset, limit },
    until: frame => frame.kind === 'end' || frame.error !== undefined,
  }).then(frames => {
    const error = frames.find(frame => frame.error !== undefined);
    if (error) throw new Error(`终端拒绝拉取：${error.error}`);
    return frames;
  });
}

export function commandTerminal({ port, host, id, data }) {
  return requestTerminal({
    port, host,
    payload: { op: 'command', id, data },
    until: frame => frame.kind === 'transport-ack' || frame.error !== undefined,
  }).then(frames => {
    const error = frames.find(frame => frame.error !== undefined);
    if (error) throw new Error(`终端拒绝命令：${error.error}`);
    return frames[0];
  });
}

/**
 * 持续从若干终端拉取来件并送入工位。各流独立推进；重复启动会从同一偏移
 * 重复读到相同记录，工位账本按内容去重。
 */
export class TerminalPoller {
  #workstation;
  #terminals;
  #offsets = new Map();
  #timer = null;
  #running = false;
  #onError;

  constructor(workstation, terminals, { onError = () => {} } = {}) {
    this.#workstation = workstation;
    this.#terminals = terminals;
    this.#onError = onError;
  }

  get offsets() {
    return Object.fromEntries(this.#offsets);
  }

  async tick() {
    for (const terminal of this.#terminals) {
      const { port, host, stream } = terminal;
      const key = `${host ?? '127.0.0.1'}:${port}:${stream}`;
      let offset = this.#offsets.get(key) ?? 0;
      let complete = false;
      while (!complete) {
        let frames;
        try {
          frames = await pollTerminal({ port, host, stream, offset, limit: terminal.limit ?? 200 });
        } catch (error) {
          this.#onError(error, { port, stream });
          break;
        }
        const inputs = frames.filter(frame => frame.kind === 'input');
        for (const frame of inputs) {
          try {
            this.#workstation.ingest(stream, frame.record);
          } catch (error) {
            this.#onError(error, { port, stream, offset: frame.offset });
          }
        }
        const end = frames.find(frame => frame.kind === 'end');
        if (!end) break;
        offset = end.next;
        this.#offsets.set(key, offset);
        complete = end.complete || inputs.length === 0;
      }
    }
  }

  start(interval = 500) {
    if (this.#timer) return;
    const loop = async () => {
      if (this.#running) return;
      this.#running = true;
      try {
        await this.tick();
      } catch (error) {
        this.#onError(error, {});
      } finally {
        this.#running = false;
      }
    };
    this.#timer = setInterval(loop, interval);
    this.#timer.unref?.();
    loop();
  }

  stop() {
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = null;
  }
}
