#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { Workstation } from '../src/workstation.mjs';
import { startServer } from '../src/http.mjs';
import { TerminalPoller, commandTerminal, pollTerminal } from '../src/terminals.mjs';
import { LedgerError } from '../src/facts.mjs';

function usage() {
  return `用法：
  node bin/workstation.mjs serve [--port 0] [--ledger ledger.jsonl]
       [--terminal 9001:scan,9002:print,...] [--interval 500]
  node bin/workstation.mjs feed <inputs.json> [--ledger ledger.jsonl]
  node bin/workstation.mjs poll <port> <stream> [--offset 0] [--limit 100]
  node bin/workstation.mjs command <port> <id> <type> [--data JSON]
  node bin/workstation.mjs tail <port> <stream> [--interval 500] [--ledger ledger.jsonl]

环境变量 WORKSTATION_PORT、WORKSTATION_LEDGER 可替代对应参数。`;
}

function parseArgs(argv) {
  const args = { _: [] };
  for (let index = 0; index < argv.length; index++) {
    const token = argv[index];
    if (token.startsWith('--')) {
      const [key, inline] = token.slice(2).split('=', 2);
      args[key] = inline ?? argv[++index];
    } else {
      args._.push(token);
    }
  }
  return args;
}

function numberArg(value, name, fallback, max = Number.MAX_SAFE_INTEGER) {
  if (value === undefined) return fallback;
  const number = Number(value);
  if (!Number.isInteger(number) || number < 0 || number > max) {
    throw new Error(`${name} 须为 0 到 ${max} 的整数`);
  }
  return number;
}

async function serve(args) {
  const port = numberArg(args.port ?? process.env.WORKSTATION_PORT, 'port', 0);
  const file = args.ledger ?? process.env.WORKSTATION_LEDGER ?? null;
  const workstation = await Workstation.open(file);
  const pollers = [];
  if (args.terminal) {
    const terminals = String(args.terminal).split(',').map(spec => {
      const [portPart, stream] = spec.split(':');
      if (!stream) throw new Error('--terminal 须为 port:stream，可用逗号分隔多个');
      return { port: numberArg(portPart, 'terminal port', undefined, 65535), stream };
    });
    const poller = new TerminalPoller(workstation, terminals, {
      onError: (error, context) => console.error(JSON.stringify({
        error: error.message, ...context,
      })),
    });
    poller.start(numberArg(args.interval, 'interval', 500));
    pollers.push(poller);
  }
  const server = await startServer(workstation, { port });
  const address = server.address();
  console.log(JSON.stringify({ port: address.port, ledger: file, version: workstation.version }));
  const shutdown = () => {
    for (const poller of pollers) poller.stop();
    server.close(() => workstation.ledger.flush().then(() => process.exit(0)));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

async function feed(args) {
  const file = args._[1];
  if (!file) throw new Error('需要资料文件');
  const input = JSON.parse(await readFile(file, 'utf8'));
  const workstation = await Workstation.open(args.ledger ?? process.env.WORKSTATION_LEDGER ?? null);
  const streams = ['jobs', 'print', 'scan', 'anchors', 'bins', 'inspection', 'changes',
    'spoolWire', 'cartonWire', 'powerWire', 'controllerWire'];
  const summary = {};
  for (const stream of streams) {
    if (!Array.isArray(input[stream])) continue;
    for (const record of input[stream]) {
      try {
        const outcome = workstation.ingest(stream, record);
        const bucket = summary[stream] ?? (summary[stream] = { accepted: 0, duplicate: 0, released: 0 });
        if (outcome.duplicate) bucket.duplicate += 1;
        else {
          bucket.accepted += 1;
          bucket.released += outcome.released.length;
        }
      } catch (error) {
        if (!(error instanceof LedgerError)) throw error;
        console.log(JSON.stringify({ stream, error: error.code, message: error.message }));
      }
    }
  }
  await workstation.ledger.flush();
  console.log(JSON.stringify({ summary, version: workstation.version }, null, 2));
}

async function poll(args) {
  const [, port, stream] = args._;
  if (!port || !stream) throw new Error('需要终端端口与流名');
  const frames = await pollTerminal({
    port: numberArg(port, 'port', undefined, 65535), stream,
    offset: numberArg(args.offset, 'offset', 0),
    limit: numberArg(args.limit, 'limit', 100),
  });
  for (const frame of frames) console.log(JSON.stringify(frame));
}

async function command(args) {
  const [, port, id, type] = args._;
  if (!port || !id || !type) throw new Error('需要终端端口、命令 id 与类型');
  const data = args.data ? JSON.parse(args.data) : {};
  console.log(JSON.stringify(await commandTerminal({
    port: numberArg(port, 'port', undefined, 65535), id, data: { type, ...data },
  })));
}

async function tail(args) {
  const [, port, stream] = args._;
  if (!port || !stream) throw new Error('需要终端端口与流名');
  const workstation = await Workstation.open(args.ledger ?? process.env.WORKSTATION_LEDGER ?? null);
  const poller = new TerminalPoller(workstation, [{
    port: numberArg(port, 'port', undefined, 65535), stream,
  }], {
    onError: (error, context) => console.error(JSON.stringify({
      error: error.message, ...context,
    })),
  });
  poller.start(numberArg(args.interval, 'interval', 500));
  process.on('SIGINT', () => {
    poller.stop();
    workstation.ledger.flush().finally(() => process.exit(0));
  });
  setInterval(() => console.log(JSON.stringify({ version: workstation.version })), 10000).unref();
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const [action] = args._;
  if (action === 'serve') await serve(args);
  else if (action === 'feed') await feed(args);
  else if (action === 'poll') await poll(args);
  else if (action === 'command') await command(args);
  else if (action === 'tail') await tail(args);
  else {
    console.log(usage());
    if (action && action !== 'help' && action !== '--help') process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    console.error(error instanceof LedgerError ? `${error.code}: ${error.message}` : error.message);
    process.exitCode = 1;
  });
}
