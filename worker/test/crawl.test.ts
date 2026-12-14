import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { makeD1 } from '@tomu-ai/workers-test-kit';
import * as crawlLib from '../../crawl/crawl-lib.mjs';
import * as crawlWorker from '../../crawl/crawl-worker.mjs';
import * as crawlRanges from '../../crawl/crawl-ranges.mjs';
import { CRAWLED_ASSET_PATHS, crawlConfig, routeWithAssets } from '../src/crawl';
import { DIGEST_CRONS } from '../src/scheduled';

// crawl-kit（リポジトリ直下 crawl/。AI クローラー・ボットの訪問の記録）の組み込み。
//   - kit のファイルは編集しない（版がそろっていること・IP 範囲の形式だけを見る）
//   - 設定のずれを止める: run_worker_first に無いアセットは Worker を通らず記録されない
//   - cron の取り違えを止める: crawl-kit の式で週1メールを送らない

const ROOT = new URL('../../', import.meta.url);
const read = (p: string) => readFileSync(new URL(p, ROOT), 'utf8').replace(/\r\n/g, '\n');
const toml = read('worker/wrangler.toml');
const geo = JSON.parse(read('geo/geo.config.json')) as { pages: { path: string }[]; aiCrawlers: { disallowPaths: string[] } };
const MIGRATIONS = fileURLToPath(new URL('crawl/migrations', ROOT));
const RANGES = JSON.parse(read('crawl/crawl-ranges.json'));

/** toml の `key = [ ... ]`（文字列の配列）を読む */
function tomlArray(key: string): string[] {
  const m = toml.match(new RegExp(`^${key} = \\[([\\s\\S]*?)\\]`, 'm'));
  if (!m) throw new Error(`${key} が wrangler.toml に無い`);
  return [...m[1].matchAll(/"([^"]*)"/g)].map((x) => x[1]);
}
const runWorkerFirst = tomlArray('run_worker_first');
const crons = tomlArray('crons');

describe('crawl-kit: kit のファイル', () => {
  it('3 つのファイルの版がそろっている（kit を更新したらここも上げる）', () => {
    expect(crawlLib.VERSION).toBe('0.5.0');
    expect(crawlWorker.VERSION).toBe('0.5.0');
    expect(crawlRanges.VERSION).toBe('0.5.0');
  });

  it('crawl-ranges.json の形式が正しい（--check）', () => {
    const r = spawnSync(process.execPath, ['crawl/crawl-ranges.mjs', 'crawl/crawl-ranges.json', '--check'], {
      cwd: fileURLToPath(ROOT),
      encoding: 'utf8',
    });
    expect(r.status, r.stdout + r.stderr).toBe(0);
  });

  it('マイグレーションは kit の schema.sql と同じ（共有の D1 で同じファイル名として適用済みになる）', () => {
    expect(read('crawl/migrations/0001_crawl_kit.sql')).toBe(read('crawl/schema.sql'));
  });
});

