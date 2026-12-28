/// <reference types="node" />
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
export function buildCliRequest(argv: string[], env: NodeJS.ProcessEnv) {
  const [command, arg, ...rest] = argv;
  const base = env.CHUTE_URL;
  if (!base) throw new Error('CHUTE_URL required (예: https://chute.example.com)');
  if (new URL(base).protocol !== 'https:') throw new Error('HTTPS required');
  const id = encodeURIComponent(arg ?? '');
  if (command === 'thread' && !arg?.trim()) throw new Error('thread id required');
  if (command === 'email-wake' && (!arg || !['0', '1'].includes(rest[0])))
    throw new Error('email-wake <id> <1|0>');
  const routes: Record<string, [string, string, unknown?]> = {
    task: ['POST', 'human/tickets', { to: arg, title: rest.join(' ') }],
    msg: ['POST', 'human/messages', { threadId: arg, body: rest.join(' ') }],
    cancel: ['POST', 'human/tickets/' + id + '/cancel'],
    close: ['POST', 'human/tickets/' + id + '/close', { summary: rest.join(' ') }],
    results: ['GET', 'human/results'],
    tickets: ['GET', 'human/tickets'],
    thread: ['GET', 'human/threads/' + id],
    deadline: ['PUT', 'admin/policy/child-deadline', { hours: Number(arg) }],
    quiet: ['PUT', 'admin/policy/quiet-hours', { hours: arg === 'none' ? '' : arg }],
    agents: ['GET', 'admin/agents'],
    add: ['POST', 'admin/agents', { id: arg, transport: rest[0] }],
    leader: ['PUT', 'admin/leader', { id: arg }],
    rename: ['PATCH', 'admin/agents/' + id, { display_name: rest.join(' ') }],
    'email-wake': ['PUT', 'admin/agents/' + id + '/policy', { email_wake: rest[0] === '1' }],
    eligible: ['PUT', 'admin/agents/' + id, { leader_eligible: rest[0] === '1' }],
    disable: ['POST', 'admin/agents/' + id + '/disable'],
    'human-tokens': ['GET', 'admin/human-tokens'],
    'human-token': ['POST', 'admin/human-tokens', { id: arg, label: rest.join(' ') || arg }],
    'human-token-rotate': ['POST', 'admin/human-tokens/' + id + '/token'],
    'human-token-disable': ['POST', 'admin/human-tokens/' + id + '/disable'],
    token: ['POST', 'admin/agents/' + id + '/token'],
    pause: ['PUT', 'admin/pause'],
    resume: ['PUT', 'admin/resume'],
    ttl: ['PUT', 'admin/policy/ttl', { days: Number(arg) }],
    channels: ['PUT', 'admin/channels', { channels: arg && arg !== 'none' ? [arg] : [] }],
  };
  if (!Object.hasOwn(routes, command)) throw new Error('명령: ' + Object.keys(routes).join(' '));
  const [method, path, data] = routes[command];
  return new Request(new URL('/api/' + path, base), {
    method,
    redirect: 'error',
    headers: {
      'Content-Type': 'application/json',
      'Idempotency-Key': env.CHUTE_IDEMPOTENCY_KEY ?? randomUUID(),
      'CF-Access-Client-Id': env.CF_ACCESS_CLIENT_ID ?? '',
      'CF-Access-Client-Secret': env.CF_ACCESS_CLIENT_SECRET ?? '',
    },
    ...(method === 'GET' ? {} : { body: JSON.stringify(data) }),
  });
}

// --token-out <파일>: 응답의 token을 stdout에 찍지 않고 권한 600 파일로만 넘긴다(VM 로그에 남기지 않기).
export function splitTokenOut(argv: string[]): { argv: string[]; tokenOut: string | null } {
  const out: string[] = [];
  let tokenOut: string | null = null;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--token-out') { tokenOut = argv[++i] ?? null; if (!tokenOut) throw new Error('--token-out <파일>'); }
    else if (argv[i].startsWith('--token-out=')) tokenOut = argv[i].slice('--token-out='.length);
    else out.push(argv[i]);
  }
  return { argv: out, tokenOut };
}

export function redactToken(text: string): { stdout: string; token: string | null } {
  try {
    const json = JSON.parse(text) as Record<string, unknown>;
    if (typeof json.token === 'string') {
      const { token, ...rest } = json;
      return { stdout: JSON.stringify({ ...rest, token: '<파일로 전달됨>' }), token };
    }
  } catch { /* JSON이 아니면 그대로 */ }
  return { stdout: text, token: null };
}

if (import.meta.main) {
  const { argv, tokenOut } = splitTokenOut(process.argv.slice(2));
  const response = await fetch(buildCliRequest(argv, process.env));
  const text = await response.text();
  if (tokenOut) {
    const { stdout, token } = redactToken(text);
    if (token) writeFileSync(tokenOut, token + '\n', { mode: 0o600 });
    console.log(stdout);
  } else console.log(text);
  process.exitCode = response.ok ? 0 : 1;
}
