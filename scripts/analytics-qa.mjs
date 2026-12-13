import { setTimeout as sleep } from 'node:timers/promises';
import { config } from '../src/config.mjs';

const base = 'https://mmmeoww.github.io/lumora/';
const minute = 60_000;
const interval = 10 * minute;
const scenarios = [
  { question: 'Что такое LUMORA?', routes: ['games/doroga-domoy/', 'how-it-works/'],
    goals: ['cta_example_hero', 'adventure_view'] },
  { heading: 'Как придумывать истории, которые хочется прожить', routes: ['blog/', 'faq/'] },
  { question: 'Как создать персональную игру?', close: true, routes: ['games/', 'about/'] },
  { heading: 'Посмотрите, как это выглядит', routes: ['videos/', 'how-it-works/'] },
];

function deadline(input) {
  const iso = /^(\d{4}-\d{2}-\d{2})T([01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;
  const match = iso.exec(input);
  const requested = Date.parse(input);
  if (!match || !Number.isFinite(requested) || new Date(match[1]).toISOString().slice(0, 10) !== match[1]) {
    throw new Error('Укажи дату и время с часовым поясом, например 2026-12-14T04:00:00+03:00.');
  }
  const start = Number(process.env.QA_STARTED_MS || Date.now());
  const stop = Math.min(requested, start + 345 * minute);
  if (!Number.isFinite(stop) || stop <= Date.now() + minute) {
    throw new Error('До остановки должно оставаться больше минуты после установки браузера.');
  }
  console.log('Остановка визитов не позже', new Date(stop).toISOString());
  return stop;
}

function isCounter(url) {
  return ['mc.yandex.ru', 'mc.yandex.com'].includes(url.hostname)
    && [`/watch/${config.metrikaId}`, `/watch/${config.metrikaId}/`].includes(url.pathname);
}

// Запоздалый ответ с предыдущей страницы или reachGoal не подтверждает новый просмотр.
async function checkView(page, target, action, result) {
  const [response] = await Promise.all([
    page.waitForResponse(res => {
      const url = new URL(res.url());
      return isCounter(url) && res.request().method() !== 'OPTIONS'
        && url.searchParams.get('page-url') === target.href && res.ok();
    }, { timeout: 20_000 }),
    action(),
  ]);
  result.views.push({ path: target.pathname, status: response.status() });
}

async function runVisit(browser, index) {
  const scenario = scenarios[index % scenarios.length];
  const visit = [process.env.GITHUB_RUN_ID, process.env.GITHUB_RUN_ATTEMPT, index + 1].join('-');
  const result = { visit, started: new Date().toISOString(), actions: [], views: [], goalRequests: [] };
  const context = await browser.newContext({ locale: 'ru-RU' });
  try {
    const page = await context.newPage();
    page.setDefaultTimeout(6000);
    page.setDefaultNavigationTimeout(12_000);
    page.on('request', request => {
      const url = new URL(request.url());
      if (!isCounter(url) || request.method() === 'OPTIONS') return;
      const goal = url.searchParams.get('page-url')?.match(/^goal:\/\/mmmeoww\.github\.io\/(\w+)$/);
      if (goal) result.goalRequests.push(goal[1]);
    });
    const entry = new URL(base);
    entry.search = new URLSearchParams({
      utm_source: 'lumora_qa', utm_medium: 'test', utm_campaign: 'analytics_qa', utm_content: visit,
    });
    const home = await page.goto(entry.href, { waitUntil: 'domcontentloaded' });
    if (!home?.ok() || page.url() !== entry.href) throw new Error('Не открылась главная с метками QA.');
    if (await page.locator('meta[name="metrika-id"]').getAttribute('content') !== config.metrikaId) {
      throw new Error('Счётчик опубликованного сайта отличается от ожидаемого.');
    }
    await checkView(page, entry, () => page.getByRole('button', { name: 'Разрешить', exact: true }).click(), result);
    result.actions.push('Cookies разрешены');
    await sleep(1500);

    if (scenario.question) {
      const summary = page.locator('#faq summary').filter({ hasText: scenario.question });
      for (const open of scenario.close ? [true, false] : [true]) {
        await summary.click();
        if (await summary.evaluate(el => el.closest('details').open) !== open) {
          throw new Error('Не изменилось состояние FAQ.');
        }
        result.actions.push((open ? 'Раскрыт FAQ ' : 'Закрыт FAQ ') + scenario.question);
      }
    } else {
      await page.getByRole('heading', { name: scenario.heading, exact: true }).scrollIntoViewIfNeeded();
      result.actions.push('Прокрутка к разделу ' + scenario.heading);
    }

    for (const path of scenario.routes) {
      const target = new URL(path, base);
      const links = page.locator('a[href]:visible');
      const i = await links.evaluateAll((items, url) => items.findIndex(a => a.href === url), target.href);
      if (i < 0) throw new Error('Не найдена ссылка на ' + path);
      await checkView(page, target, () => Promise.all([
        page.waitForURL(target.href, { waitUntil: 'domcontentloaded' }),
        links.nth(i).click(),
      ]), result);
      result.actions.push('Переход на ' + path);
      await sleep(1500);
    }
    for (const name of scenario.goals || []) {
      if (!result.goalRequests.includes(name)) throw new Error('Нет запроса цели ' + name);
    }
  } catch (error) {
    result.error = error.message;
  } finally {
    await context.close();
  }
  console.log(JSON.stringify(result));
  return !result.error;
}

async function run(stop) {
  const { chromium } = await import('playwright');
  const browser = await chromium.launch();
  const timer = setTimeout(() => browser.close(), Math.max(0, stop - Date.now()));
  let completed = 0;
  let failed = 0;
  try {
    let next = Date.now();
    while (next + minute < stop) {
      await sleep(Math.max(0, next - Date.now()));
      if (Date.now() + minute >= stop) break;
      if (await runVisit(browser, completed + failed)) completed++;
      else failed++;
      do { next += interval; } while (next <= Date.now());
    }
  } finally {
    clearTimeout(timer);
    await browser.close();
    console.log(JSON.stringify({ completed, failed }));
  }
  if (failed || !completed) process.exitCode = 1;
}

const stop = deadline(process.env.STOP_AT);
if (!process.argv.includes('--check-stop')) await run(stop);