describe('crawl-kit: 設定のずれ', () => {
  it('siteId は pollenia で、設定に誤りがない', () => {
    expect(crawlConfig.siteId).toBe('pollenia');
    expect(crawlLib.checkConfig(crawlConfig).errors).toEqual([]);
  });

  it('disallowPaths は geo.config.json の aiCrawlers.disallowPaths と同じ', () => {
    expect(crawlConfig.disallowPaths).toEqual(geo.aiCrawlers.disallowPaths);
  });

  it('run_worker_first = ダッシュボード + CRAWLED_ASSET_PATHS', () => {
    expect(runWorkerFirst).toEqual([crawlConfig.dashboard!.path, ...CRAWLED_ASSET_PATHS]);
  });

  it('geo の pages と watchFiles はすべて Worker を通る', () => {
    const want = [...geo.pages.map((p) => p.path), ...crawlConfig.watchFiles!];
    expect(want.filter((p) => !CRAWLED_ASSET_PATHS.has(p))).toEqual([]);
  });

  it('suspiciousPaths に実在のアセットが当たらない（frontend/vendor などを誤って記録しない）', () => {
    const cfg = crawlLib.resolveConfig(crawlConfig);
    const ua = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';
    for (const p of [...CRAWLED_ASSET_PATHS, '/vendor/qrcode.mjs', '/src/app.js', '/assets/og.png', '/labels']) {
      expect(crawlLib.buildRecord(cfg, { path: p, ua, ip: '203.0.113.9' }, RANGES), p).toBeNull();
    }
  });

  it('cron: triggers = 週1メールの式 + crawl-kit の式（JST 6:00）', () => {
    expect(crawlConfig.cron).toBe('0 21 * * *');
    expect(crons).toEqual([...DIGEST_CRONS, crawlConfig.cron]);
  });

  it('wrangler.toml: CRAWL_DB は crawl-log で、マイグレーションは crawl/migrations', () => {
    expect(toml).toMatch(/binding = "CRAWL_DB"\ndatabase_name = "crawl-log"\n/);
    expect(toml).toContain('migrations_dir = "../crawl/migrations"');
    expect(crawlConfig.storage?.binding).toBe('CRAWL_DB');
  });

  it('自分の稼働確認（app-health）は記録しないが、スキャンのパスは記録する', () => {
    const cfg = crawlLib.resolveConfig(crawlConfig);
    const ua = 'app-health/0.1 (local check)';
    expect(crawlLib.buildRecord(cfg, { path: '/', ua, ip: '203.0.113.9' }, RANGES)).toBeNull();
    expect(crawlLib.buildRecord(cfg, { path: '/.env', ua, ip: '203.0.113.9' }, RANGES)?.suspicious).toBe(1);
  });

  it('プライバシーポリシーに、記録すること・ブラウザは記録しないこと・保存期間が書いてある', () => {
    const html = read('frontend/legal/privacy.html');
    expect(html).toContain('通常のブラウザでのご利用は記録しません');
    expect(html, 'retentionDays を変えたらポリシーも直す').toContain(`${crawlConfig.retentionDays} 日を過ぎたものから自動で削除します`);
  });
});

// ------------------------------------------------------------------ 本物の入口（src/index.ts）

const { default: worker } = await import('../src/index');

type Fetch = (request: Request, env: unknown, ctx: ExecutionContext) => Promise<Response>;
const assets = { fetch: vi.fn(async (req: Request) => new Response(`asset ${new URL(req.url).pathname}`, { status: 200 })) };
// Hono は各リクエストで接続を用意する（最初のクエリまで接続しない）。この test のルートはクエリしない
const NO_DB = 'postgres://test@127.0.0.1:1/none';
const BOT = { 'user-agent': 'GPTBot/1.4', 'cf-connecting-ip': '203.0.113.9' };
const BROWSER = { 'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0 Safari/537.36' };

async function send(env: Record<string, unknown>, url: string, headers: Record<string, string> = {}) {
  const tasks: Promise<unknown>[] = [];
  const ctx = { waitUntil: (p: Promise<unknown>) => tasks.push(p), passThroughOnException() {} } as unknown as ExecutionContext;
  const res = await (worker.fetch as unknown as Fetch)(new Request(url, { headers }), env, ctx);
  await Promise.all(tasks);
  return res;
}
const rows = async (db: D1Database) =>
  (await db.prepare('SELECT path, bot, category, verify, disallowed, suspicious FROM crawl_log ORDER BY id').all()).results;

