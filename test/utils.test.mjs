import assert from "node:assert/strict";
import test from "node:test";

import {
  archivePasswordFromText,
  buildListPageUrl,
  parseGameId,
  passwordFromUrl,
  selectImageUrl,
} from "../src/utils.mjs";

test("解压密码兼容旧版解压码、中文提示和完整中文密码", () => {
  assert.equal(archivePasswordFromText("解压码156331\n夸克：https://pan.quark.cn/s/example"), "156331");
  assert.equal(archivePasswordFromText("解压码：257125"), "257125");
  assert.equal(archivePasswordFromText("解压密码:laoquzhang.com |"), "laoquzhang.com");
  assert.equal(archivePasswordFromText("解压密码：switch520.com｜下载"), "switch520.com");
  assert.equal(
    archivePasswordFromText("解压密码-记得把后面的中文也复制进去：xxxxx520.com勿信盗卖盗链,防止被骗"),
    "xxxxx520.com勿信盗卖盗链,防止被骗",
  );
  assert.equal(archivePasswordFromText("提取码：abcd\n文件密码：A08185"), null);
});

test("合集保留每个游戏对应的解压密码，同一密码不重复", () => {
  assert.equal(
    archivePasswordFromText("寻找女孩7/Seek Girl VII\n\n解压码128245\n百度：网盘地址\n=====\n\n飞机大战坦克\n\n解压码982648\n夸克：网盘地址"),
    "寻找女孩7/Seek Girl VII：128245\n飞机大战坦克：982648",
  );
  assert.equal(
    archivePasswordFromText("解压密码：laoquzhang.com\n解压密码：laoquzhang.com"),
    "laoquzhang.com",
  );
});

test("热度榜分页保留 order=hot", () => {
  const listUrl = "https://www.gamer520.com/pcplay?order=hot";
  assert.equal(buildListPageUrl(listUrl, 1), listUrl);
  assert.equal(
    buildListPageUrl(listUrl, 2),
    "https://www.gamer520.com/pcplay/page/2?order=hot",
  );
  assert.equal(
    buildListPageUrl(listUrl, 100),
    "https://www.gamer520.com/pcplay/page/100?order=hot",
  );
});

test("从文章 URL 解析数字唯一键", () => {
  assert.equal(
    parseGameId("https://www.gamer520.com/118834.html"),
    118834,
  );
  assert.equal(parseGameId("not-a-game"), null);
});

test("从网盘 URL 回退提取密码", () => {
  assert.equal(
    passwordFromUrl("https://pan.baidu.com/s/example?pwd=8zpa"),
    "8zpa",
  );
  assert.equal(
    passwordFromUrl("https://example.com/file?passcode=abcd"),
    "abcd",
  );
  assert.equal(passwordFromUrl("https://example.com/file"), null);
});

test("封面元数据为附件数字 ID 时回退正文图片", () => {
  assert.equal(
    selectImageUrl(
      [
        "107795",
        null,
        "data:image/gif;base64,placeholder",
        "https://images.example/game.jpg",
      ],
      "https://www.gamer520.com/4121.html",
    ),
    "https://images.example/game.jpg",
  );
});
