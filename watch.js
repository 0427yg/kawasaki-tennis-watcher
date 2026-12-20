// 川崎市ふれあいネットで富士見テニスコートの空きを確認し、新しく空いた枠を Gmail に通知する。
// GitHub Actions から1時間ごと（日本時間 7〜21時台）に実行する想定。
//
// 環境変数
//   GMAIL_USER          送信に使う Gmail アドレス
//   GMAIL_APP_PASSWORD  Gmail のアプリパスワード（16文字）
//   MAIL_TO             通知先（省略時は GMAIL_USER）
//   DRY_RUN=1           メールを送らず、結果を表示するだけ
//   STATE_FILE          前回の空き状況を保存するファイル（省略時は state/seen.json）

"use strict";
const fs = require("fs");
const path = require("path");
const { chromium } = require("playwright");
const holidayJp = require("@holiday-jp/holiday_jp");
const nodemailer = require("nodemailer");

const config = JSON.parse(fs.readFileSync(path.join(__dirname, "config.json"), "utf8"));
const STATE_FILE = process.env.STATE_FILE || path.join(__dirname, "state", "seen.json");
const DRY_RUN = process.env.DRY_RUN === "1";
const TOP_URL = "https://www.fureai-net.city.kawasaki.jp/user/";
const SITE_URL = "https://www.fureai-net.city.kawasaki.jp/user/view/user/homeIndex.html";
const WEEKDAYS = "日月火水木金土";

// ---------------------------------------------------------------------------
// 日付（すべて日本時間で扱う）
// ---------------------------------------------------------------------------

function todayJst() {
  const t = new Date(Date.now() + 9 * 3600 * 1000);
  return { y: t.getUTCFullYear(), m: t.getUTCMonth() + 1, d: t.getUTCDate() };
}

function addDays(date, n) {
  const t = new Date(Date.UTC(date.y, date.m - 1, date.d + n));
  return { y: t.getUTCFullYear(), m: t.getUTCMonth() + 1, d: t.getUTCDate() };
}

function weekdayOf(date) {
  return new Date(Date.UTC(date.y, date.m - 1, date.d)).getUTCDay();
}

function isWeekendOrHoliday(date) {
  const w = weekdayOf(date);
  return w === 0 || w === 6 || holidayJp.isHoliday(new Date(date.y, date.m - 1, date.d));
}

const pad = (n) => String(n).padStart(2, "0");
const dateKey = (date) => `${date.y}-${pad(date.m)}-${pad(date.d)}`;
const dateLabel = (date) =>
  `${date.m}/${date.d}(${WEEKDAYS[weekdayOf(date)]}${
    holidayJp.isHoliday(new Date(date.y, date.m - 1, date.d)) && weekdayOf(date) % 6 !== 0 ? "・祝" : ""
  })`;

// 「１８３０」→「18:30」
function normalizeTime(text) {
  const digits = toHalfWidth(text).replace(/\D/g, "");
  return digits.length === 4 ? `${digits.slice(0, 2)}:${digits.slice(2)}` : text.trim();
}

const toHalfWidth = (text) => text.replace(/[０-９Ａ-Ｚ]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0));

// ふれあいネットは 12/29〜1/3 は停止している
function isSystemHoliday(date) {
  return (date.m === 12 && date.d >= 29) || (date.m === 1 && date.d <= 3);
}

// ---------------------------------------------------------------------------
// サイトの操作
// ---------------------------------------------------------------------------

async function clickAndWait(page, action) {
  await Promise.all([page.waitForNavigation({ waitUntil: "networkidle", timeout: 60000 }), action()]);
  await page.waitForTimeout(config.pageWaitMs); // サイトに負担をかけないよう間隔をあける
}

// トップ →「施設名から」→ キーワード検索 →「選択」で、施設の空き状況画面を開く
async function openFacility(page) {
  await page.goto(TOP_URL, { waitUntil: "networkidle", timeout: 60000 });
  await clickAndWait(page, () => page.click('img[alt="施設名から"]'));
  await page.fill("#textKeyword", config.facilityKeyword);
  await clickAndWait(page, () => page.click("#doSearch"));
  const select = page.locator('input[value="選択"]');
  if ((await select.count()) !== 1) {
    throw new Error(`「${config.facilityKeyword}」で施設が1件に絞れませんでした（${await select.count()}件）`);
  }
  await clickAndWait(page, () => select.click());
}

// 表示中のページから、コートごとの時間帯と状態を読み取る
async function readPage(page) {
  return page.evaluate(() => {
    const heading = (document.body.innerText.match(/(\d+)年(\d+)月(\d+)日（.曜日）の空き状況/) || []).slice(1, 4).map(Number);
    const courts = [];
    for (const el of document.querySelectorAll("#inamem, #tzonename, #emptyStateIcon")) {
      if (el.id === "inamem") courts.push({ name: el.textContent.trim(), times: [], statuses: [] });
      else if (!courts.length) continue;
      else if (el.id === "tzonename") courts[courts.length - 1].times.push(el.textContent.trim());
      else courts[courts.length - 1].statuses.push(el.getAttribute("alt"));
    }
    return { heading, courts };
  });
}

