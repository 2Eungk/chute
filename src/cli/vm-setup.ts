/// <reference types="node" />
// VM 배포 셋업: 승인된 커밋만, 멱등하게, 비밀값은 출력하지 않는다.
// --dry-run이면 계획만 출력한다. 실제 실행은 CHUTE_APPROVED_SHA가 현재 HEAD와 같을 때만 한다.
// 상태 파일에는 자원 이름과 완료 단계만 남긴다(비밀값 없음).
import { execFile } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export interface InstallPlan {
  schema: number;
  release: { tag: string; sha: string | null };
  resources: Array<Record<string, unknown>>;
  migrations: string[];
  secrets: { required: string[]; generated: string[]; optional: string[] };
  unverified: string[];
}
export interface SetupState { approvedSha: string; domain: string; done: string[]; resources: Record<string, string>; }
export type Exec = (cmd: string, args: string[], input?: string) => Promise<{ code: number; stdout: string }>;

export const STEPS = ['d1', 'migrations', 'access', 'deploy', 'secrets'] as const;

export function loadPlan(cwd: string): InstallPlan {
  return JSON.parse(readFileSync(join(cwd, 'install-plan.json'), 'utf8')) as InstallPlan;
}

export function planReport(plan: InstallPlan, domain: string, sha: string) {
  return {
    releaseTag: plan.release.tag,
    approvedSha: sha,
    domain,
    creates: plan.resources,
    migrations: plan.migrations,
    secretNames: [...plan.secrets.required, ...plan.secrets.generated],
    steps: [...STEPS],
    unverified: plan.unverified,
  };
}

export function loadState(path: string, sha: string, domain: string): SetupState {
  if (existsSync(path)) {
    const s = JSON.parse(readFileSync(path, 'utf8')) as SetupState;
    if (s.approvedSha !== sha) throw new Error('상태 파일의 승인 SHA와 다름: 다시 승인받아라');
    return s;
  }
  return { approvedSha: sha, domain, done: [], resources: {} };
}
const saveState = (path: string, s: SetupState) => writeFileSync(path, JSON.stringify(s, null, 2) + '\n');

export const realExec: Exec = (cmd, args, input) =>
  new Promise((resolve) => {
    const child = execFile(cmd, args, { timeout: 120_000, maxBuffer: 8 * 1024 * 1024 }, (error, stdout) => {
      resolve({ code: error ? (typeof error.code === 'number' ? error.code : 1) : 0, stdout: String(stdout ?? '') });
    });
    if (input !== undefined) child.stdin?.end(input);
  });

async function must(exec: Exec, cmd: string, args: string[], input?: string) {
  const r = await exec(cmd, args, input);
  if (r.code !== 0) throw new Error(cmd + ' ' + args.join(' ') + ' 실패 (exit ' + r.code + ')');
  return r.stdout;
}

export async function runSetup(opts: {
  cwd: string; domain: string; approvedSha: string; statePath: string;
  env: Record<string, string | undefined>; exec: Exec; fetchFn?: typeof fetch;
}): Promise<SetupState> {
  const { cwd, domain, approvedSha, statePath, env, exec } = opts;
  const head = (await must(exec, 'git', ['-C', cwd, 'rev-parse', 'HEAD'])).trim();
  if (head !== approvedSha) throw new Error('승인된 SHA와 현재 코드가 다름: 검사와 승인을 다시 해라');
  const plan = loadPlan(cwd);
  const state = loadState(statePath, approvedSha, domain);
  const wrangler = (args: string[], input?: string) => must(exec, 'npx', ['--no-install', 'wrangler', ...args], input);
  const step = async (name: string, fn: () => Promise<void>) => {
    if (state.done.includes(name)) return;
    await fn();
    state.done.push(name);
    saveState(statePath, state);
  };

  await step('d1', async () => {
    const list = await wrangler(['d1', 'list', '--json']);
    if (!list.includes('"chute-db"')) await wrangler(['d1', 'create', 'chute-db']);
    state.resources.d1 = 'chute-db';
  });
  await step('migrations', async () => {
    // wrangler가 적용된 마이그레이션을 건너뛰므로 다시 실행해도 안전하다.
    await wrangler(['d1', 'migrations', 'apply', 'chute-db', '--remote']);
  });
  await step('access', async () => {
    // Access 앱 생성은 Cloudflare API로 한다. 권한이 없으면 여기서 멈추고 보고한다(미확인 항목).
    const token = env.CF_API_TOKEN;
    const account = env.CF_ACCOUNT_ID;
    if (!token || !account) throw new Error('CF_API_TOKEN/CF_ACCOUNT_ID가 없어 Access 단계를 못 함: 커넥터 권한 확인 필요(미확인)');
    const fetchFn = opts.fetchFn ?? fetch;
    const api = 'https://api.cloudflare.com/client/v4/accounts/' + account + '/access/apps';
    const headers = { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' };
    const existing = await (await fetchFn(api, { headers })).json() as { result?: Array<{ domain?: string }> };
    const have = new Set((existing.result ?? []).map((a) => a.domain));
    const access = plan.resources.find((r) => r.kind === 'access') as { protectedPaths: string[] };
    for (const path of access.protectedPaths) {
      const appDomain = domain + path;
      if (have.has(appDomain)) continue;
      const res = await fetchFn(api, {
        method: 'POST', headers,
        body: JSON.stringify({ name: 'chute ' + path, domain: appDomain, type: 'self_hosted', session_duration: '24h' }),
      });
      if (!res.ok) throw new Error('Access 앱 생성 실패 (' + path + ', HTTP ' + res.status + '): 정책·서비스 토큰은 아직 안 만들었으니 여기서 멈춘다');
    }
    state.resources.access = access.protectedPaths.join(',');
  });
  await step('deploy', async () => { await wrangler(['deploy']); });
  await step('secrets', async () => {
    const listed = await wrangler(['secret', 'list']);
    for (const name of plan.secrets.required) {
      if (listed.includes('"' + name + '"')) continue;
      const value = env['CHUTE_SECRET_' + name];
      if (!value) throw new Error(name + ' 값이 환경에 없음: 비밀 저장소에서 넣어라(채팅 금지)');
      await wrangler(['secret', 'put', name], value);
    }
    for (const name of plan.secrets.generated) {
      if (listed.includes('"' + name + '"')) continue;
      const { randomBytes } = await import('node:crypto');
      await wrangler(['secret', 'put', name], randomBytes(32).toString('base64'));
    }
  });
  return state;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const get = (flag: string) => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : undefined; };
  const domain = get('--domain') ?? process.env.CHUTE_DOMAIN ?? '';
  const sha = get('--approved-sha') ?? process.env.CHUTE_APPROVED_SHA ?? '';
  if (!domain || !sha) { console.error('사용법: vm-setup --domain chute.example.com --approved-sha <SHA> [--dry-run] [--state <파일>]'); process.exitCode = 2; }
  else if (args.includes('--dry-run')) {
    console.log(JSON.stringify(planReport(loadPlan(process.cwd()), domain, sha), null, 2));
  } else {
    const state = await runSetup({
      cwd: process.cwd(), domain, approvedSha: sha,
      statePath: get('--state') ?? join(process.cwd(), '.chute-vm-state.json'),
      env: process.env, exec: realExec,
    });
    console.log(JSON.stringify({ done: state.done, resources: state.resources }, null, 2));
  }
}
