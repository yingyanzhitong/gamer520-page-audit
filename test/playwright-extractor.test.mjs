import assert from "node:assert/strict";
import test from "node:test";

import { loadConfig } from "../src/config.mjs";
import {
  AccessBlockedError,
  createCrawlerContext,
  discoverListPage,
  extractGame,
  launchBrowser,
} from "../src/playwright-extractor.mjs";

const articleUrl = "https://www.gamer520.com/88181.html";
const detailUrl = "https://520.gamers520.com/33732.html";
const urls = [
  "https://pan.baidu.com/s/example?pwd=1s97",
  "https://pan.quark.cn/s/example",
  "https://pan.xunlei.com/s/example?pwd=pkw3",
  "https://gofile.io/d/example",
];

test("更新时间列表保留来源顺序且不生成热度名次，热度列表仍计算名次", { timeout: 30_000 }, async (t) => {
  const config = loadConfig({ headless: true, crawlSort: "updated", navigationTimeoutMs: 5000 });
  const browser = await launchBrowser(config);
  t.after(() => browser.close());
  const context = await createCrawlerContext(browser);
  await context.route("**/*", (route) => route.fulfill({
    contentType: "text/html",
    body: `<main class="site-main"><div class="posts-wrapper">${[9, 3].map((id) => `
      <article id="post-${id}" class="category-pcplay"><h2 class="entry-title">
        <a rel="bookmark" href="https://www.gamer520.com/${id}.html">游戏 ${id}</a>
      </h2></article>`).join("")}</div></main>`,
  }));
  const updated = await discoverListPage(context, config.listUrl, 2, config);
  assert.deepEqual(updated.map((item) => item.id), [9, 3]);
  assert.deepEqual(updated.map((item) => item.hotRank), [null, null]);
  const hot = await discoverListPage(context, config.listUrl, 2, { ...config, crawlSort: "hot" });
  assert.deepEqual(hot.map((item) => item.hotRank), [21, 22]);
});

const detailHtml = `
  <meta charset="utf-8">
  <h1>A03131</h1>
  <div class="bdp-header">解压密码:laoquzhang.com |</div>
  ${["百度网盘扫码", "夸克网盘扫码", "迅雷云盘", "GOFILE 海外盘"].map((title, index) => `
    <div class="bdp-card">
      <div class="bdp-card-title">${title}</div>
      <a class="bdp-btn" href="${urls[index]}">下载</a>
      ${index === 0 ? '<div class="bdp-pwd-box"><strong>1s97</strong></div>' : ""}
    </div>
  `).join("")}
`;

function articleHtml(entry, passwordHtml = "") {
  return `
    <meta charset="utf-8">
    <h1>万象群侠传|官方中文|Build.25934899|解压即撸|</h1>
    <div class="meta-date"><time datetime="2026-10-15T00:00:00Z"></time></div>
    <article class="article-content"><div class="entry-content">
      <h2>游戏简介</h2><p>这是一段用于验证新版和旧版下载入口均可采集的游戏简介。</p>
      ${passwordHtml}
    </div></article>
    <div id="cao_widget_pay-4">
      <span id="refurl" data-clipboard-text="A03131">A03131</span>
      ${entry}
    </div>
  `;
}

test("文章附属资源未加载完时仍可采集正文和下载源", { timeout: 30_000 }, async (t) => {
  const config = loadConfig({ headless: true, navigationTimeoutMs: 5_000 });
  const browser = await launchBrowser(config);
  const context = await createCrawlerContext(browser);
  let releaseImage;
  let imageRequested = false;
  const imagePending = new Promise((resolve) => { releaseImage = resolve; });
  t.after(async () => {
    releaseImage();
    await browser.close();
  });
  await context.route("**/*", async (route) => {
    const url = route.request().url();
    if (url === articleUrl) {
      await route.fulfill({
        contentType: "text/html",
        body: articleHtml(`<a class="go-downblank" href="${detailUrl}">立即下载</a>`)
          + '<img src="https://static.example.com/slow-banner.png">',
      });
    } else if (url === "https://static.example.com/slow-banner.png") {
      imageRequested = true;
      await imagePending;
      await route.abort().catch(() => {});
    } else if (url === detailUrl) {
      await route.fulfill({ contentType: "text/html", body: detailHtml });
    } else {
      await route.abort();
    }
  });

  const result = await extractGame(context, articleUrl, config, { forceRefresh: true });
  assert.equal(imageRequested, true);
  assert.match(result.page.title, /万象群侠传/);
  assert.deepEqual(result.resource.downloads.map((download) => download.url), urls);
});

