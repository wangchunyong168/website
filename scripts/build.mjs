// 根据 data/*.json 生成每条内容的独立页面、sitemap.xml、rss.xml、robots.txt
// 用法: SITE_URL=https://example.com node scripts/build.mjs
import { readFile, writeFile, mkdir, rm } from 'node:fs/promises';

const ROOT = new URL('../', import.meta.url);
const SITE = (process.env.SITE_URL || 'https://wangchunyong.tech').replace(/\/$/, '');
const SITE_NAME = 'AI 前沿速递';

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const read = async (n) => JSON.parse(await readFile(new URL(`data/${n}.json`, ROOT), 'utf-8'));

const [github, news, papers, meta] = await Promise.all(['github', 'news', 'papers', 'meta'].map(read));

// 统一成同一结构
const items = [
  ...github.map((r) => ({
    slug: r.slug, kind: 'GitHub 项目', title: r.name, source: r.url, date: r.created,
    desc: r.description || `${r.name} 是近期热门的 AI 开源项目。`,
    facts: [`⭐ ${r.stars.toLocaleString()} stars`, r.language, ...r.topics],
  })),
  ...news.map((n) => ({
    slug: n.slug, kind: '行业热议', title: n.title, source: n.url, date: n.created,
    desc: `Hacker News 上获得 ${n.points} 点赞、${n.comments} 条评论的讨论。`,
    facts: [`▲ ${n.points}`, `💬 ${n.comments}`], discussion: n.discussion,
  })),
  ...papers.map((p) => ({
    slug: p.slug, kind: 'arXiv 论文', title: p.title, source: p.url, date: p.created,
    desc: p.summary + '…', facts: [p.authors.join(', ')],
  })),
];

function page(it) {
  const canonical = `${SITE}/items/${it.slug}.html`;
  const ld = {
    '@context': 'https://schema.org', '@type': 'Article', headline: it.title.slice(0, 110),
    description: it.desc, datePublished: it.date, mainEntityOfPage: canonical,
    publisher: { '@type': 'Organization', name: SITE_NAME },
  };
  const facts = it.facts.filter(Boolean).map((f) => `<span>${esc(f)}</span>`).join('');
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${esc(it.title)} - ${SITE_NAME}</title>
  <meta name="description" content="${esc(it.desc.slice(0, 160))}">
  <link rel="canonical" href="${canonical}">
  <meta property="og:title" content="${esc(it.title)}">
  <meta property="og:description" content="${esc(it.desc.slice(0, 160))}">
  <meta property="og:type" content="article">
  <meta property="og:url" content="${canonical}">
  <link rel="alternate" type="application/rss+xml" title="${SITE_NAME}" href="${SITE}/rss.xml">
  <link rel="stylesheet" href="../css/style.css">
  <script type="application/ld+json">${JSON.stringify(ld).replace(/</g, '\\u003c')}</script>
</head>
<body>
  <header class="site-header">
    <nav class="nav container">
      <a href="../index.html" class="logo">${SITE_NAME}</a>
      <ul class="nav-links">
        <li><a href="../index.html">首页</a></li>
        <li><a href="../calendar.html">四代日历</a></li>
        <li><a href="../about.html">关于</a></li>
      </ul>
    </nav>
  </header>
  <main>
    <article class="page container">
      <p class="kind">${esc(it.kind)}</p>
      <h1>${esc(it.title)}</h1>
      <div class="meta">${facts}<span>${esc(it.date.slice(0, 10))}</span></div>
      <p class="lead">${esc(it.desc)}</p>
      <p><a class="btn" href="${esc(it.source)}" target="_blank" rel="noopener noreferrer">查看原文 →</a>${
        it.discussion ? ` <a href="${esc(it.discussion)}" target="_blank" rel="noopener noreferrer">参与讨论</a>` : ''}</p>
      <p><a href="../index.html">← 返回最新列表</a></p>
    </article>
  </main>
  <footer class="site-footer"><div class="container"><p>数据来源：GitHub、Hacker News、arXiv · ${SITE_NAME}</p></div></footer>
  <!-- Cloudflare Web Analytics --><script type='module' src='https://static.cloudflareinsights.com/beacon.min.js' data-cf-beacon='{"token": "a3717aa5c068451c9755da24579cf321"}'></script><!-- End Cloudflare Web Analytics -->
</body>
</html>
`;
}

const dir = new URL('items/', ROOT);
await rm(dir, { recursive: true, force: true });
await mkdir(dir, { recursive: true });
await Promise.all(items.map((it) => writeFile(new URL(`${it.slug}.html`, dir), page(it))));

const lastmod = meta.updated;
const urls = [
  { loc: `${SITE}/`, lastmod },
  { loc: `${SITE}/about.html`, lastmod },
  { loc: `${SITE}/calendar.html`, lastmod },
  ...items.map((it) => ({ loc: `${SITE}/items/${it.slug}.html`, lastmod: it.date })),
];
await writeFile(new URL('sitemap.xml', ROOT),
  `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${
    urls.map((u) => `  <url><loc>${esc(u.loc)}</loc><lastmod>${u.lastmod}</lastmod></url>`).join('\n')}\n</urlset>\n`);

const rssItems = [...items].sort((a, b) => b.date.localeCompare(a.date)).slice(0, 50);
await writeFile(new URL('rss.xml', ROOT),
  `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0"><channel>
  <title>${SITE_NAME}</title><link>${SITE}/</link>
  <description>GitHub 热门 AI 项目、行业热议与 arXiv 最新论文</description><language>zh-CN</language>
${rssItems.map((it) => `  <item><title>${esc(it.title)}</title><link>${SITE}/items/${it.slug}.html</link><guid>${SITE}/items/${it.slug}.html</guid><pubDate>${new Date(it.date).toUTCString()}</pubDate><description>${esc(it.desc)}</description></item>`).join('\n')}
</channel></rss>
`);

await writeFile(new URL('robots.txt', ROOT), `User-agent: *\nAllow: /\n\nSitemap: ${SITE}/sitemap.xml\n`);
console.log(`built ${items.length} pages`);
