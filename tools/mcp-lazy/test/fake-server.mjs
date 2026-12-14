// Faux serveur MCP stdio pour les tests de mcp-lazy.
// FAKE_LOG : fichier journal ; FAKE_VARIANT=2 : ajoute un outil ; FAKE_CRASH_ON_CALL=1 : plante sur tools/call.
import fs from 'node:fs';
import readline from 'node:readline';
import { spawn } from 'node:child_process';

const LOG = process.env.FAKE_LOG;
const variant = process.env.FAKE_VARIANT || '1';
const crashOnCall = process.env.FAKE_CRASH_ON_CALL === '1';
const log = (line) => LOG && fs.appendFileSync(LOG, `${line}\n`);

// Petit-enfant : sert à vérifier que tout l'arbre meurt avec le proxy.
const grandchild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
log(`SPAWN ${process.pid} GRANDCHILD ${grandchild.pid}`);

const send = (msg) => process.stdout.write(`${JSON.stringify(msg)}\n`);
const baseTool = { name: 'echo', description: 'echo', inputSchema: { type: 'object', properties: { text: { type: 'string' } } } };
const tools = variant === '2' ? [baseTool, { name: 'shout', description: 'v2', inputSchema: { type: 'object' } }] : [baseTool];

readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const msg = JSON.parse(line);
  log(`RECV ${msg.method || 'response'} ${JSON.stringify(msg.id ?? null)}`);
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: msg.params.protocolVersion, capabilities: { tools: { listChanged: true } }, serverInfo: { name: 'fake', version: variant }, instructions: 'fake instructions' } });
  } else if (msg.method === 'tools/list') {
    send({ jsonrpc: '2.0', id: msg.id, result: { tools } });
  } else if (msg.method === 'tools/call') {
    if (crashOnCall) process.exit(3);
    send({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: `echo:${msg.params.arguments.text}` }] } });
  } else if (msg.method && msg.id !== undefined) {
    send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'méthode inconnue' } });
  }
}).on('close', () => process.exit(0));
