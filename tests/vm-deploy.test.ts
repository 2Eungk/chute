import { it, expect } from 'vitest';
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadPlan, planReport, runSetup, type Exec } from '../src/cli/vm-setup';
import { redactToken, splitTokenOut } from '../src/cli/chute';
import { runDoctor } from '../src/cli/doctor';

const root = process.cwd();

it('매니페스트가 마이그레이션·보호 경로와 어긋나지 않는다', () => {
  const plan = loadPlan(root);
  expect(plan.migrations).toEqual(readdirSync(join(root, 'migrations')).sort());
  const access = plan.resources.find((r) => r.kind === 'access') as { protectedPaths: string[] };
  expect(access.protectedPaths).toEqual(['/api/human/*', '/api/admin/*', '/oauth/authorize', '/app/*']);
  expect(plan.unverified.length).toBeGreaterThan(0);
});

it('dry-run 계획에 비밀값이 없고 SHA가 묶인다', () => {
  const report = planReport(loadPlan(root), 'chute.example.com', 'abc123');
  expect(report.approvedSha).toBe('abc123');
  expect(JSON.stringify(report)).not.toContain('CHUTE_SECRET_');
});

it('셋업은 멱등하고 승인 SHA가 다르면 멈춘다', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'chute-vm-'));
  writeFileSync(join(dir, 'install-plan.json'), readFileSync(join(root, 'install-plan.json')));
  const calls: string[] = [];
  const exec: Exec = async (cmd, args) => {
    calls.push(cmd + ' ' + args.join(' '));
    if (cmd === 'git') return { code: 0, stdout: 'sha1\n' };
    if (args.includes('list')) return { code: 0, stdout: '[{"name":"chute-db"}]' };
    return { code: 0, stdout: '[]' };
  };
  const fetchFn = async () => new Response(JSON.stringify({ result: [] }), { status: 200 });
  const env = { CF_API_TOKEN: 'x', CF_ACCOUNT_ID: 'a', CHUTE_SECRET_ACCESS_TEAM_DOMAIN: 't', CHUTE_SECRET_ACCESS_AUD: 'u', CHUTE_SECRET_ALLOWED_HUMAN_EMAIL: 'e', CHUTE_SECRET_ACCESS_SERVICE_TOKEN_ID: 'i' };
  const opts = { cwd: dir, domain: 'chute.example.com', approvedSha: 'sha1', statePath: join(dir, 'state.json'), env, exec, fetchFn: fetchFn as typeof fetch };
  const first = await runSetup(opts);
  expect(first.done).toEqual(['d1', 'migrations', 'access', 'deploy', 'secrets']);
  const before = calls.length;
  await runSetup(opts);
  expect(calls.length).toBe(before + 1); // git 확인만 다시 한다
  await expect(runSetup({ ...opts, approvedSha: 'other' })).rejects.toThrow('다름');
  expect(readFileSync(join(dir, 'state.json'), 'utf8')).not.toContain('CHUTE_SECRET');
});

it('--token-out은 토큰을 stdout에서 뺀다', () => {
  expect(splitTokenOut(['add', 'w1', 'mcp', '--token-out', '/tmp/t'])).toEqual({ argv: ['add', 'w1', 'mcp'], tokenOut: '/tmp/t' });
  const r = redactToken(JSON.stringify({ id: 'w1', token: 'secret-value' }));
  expect(r.token).toBe('secret-value');
  expect(r.stdout).not.toContain('secret-value');
});

it('doctor 원격 모드는 wrangler 없이 주소만으로 점검한다', async () => {
  const checks = await runDoctor({
    cwd: root, remoteOnly: true,
    env: { CHUTE_URL: 'https://chute.example.com' },
    exec: async () => { throw new Error('wrangler를 부르면 안 됨'); },
    fetch: async () => new Response('{}', { status: 200, headers: { 'chute-contract': '1' } }),
  });
  expect(checks.some((c) => c.id === 'deploy.discovery')).toBe(true);
  expect(checks.find((c) => c.id === 'migrations.remote')?.status).toBe('skip');
});