// 指定した日の全コートを読み取る（5面ずつのページを順にめくる）
async function readDate(page, date) {
  await clickAndWait(page, () => page.evaluate(([y, m, d]) => selectCalendarDate(y, m, d), [date.y, date.m, date.d]));
  const courts = [];
  for (let n = 0; n < 10; n++) {
    const { heading, courts: found } = await readPage(page);
    if (heading.join("/") !== `${date.y}/${date.m}/${date.d}`) {
      throw new Error(`${dateKey(date)} の画面を開けませんでした（表示: ${heading.join("/") || "不明"}）`);
    }
    courts.push(...found);
    const statuses = found.flatMap((c) => c.statuses);
    // 1ページ目が全部「受付期間外」「休館」なら、残りのページは読まない
    if (n === 0 && statuses.length && statuses.every((s) => s === "受付期間外" || s === "休館")) break;
    const next = page.locator("#goNextPager").first();
    if ((await next.count()) === 0 || !(await next.isVisible())) break;
    await clickAndWait(page, () => next.click());
  }
  return courts;
}

// ---------------------------------------------------------------------------
// メイン
// ---------------------------------------------------------------------------

async function collectVacancies() {
  const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
  const page = await browser.newPage({ locale: "ja-JP" });
  const vacancies = [];
  const courtPattern = new RegExp(config.courtNamePattern);
  try {
    await openFacility(page);
    const start = todayJst();
    for (let i = 0; i <= config.maxDaysAhead; i++) {
      const date = addDays(start, i);
      const courts = (await readDate(page, date)).filter((c) => courtPattern.test(c.name));
      const statuses = courts.flatMap((c) => c.statuses);
      const summary = {};
      statuses.forEach((s) => (summary[s] = (summary[s] || 0) + 1));
      console.log(`${dateKey(date)} ${JSON.stringify(summary)}`);
      // 受付期間外の日に達したら、それより先は見ない
      if (statuses.length && statuses.every((s) => s === "受付期間外")) break;

      const holiday = isWeekendOrHoliday(date);
      const fromTime = holiday ? config.weekendAndHoliday.fromTime : config.weekday.fromTime;
      for (const court of courts) {
        court.statuses.forEach((status, k) => {
          const time = normalizeTime(court.times[k] || "");
          if (status === "空き" && time >= fromTime) {
            vacancies.push({ date: dateKey(date), label: dateLabel(date), time, court: court.name });
          }
        });
      }
    }
  } finally {
    await browser.close();
  }
  return vacancies;
}

function loadSeen() {
  try {
    return new Set(JSON.parse(fs.readFileSync(STATE_FILE, "utf8")));
  } catch {
    return null; // 初回
  }
}

function saveSeen(keys) {
  fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
  fs.writeFileSync(STATE_FILE, JSON.stringify([...keys].sort(), null, 1));
}

function buildMail(items) {
  const byDate = new Map();
  for (const v of items) {
    if (!byDate.has(v.date)) byDate.set(v.date, { label: v.label, slots: new Map() });
    const slots = byDate.get(v.date).slots;
    if (!slots.has(v.time)) slots.set(v.time, []);
    slots.get(v.time).push(toHalfWidth(v.court.replace("富士見テニス場", "")));
  }
  const lines = [];
  for (const [, { label, slots }] of [...byDate].sort()) {
    lines.push(`■ ${label}`);
    for (const [time, courts] of [...slots].sort()) {
      courts.sort((a, b) => Number(a) - Number(b) || a.localeCompare(b));
      lines.push(`  ${time}〜  ${courts.join("・")}番コート（${courts.length}面）`);
    }
    lines.push("");
  }
  const first = [...byDate.values()][0].label;
  return {
    subject: `【富士見テニス】空きが出ました：${first}${byDate.size > 1 ? ` ほか${byDate.size - 1}日` : ""}（${items.length}枠）`,
    text:
      `富士見テニスコートに新しい空きが出ました。\n` +
      `（平日は${config.weekday.fromTime}以降、土日祝は全時間帯が対象）\n\n` +
      lines.join("\n") +
      `\n予約はふれあいネットから（先着順のため、すでに埋まっている場合があります）\n${SITE_URL}\n`,
  };
}

async function sendMail({ subject, text }) {
  const user = process.env.GMAIL_USER;
  const pass = process.env.GMAIL_APP_PASSWORD;
  if (!user || !pass) throw new Error("GMAIL_USER と GMAIL_APP_PASSWORD を設定してください。");
  const transporter = nodemailer.createTransport({ service: "gmail", auth: { user, pass } });
  await transporter.sendMail({ from: `テニスコート空き通知 <${user}>`, to: process.env.MAIL_TO || user, subject, text });
}

async function main() {
  if (isSystemHoliday(todayJst())) {
    console.log("年末年始（12/29〜1/3）はふれあいネットが停止しているため、チェックしません。");
    return;
  }
  const vacancies = await collectVacancies();
  const current = new Set(vacancies.map((v) => `${v.date} ${v.time} ${v.court}`));
  const seen = loadSeen();
  const fresh = vacancies.filter((v) => !seen || !seen.has(`${v.date} ${v.time} ${v.court}`));
  console.log(`対象の空き: ${vacancies.length}枠 / 新しい空き: ${fresh.length}枠${seen ? "" : "（初回）"}`);

  if (fresh.length) {
    const mail = buildMail(fresh);
    if (DRY_RUN) {
      console.log(`--- メール（DRY_RUN のため送信しません）\n件名: ${mail.subject}\n${mail.text}`);
    } else {
      await sendMail(mail);
      console.log("メールを送信しました。");
    }
  }
  // 今回の空きを保存する（いったん埋まって再び空いた枠も、次回また通知される）
  saveSeen(current);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
