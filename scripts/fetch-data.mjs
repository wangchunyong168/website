// 从 GitHub / Hacker News / arXiv 抓取最新 AI 内容，写入 data/*.json
// 用法: node scripts/fetch-data.mjs   （可选环境变量 GITHUB_TOKEN 提高 API 限额）
import { mkdir, writeFile } from 'node:fs/promises';

const OUT = new URL('../data/', import.meta.url);
const headers = { 'User-Agent': 'ai-frontier-site' };
const ghHeaders = {
  ...headers,
  Accept: 'application/vnd.github+json',
  ...(process.env.GITHUB_TOKEN ? { Authorization: `Bearer ${process.env.GITHUB_TOKEN}` } : {}),
};

const slugify = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
const daysAgo = (n) => new Date(Date.now() - n * 864e5).toISOString().slice(0, 10);

async function getJson(url, h = headers) {
  const res = await fetch(url, { headers: h });
  if (!res.ok) throw new Error(`${res.status} ${url}`);
  return res.json();
}

// 近 30 天新建、星标增长最快的 AI 仓库
async function fetchGithub() {
  const topics = ['llm', 'ai-agents', 'generative-ai'];
  const results = await Promise.all(
    topics.map((t) => {
      const q = encodeURIComponent(`topic:${t} created:>${daysAgo(30)}`);
      return getJson(
        `https://api.github.com/search/repositories?q=${q}&sort=stars&order=desc&per_page=20`,
        ghHeaders,
      );
    }),
  );
  const byName = new Map(results.flatMap((d) => d.items).map((r) => [r.full_name, r]));
  const items = [...byName.values()].sort((a, b) => b.stargazers_count - a.stargazers_count).slice(0, 30);
  return items.map((r) => ({
    slug: 'gh-' + slugify(r.full_name),
    name: r.full_name,
    url: r.html_url,
    description: r.description,
    stars: r.stargazers_count,
    language: r.language,
    topics: (r.topics || []).slice(0, 5),
    created: r.created_at,
  }));
}

// Hacker News 近 7 天 AI 相关热帖
async function fetchHN() {
  const since = Math.floor(Date.now() / 1000) - 7 * 86400;
  const q = encodeURIComponent('LLM');
  const data = await getJson(
    `https://hn.algolia.com/api/v1/search?query=${q}&tags=story&numericFilters=created_at_i>${since},points>50&hitsPerPage=30`,
  );
  return data.hits
    .sort((a, b) => b.points - a.points)
    .map((h) => ({
      slug: 'hn-' + h.objectID,
      title: h.title,
      url: h.url || `https://news.ycombinator.com/item?id=${h.objectID}`,
      discussion: `https://news.ycombinator.com/item?id=${h.objectID}`,
      points: h.points,
      comments: h.num_comments,
      created: h.created_at,
    }));
}

// arXiv 最新 cs.AI / cs.CL / cs.LG 论文
async function fetchArxiv() {
  const url =
    'https://export.arxiv.org/api/query?search_query=cat:cs.AI+OR+cat:cs.CL+OR+cat:cs.LG' +
    '&sortBy=submittedDate&sortOrder=descending&max_results=30';
  const xml = await (await fetch(url, { headers })).text();
  const pick = (s, tag) => (s.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`)) || [])[1]?.replace(/\s+/g, ' ').trim();
  return [...xml.matchAll(/<entry>([\s\S]*?)<\/entry>/g)].map(([, e]) => ({
    slug: 'arxiv-' + slugify(pick(e, 'id').split('/abs/')[1] || pick(e, 'id')),
    title: pick(e, 'title'),
    url: pick(e, 'id'),
    summary: (pick(e, 'summary') || '').slice(0, 280),
    authors: [...e.matchAll(/<name>([^<]*)<\/name>/g)].slice(0, 3).map((m) => m[1]),
    created: pick(e, 'published'),
  }));
}

await mkdir(OUT, { recursive: true });
const sources = { github: fetchGithub, news: fetchHN, papers: fetchArxiv };
const meta = { updated: new Date().toISOString() };

for (const [name, fn] of Object.entries(sources)) {
  try {
    const items = await fn();
    await writeFile(new URL(`${name}.json`, OUT), JSON.stringify(items, null, 2));
    meta[name] = items.length;
    console.log(`${name}: ${items.length}`);
  } catch (err) {
    // 单个源失败时保留旧文件，不影响其他源
    console.error(`${name} failed:`, err.message);
  }
}
await writeFile(new URL('meta.json', OUT), JSON.stringify(meta, null, 2));