describe('crawl-kit: 記録（src/index.ts の fetch）', () => {
  it('Worker を通したページはアセットの応答をそのまま返し、ボットだけ記録する', async () => {
    const env = { ASSETS: assets, DATABASE_URL: NO_DB, CRAWL_DB: makeD1({ migrationsDir: MIGRATIONS }) };
    const res = await send(env, 'https://pollenia.tomu-ai.dev/llms.txt', BOT);
    expect(await res.text()).toBe('asset /llms.txt');
    await send(env, 'https://pollenia.tomu-ai.dev/', BROWSER);
    expect(await rows(env.CRAWL_DB)).toEqual([
      { path: '/llms.txt', bot: 'GPTBot', category: 'training', verify: 'unverified', disallowed: 0, suspicious: 0 },
    ]);
  });

  it('/.env は Hono の 404 のまま、suspicious として記録する', async () => {
    const env = { ASSETS: assets, DATABASE_URL: NO_DB, CRAWL_DB: makeD1({ migrationsDir: MIGRATIONS }) };
    const res = await send(env, 'https://pollenia.tomu-ai.dev/.env', { 'user-agent': 'curl/8.0' });
    expect(res.status).toBe(404);
    expect(await rows(env.CRAWL_DB)).toMatchObject([{ path: '/.env', bot: 'curl', suspicious: 1 }]);
  });

  it('robots.txt で止めた /api/ にボットが来たら disallowed の印を付ける（クエリは保存しない）', async () => {
    const env = { ASSETS: assets, DATABASE_URL: NO_DB, CRAWL_DB: makeD1({ migrationsDir: MIGRATIONS }) };
    await send(env, 'https://pollenia.tomu-ai.dev/api/health?token=secret', BOT);
    expect(await rows(env.CRAWL_DB)).toMatchObject([{ path: '/api/health', disallowed: 1 }]);
  });

  it('ダッシュボード: パスワード未設定なら 404、誤ったパスワードは 401 で suspicious として記録する', async () => {
    const env = { ASSETS: assets, DATABASE_URL: NO_DB, CRAWL_DB: makeD1({ migrationsDir: MIGRATIONS }) };
    expect((await send(env, 'https://pollenia.tomu-ai.dev/__crawl')).status).toBe(404);
    const withToken = { ...env, CRAWL_TOKEN: 'x'.repeat(32) };
    const bad = await send(withToken, 'https://pollenia.tomu-ai.dev/__crawl', {
      authorization: 'Basic ' + btoa('crawl:guess'),
      'user-agent': 'curl/8.0',
      'cf-connecting-ip': '203.0.113.9',
    });
    expect(bad.status).toBe(401);
    expect(await rows(env.CRAWL_DB)).toMatchObject([{ path: '/__crawl', suspicious: 1 }]);
    const ok = await send(withToken, 'https://pollenia.tomu-ai.dev/__crawl?format=json', {
      authorization: 'Basic ' + btoa('crawl:' + 'x'.repeat(32)),
    });
    expect(ok.status).toBe(200);
  });

  it('POST の / はアセットに渡さない（ページの取得だけを Worker で返す）', async () => {
    const seen: string[] = [];
    const handler = routeWithAssets(async (req) => (seen.push(req.method), new Response('app')));
    const env = { ASSETS: assets } as never;
    await handler(new Request('https://pollenia.tomu-ai.dev/', { method: 'POST' }), env, {} as ExecutionContext);
    expect(seen).toEqual(['POST']);
  });
});

describe('crawl-kit: cron（src/index.ts の scheduled）', () => {
  it('Discord へのまとめは crawl-kit の式のときだけ、週1メールは DIGEST_CRONS のときだけ', async () => {
    const discord: unknown[] = [];
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
      if (String(url).startsWith('https://discord.com/')) discord.push(url);
      return new Response(null, { status: 204 });
    });
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      // メールの設定が無いので、週1メールは「設定がありません」を出して終わる（= 動いたかが分かる）
      const env = {
        CRAWL_DB: makeD1({ migrationsDir: MIGRATIONS }),
        CRAWL_DISCORD_WEBHOOK: 'https://discord.com/api/webhooks/123/test-token',
      };
      const result: Record<string, { discord: number; digest: boolean }> = {};
      for (const cron of crons) {
        discord.length = 0;
        errors.mockClear();
        const tasks: Promise<unknown>[] = [];
        const ctx = { waitUntil: (p: Promise<unknown>) => tasks.push(Promise.resolve(p).catch(() => {})) } as unknown as ExecutionContext;
        await worker.scheduled!({ cron } as ScheduledController, env as never, ctx);
        await Promise.all(tasks);
        const digest = errors.mock.calls.some((c) => String(c[0]).startsWith('task digest skipped'));
        result[cron] = { discord: discord.length, digest };
      }
      expect(result).toEqual({
        '0 23 * * SUN': { discord: 0, digest: true },
        '0 0-11 * * MON': { discord: 0, digest: true },
        '0 21 * * *': { discord: 1, digest: false },
      });
    } finally {
      fetchMock.mockRestore();
      errors.mockRestore();
    }
  });
});
