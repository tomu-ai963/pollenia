// crawl-kit（リポジトリ直下 crawl/。AI クローラー・ボットの訪問の記録）の組み込み。
//
// - 記録するのは、ボットと判定したアクセスと suspiciousPaths（/.env など）へのアクセスだけ。
//   ブラウザのアクセスは保存しない。保存先は D1 crawl-log（ほかのアプリと siteId で共有）
// - 静的アセットに一致したパスは Worker を通らない（記録されない）ので、ボットに読ませたいページと
//   AI 向けのファイルだけ wrangler.toml の assets.run_worker_first に入れて Worker を通す。
//   届いたものは env.ASSETS.fetch でアセットに渡す（応答と _headers は変わらない）
// - /.env などアセットに無いパスは、もともと Worker（Hono の 404）に届くので run_worker_first は不要
// - kit のファイル（crawl/*.mjs）は編集しない。設定は crawl/crawl.config.json だけ
import crawlConfigJson from '../../crawl/crawl.config.json';
import type { CrawlConfig } from '../../crawl/crawl-lib.mjs';
import type { Env } from './env';

// JSON の import は文字列が string に広がる（dashboard.sites の 'self' | 'all' に合わない）。
// 中身は crawl-kit が起動時に検査し、誤りがあれば wrangler dev の時点でエラーになる
export const crawlConfig = crawlConfigJson as CrawlConfig;

/**
 * Worker を通してアセットを返すパス。**wrangler.toml の run_worker_first（/__crawl 以外）と同じにする**
 * （test/crawl.test.ts が突き合わせる）。geo.config.json の pages と crawl.config.json の watchFiles
 */
export const CRAWLED_ASSET_PATHS: ReadonlySet<string> = new Set([
  '/',
  '/gallery',
  '/legal/terms',
  '/legal/privacy',
  '/legal/tokushoho',
  '/robots.txt',
  '/llms.txt',
  '/llms-full.txt',
  '/sitemap.xml',
]);

type FetchHandler = (request: Request, env: Env, ctx: ExecutionContext) => Response | Promise<Response>;

/** run_worker_first で Worker に来たページはアセットに、それ以外（API など）は app に渡す */
export function routeWithAssets(app: FetchHandler): FetchHandler {
  return (request, env, ctx) => {
    const { pathname } = new URL(request.url);
    if (env.ASSETS && (request.method === 'GET' || request.method === 'HEAD') && CRAWLED_ASSET_PATHS.has(pathname)) {
      return env.ASSETS.fetch(request);
    }
    return app(request, env, ctx);
  };
}