test("真实浏览器兼容新版直达下载入口与旧版弹窗入口", { timeout: 60_000 }, async (t) => {
  const config = loadConfig({ headless: true, navigationTimeoutMs: 5_000 });
  const browser = await launchBrowser(config);
  t.after(() => browser.close());
  async function contextFor(entry, {
    blocked = false,
    detailBody = detailHtml,
    passwordHtml = "",
  } = {}) {
    const context = await createCrawlerContext(browser);
    context.setDefaultTimeout(5_000);
    await context.route("**/*", async (route) => {
      const url = new URL(route.request().url());
      if (url.href === articleUrl) {
        await route.fulfill({ contentType: "text/html", body: articleHtml(entry, passwordHtml) });
      } else if (url.hostname === "www.gamer520.com" && url.pathname === "/go") {
        await route.fulfill(blocked
          ? { status: 403, body: "Forbidden" }
          : {
              contentType: "text/html",
              body: `<script>location.replace(${JSON.stringify(detailUrl)})</script>`,
            });
      } else if (url.href === detailUrl) {
        await route.fulfill({ contentType: "text/html", body: detailBody });
      } else {
        await route.abort();
      }
    });
    return context;
  }

  for (const [name, entry] of [
    ["新版 go-downblank 直接跟随 go 跳转", '<a class="go-downblank" href="/go?post_id=88181" target="_blank">立即下载</a>'],
    ["旧版 go-down 继续使用资源成功弹窗", `
      <a class="go-down" href="javascript:;">获取资源</a>
      <script>
        window.jQuery = { _data: () => ({ click: [{}] }) };
        document.querySelector('.go-down').addEventListener('click', () => {
          const modal = document.createElement('div');
          modal.className = 'swal2-popup swal2-show';
          modal.innerHTML = '<div class="swal2-title">下载地址获取成功</div><button class="swal2-confirm">立即下载</button>';
          modal.querySelector('button').onclick = () => window.open('${detailUrl}');
          document.body.appendChild(modal);
        });
      </script>
    `],
  ]) {
    await t.test(name, async () => {
      const context = await contextFor(entry);
      try {
        const result = await extractGame(context, articleUrl, config, { forceRefresh: true });
        assert.equal(result.resource.detailPageUrl, detailUrl);
        assert.equal(result.resource.resourceCode, "A03131");
        assert.equal(result.resource.archivePassword, "laoquzhang.com");
        assert.deepEqual(result.resource.downloads.map((download) => download.url), urls);
        assert.deepEqual(result.resource.downloads.map((download) => download.provider), [
          "百度网盘", "夸克网盘", "迅雷云盘", "GOFILE 海外盘",
        ]);
        assert.equal(result.resource.downloads[0].extractionCode, "1s97");
        assert.equal(result.resource.downloads[2].extractionCode, "pkw3");
      } finally {
        await context.close();
      }
    });
  }

  const cardsWithoutHeader = detailHtml.replace(/<div class="bdp-header">.*?<\/div>/u, "");
  for (const scenario of [
    {
      name: "新版卡片的密码位于正文时仍能读取，保留相邻段落边界",
      detailBody: `<meta charset="utf-8"><div class="entry-content"><p>解压密码：switch520.com</p>${cardsWithoutHeader}</div>`,
      expected: "switch520.com",
    },
    {
      name: "下载页未写密码时回退文章正文，保留完整中文密码",
      detailBody: cardsWithoutHeader,
      passwordHtml: "<p>解压密码-记得把后面的中文也复制进去：<strong>xxxxx520.com<span>勿信盗卖盗链,防止被骗</span></strong></p>",
      expected: "xxxxx520.com勿信盗卖盗链,防止被骗",
    },
    {
      name: "旧下载页解压码无需冒号，合集保留游戏对应关系",
      detailBody: `<meta charset="utf-8"><div class="entry-content"><p>游戏甲</p><p>解压码128245<br><a href="${urls[0]}">百度网盘</a></p><p>游戏乙</p><p>解压码982648<br><a href="${urls[1]}">夸克网盘</a></p></div>`,
      expected: "游戏甲：128245\n游戏乙：982648",
    },
    {
      name: "下载页密码优先于文章正文",
      passwordHtml: "<p>解压密码：switch520.com</p>",
      expected: "laoquzhang.com",
    },
    {
      name: "两处均无密码时返回空值",
      detailBody: cardsWithoutHeader,
      expected: null,
    },
  ]) {
    await t.test(scenario.name, async () => {
      const context = await contextFor(
        '<a class="go-downblank" href="/go?post_id=88181">立即下载</a>',
        scenario,
      );
      try {
        const result = await extractGame(context, articleUrl, config, { forceRefresh: true });
        assert.equal(result.resource.archivePassword, scenario.expected);
        assert.ok(result.resource.downloads.length > 0);
        assert.equal(result.resource.downloads[0].extractionCode, "1s97");
      } finally {
        await context.close();
      }
    });
  }

  await t.test("新版入口被拒绝时报告访问失败，不保存为零下载源", async () => {
    const context = await contextFor(
      '<a class="go-downblank" href="/go?post_id=88181">立即下载</a>',
      { blocked: true },
    );
    try {
      await assert.rejects(
        extractGame(context, articleUrl, config, { forceRefresh: true }),
        (error) => error instanceof AccessBlockedError && error.status === 403,
      );
    } finally {
      await context.close();
    }
  });
});
