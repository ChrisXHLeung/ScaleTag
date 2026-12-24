import test from 'node:test';
import assert, { record } from './evidence.mjs';
import { chromium } from 'playwright';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { createApp } from '../src/app.js';
import { SQLiteStore } from '../src/sqlite-store.js';
import { SecrexStore } from '../src/secrex-store.js';
import { createTaskCredentials } from '../public/task-crypto.js';
import { TRANSLATIONS } from '../public/locale-translations.js';
import { DARK_PAGE, DARK_TEXT, LIGHT_PAGE, themeChecks, themeProbe, themeState } from './theme.mjs';

const addedLocales = [
  ['pt-BR', 'pt', 'Português'],
  ['es-MX', 'es', 'Español'],
  ['de-CH', 'de', 'Deutsch'],
  ['it-IT', 'it', 'Italiano'],
];

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'scaletag-locale-'));
  const store = new SQLiteStore(directory);
  await store.init();
  const secrex = new SecrexStore(directory);
  await secrex.init();
  let app;
  const server = createServer((req, res) => app(req, res)).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  app = createApp(store, { origin, secrex });
  const browser = await chromium.launch({ headless: true, args: ['--no-sandbox'] });
  t.after(async () => {
    await browser.close();
    secrex.close();
    await new Promise(r => server.close(r));
    store.close();
    await rm(directory, { recursive: true, force: true });
  });
  return { browser, origin, store };
}

test('the homepage links to all six categories in a localized, responsive layout', async (t) => {
  const { browser, origin } = await fixture(t);
  const order = ['/create', '/create/task', '/create/sale', '/create/wanted', '/create/found', '/secrex'];
  for (const [locale, wanted, lostFound] of [
    ['en-US', 'Wanted', 'Lost & Found'],
    ['zh-CN', '求赠', '失物招领'],
    ['de-DE', TRANSLATIONS.Wanted.de, TRANSLATIONS['Lost & Found'].de],
  ]) {
    const page = await browser.newPage({ locale });
    await page.goto(origin);
    const links = page.locator('.home-actions a');
    await links.first().waitFor();
    assert.deepEqual(await links.evaluateAll(links => links.map(link => link.pathname)), order, locale);
    assert.equal(await links.nth(3).innerText(), wanted);
    assert.equal(await links.nth(4).innerText(), lostFound);
    for (const width of [1440, 801, 768, 320]) {
      await page.setViewportSize({ width, height: 900 });
      assert.ok(await links.evaluateAll(links =>
        document.documentElement.scrollWidth <= innerWidth && links.every(link => {
          const box = link.getBoundingClientRect();
          return box.width > 0 && box.left >= 0 && box.right <= innerWidth && link.scrollWidth <= link.clientWidth;
        })), `${locale} at ${width}px`);
    }
    if (locale === 'en-US') {
      await page.locator('.home-actions').getByRole('link', { name: lostFound, exact: true }).click();
      assert.equal(new URL(page.url()).pathname, '/create/found');
      const lost = page.locator('.lost-found-switch a[href="/create/lost"]');
      await lost.waitFor();
      await lost.click();
      assert.equal(new URL(page.url()).pathname, '/create/lost');
    }
    await page.close();
  }
});

test('browser language, manual preference, storage fallback and offline switching', async (t) => {
  const { browser, origin, store } = await fixture(t);

  // 1. Detect supported browser languages and fall back to English
  for (const [locale, htmlLang, home, task, privacy, secrex] of [
    ['zh-CN', 'zh-Hans', '关心身边事', '发布任务', '隐私', '创建阅后即焚私密信息'],
    ['zh-TW', 'zh-Hans', '关心身边事', '发布任务', '隐私', '创建阅后即焚私密信息'],
    ['en-US', 'en', 'Local questions', 'Your new task', 'Privacy', 'Create a one-time secret'],
    ['ja-JP', 'ja', '身近な疑問から', '新しいタスク', 'プライバシーとデータ保持', 'ワンタイムシークレットを作成'],
    ['ko-KR', 'ko', '우리 동네의 질문', '새 작업 만들기', '개인정보 및 데이터 보관', '일회성 비밀 메시지 만들기'],
    ['fr-FR', 'fr', 'Questions locales', 'Votre nouvelle tâche', 'Confidentialité et conservation des données', 'Créer un secret à usage unique'],
    ...addedLocales.map(([locale, lang]) => [
      locale, lang, TRANSLATIONS['Local questions.'][lang],
      TRANSLATIONS['Your new task'][lang], TRANSLATIONS['Privacy and data retention'][lang],
      TRANSLATIONS['Create a one-time secret'][lang],
    ]),
    ['nl-NL', 'en', 'Local questions', 'Your new task', 'Privacy', 'Create a one-time secret'],
  ]) {
    const context = await browser.newContext({ locale });
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    await page.goto(origin);
    await page.getByText(home, { exact: false }).first().waitFor();
    assert.equal(await page.locator('html').getAttribute('lang'), htmlLang);
    const visits = page.locator('#footer-visits');
    await visits.waitFor();
    const visitLabel = htmlLang === 'en' ? 'Site visits'
      : htmlLang === 'zh-Hans' ? '本站访问量' : TRANSLATIONS['Site visits'][htmlLang];
    assert.ok((await visits.textContent()).startsWith(visitLabel));
    assert.public.match(await visits.locator('[aria-hidden="true"]').textContent({ timeout: 5000 }), /^[^/]+\/[^/]+$/);
    if (locale === 'zh-CN') {
      const pair = visits.locator('[aria-hidden="true"]');
      assert.public.equal(await pair.textContent(), '1/1');
      await page.reload();
      assert.public.equal(await pair.textContent({ timeout: 5000 }), '1/1');
    }

    const options = await page.locator('#language-select option').evaluateAll(nodes =>
      nodes.map(node => ({ value: node.value, text: node.textContent, lang: node.lang })),
    );
    assert.deepEqual(options, [
      { value: 'en', text: 'English', lang: 'en' },
      { value: 'zh', text: '中文', lang: 'zh-Hans' },
      { value: 'ja', text: '日本語', lang: 'ja' },
      { value: 'ko', text: '한국어', lang: 'ko' },
      { value: 'fr', text: 'Français', lang: 'fr' },
      ...addedLocales.map(([, lang, text]) => ({ value: lang, text, lang })),
    ]);
    await page.goto(`${origin}/create/task`);
    await page.getByText(task, { exact: false }).first().waitFor();
    const taskStep = htmlLang === 'zh-Hans' ? '发布任务'
      : TRANSLATIONS['Publish a task'][htmlLang] ?? 'Publish a task';
    assert.equal(await page.locator('.intro-flow .help-step-action').first().textContent(), taskStep);
    const publisher = htmlLang === 'zh-Hans' ? '任务发布者'
      : htmlLang === 'en' ? 'Task publisher' : TRANSLATIONS['Task publisher'][htmlLang];
    assert.equal(await page.locator('.intro-flow .help-step-actor').first().textContent(), publisher);
    if (locale === 'zh-CN' || locale === 'en-US') {
      const link = page.locator('[data-feature-guide]');
      assert.public.equal(await link.getAttribute('href'), '/help#tasks');
      await link.click();
      await page.getByRole('heading', { name: locale === 'zh-CN' ? '功能指南' : 'Feature guide', exact: true }).waitFor();
      assert.equal(new URL(page.url()).hash, '#tasks');
      assert.public.equal(await page.locator('.help-topic .help-flow').count(), 14);
      assert.equal(await page.locator('#tasks .help-step-action').first().textContent(),
        locale === 'zh-CN' ? '发布任务' : 'Publish a task');
      assert.equal(await page.locator('#tasks .help-step-actor').first().textContent(), publisher);
      assert.ok(await page.locator('#tasks').evaluate(section => section.getBoundingClientRect().top < innerHeight));
    }
    await page.goto(`${origin}/privacy`);
    await page.getByText(privacy, { exact: false }).first().waitFor();
    await page.goto(`${origin}/secrex`);
    await page.getByText(secrex, { exact: false }).first().waitFor();
    assert.public.deepEqual(errors, []);
    await context.close();
  }

  // 2. Manual switching across all supported languages, reload persistence, draft guard, management hash, offline switching
  const context = await browser.newContext({ locale: 'zh-CN' });
  const page = await context.newPage();
  page.setDefaultTimeout(5000);
  const mainErrors = [];
  page.on('pageerror', e => mainErrors.push(e.message));

  await page.goto(origin);
  await page.locator('#language-select').selectOption('en');
  await page.getByRole('heading', { name: /Local questions/ }).waitFor();
  assert.public.equal(await page.locator('html').getAttribute('lang'), 'en');
  assert.equal(new URL(page.url()).searchParams.has('lang'), false);
  await page.reload();
  await page.getByRole('heading', { name: /Local questions/ }).waitFor();

  for (const [lang, htmlLang, homeSnippet, labelText] of [
    ['ja', 'ja', /身近な疑問から/, '言語'],
    ['ko', 'ko', /우리 동네의 질문/, '언어'],
    ['fr', 'fr', /Questions locales/, 'Langue'],
    ...addedLocales.map(([, lang]) => [
      lang, lang, TRANSLATIONS['Local questions.'][lang], TRANSLATIONS.Language[lang],
    ]),
  ]) {
    await page.locator('#language-select').selectOption(lang);
    await page.getByRole('heading', { name: homeSnippet }).waitFor();
    assert.equal(await page.locator('html').getAttribute('lang'), htmlLang);
    assert.equal(await page.locator('label[for="language-select"]').textContent(), labelText);
    assert.equal(new URL(page.url()).searchParams.has('lang'), false);
    await page.reload();
    assert.equal(await page.locator('#language-select').inputValue(), lang);
    assert.equal(await page.locator('html').getAttribute('lang'), htmlLang);
    await page.getByRole('heading', { name: homeSnippet }).waitFor();
  }

  await page.locator('#language-select').selectOption('en');
  await page.getByRole('heading', { name: /Local questions/ }).waitFor();
  await page.getByRole('link', { name: 'Create a task', exact: true }).first().click();
  await page.getByText('Your new task', { exact: true }).waitFor();
  await page.locator('#task-title').fill('我的标题 / My title');
  page.once('dialog', dialog => dialog.dismiss());
  await page.locator('#language-select').selectOption('zh');
  assert.public.equal(await page.locator('#task-title').inputValue(), '我的标题 / My title');
  assert.public.equal(await page.locator('#language-select').inputValue(), 'en');
  page.once('dialog', dialog => dialog.accept());
  await page.locator('#language-select').selectOption('zh');
  await page.getByText('发布任务', { exact: true }).first().waitFor();
  await page.reload();
  assert.public.equal(await page.locator('#language-select').inputValue(), 'zh');

  await page.goto(`${origin}/privacy`);
  const fingerprinting = '无需账户，不使用设备指纹。';
  const privacyHeading = page.getByRole('heading', { name: fingerprinting, exact: true });
  await privacyHeading.waitFor();
  const anchorId = await privacyHeading.getAttribute('id');
  await page.getByRole('link', { name: fingerprinting, exact: true }).click();
  assert.equal(new URL(page.url()).hash, '#' + anchorId);

  const { authKey, contactPublicKey, encryptedPrivateKey } = await createTaskCredentials();
  const task = await store.create({
    type: 'task',
    title: 'My task 我的任务',
    description: 'Keep my words 原样',
    reward: 'Coffee 咖啡',
    signature: 'Neighbour',
    options: [],
    images: [],
    location: { latitude: 43.65, longitude: -79.38 },
    mapVisible: true,
    authKey,
    contactPublicKey,
    encryptedPrivateKey,
  });

  await page.goto(`${origin}/task/${task.id}`);
  await page.getByRole('heading', { name: 'My task 我的任务', exact: true }).waitFor();
  const detailVisits = page.locator('#footer-visits');
  assert.public.equal(await detailVisits.locator('[aria-hidden="true"]').textContent({ timeout: 5000 }), '1/1');
  assert.public.equal(await detailVisits.locator('.sr-only').textContent(), '近 7 日 1 · 近 30 日 1');
  await page.locator('#reply-message').fill('草稿 draft');
  page.once('dialog', dialog => dialog.dismiss());
  await page.locator('#language-select').selectOption('en');
  assert.equal(await page.locator('#reply-message').inputValue(), '草稿 draft');

  await page.goto(`${origin}/task/${task.id}/manage?created=1#key=${authKey}`);
  await page.getByRole('heading', { name: 'My task 我的任务', exact: true }).waitFor();
  await page.locator('#language-select').selectOption('en');
  await page.getByText('Private reply contacts', { exact: true }).waitFor();
  assert.equal(new URL(page.url()).hash, `#key=${authKey}`);
  assert.equal(new URL(page.url()).searchParams.get('created'), '1');
  assert.equal(new URL(page.url()).searchParams.has('key'), false);
  assert.public.equal(await page.locator('.poll-description').textContent(), 'Keep my words 原样');

  await page.locator('#language-select').selectOption('ja');
  await page.getByText('返信者の非公開連絡先', { exact: true }).waitFor();
  assert.equal(new URL(page.url()).hash, `#key=${authKey}`);
  await page.locator('#language-select').selectOption('zh');
  await page.getByText('回复者的私人联系方式', { exact: true }).waitFor();

  for (const width of [320, 768, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    const box = await page.locator('#language-select').boundingBox();
    assert.ok(box.x >= 0 && box.x + box.width <= width, `visible language selector at ${width}px`);
  }
  await page.setViewportSize({ width: 320, height: 900 });
  await page.screenshot({ path: '/tmp/scaletag-language-mobile.png' });

  // Offline switching via service worker precache (/locale-translations.js included)
  await page.goto(`${origin}/`);
  await page.evaluate(async () => { await navigator.serviceWorker.ready; });
  await page.reload();
  await page.waitForFunction(() => !!navigator.serviceWorker.controller);
  await context.setOffline(true);
  await page.goto(`${origin}/privacy`);
  await page.getByRole('heading', { name: '无法连接。', exact: true }).waitFor();
  await page.locator('#language-select').selectOption('ja');
  await page.getByRole('heading', { name: '接続できません。', exact: true }).waitFor();
  assert.public.equal(await page.locator('html').getAttribute('lang'), 'ja');
  await page.locator('#language-select').selectOption('fr');
  await page.getByRole('heading', { name: 'Connexion indisponible.', exact: true }).waitFor();
  assert.public.equal(await page.locator('html').getAttribute('lang'), 'fr');
  for (const [, lang] of addedLocales) {
    await page.locator('#language-select').selectOption(lang);
    await page.getByRole('heading', { name: TRANSLATIONS['Connection unavailable.'][lang], exact: true }).waitFor();
    assert.equal(await page.locator('html').getAttribute('lang'), lang);
  }
  await page.locator('#language-select').selectOption('en');
  await page.getByRole('heading', { name: 'Connection unavailable.', exact: true }).waitFor();
  assert.public.equal(await page.locator('html').getAttribute('lang'), 'en');
  assert.public.deepEqual(mainErrors, []);
  await context.close();

  // 3. Storage blocked fallback via ?lang=
  const blocked = await browser.newContext({ locale: 'en-US' });
  await blocked.addInitScript(() => {
    Object.defineProperty(window, 'localStorage', { get() { throw new DOMException('Blocked', 'SecurityError'); } });
    Object.defineProperty(window, 'sessionStorage', { get() { throw new DOMException('Blocked', 'SecurityError'); } });
  });
  const fallback = await blocked.newPage();
  const errors = [];
  fallback.on('pageerror', error => errors.push(error.message));
  await fallback.goto(origin);
  await fallback.locator('#language-select').selectOption('zh');
  await fallback.getByRole('heading', { name: /关心身边事/ }).waitFor();
  assert.equal(new URL(fallback.url()).searchParams.get('lang'), 'zh');
  await fallback.locator('#language-storage-note').waitFor();
  await fallback.getByRole('link', { name: '创建任务', exact: true }).first().click();
  await fallback.getByText('发布任务', { exact: true }).first().waitFor();
  await fallback.reload();
  await fallback.getByText('发布任务', { exact: true }).first().waitFor();
  assert.public.equal(await fallback.locator('#language-select').inputValue(), 'zh');

  await fallback.locator('#language-select').selectOption('ko');
  await fallback.getByText('새 작업 만들기', { exact: true }).first().waitFor();
  assert.equal(new URL(fallback.url()).searchParams.get('lang'), 'ko');
  assert.public.equal(await fallback.locator('#language-select').inputValue(), 'ko');
  assert.public.equal(await fallback.locator('html').getAttribute('lang'), 'ko');
  assert.public.deepEqual(errors, []);
  await blocked.close();

  // 4. Read-only storage fallback
  const readOnly = await browser.newContext({ locale: 'en-US' });
  const readOnlyPage = await readOnly.newPage();
  readOnlyPage.setDefaultTimeout(5000);
  await readOnlyPage.goto(origin);
  await readOnlyPage.evaluate(() => localStorage.setItem('scaletag-language', 'en'));
  await readOnly.addInitScript(() => {
    Storage.prototype.setItem = () => { throw new DOMException('Full', 'QuotaExceededError'); };
  });
  await readOnlyPage.reload();
  await readOnlyPage.locator('#language-select').selectOption('fr');
  await readOnlyPage.getByRole('heading', { name: /Questions locales/ }).waitFor();
  assert.public.equal(await readOnlyPage.locator('#language-select').inputValue(), 'fr');
  assert.public.equal(await readOnlyPage.locator('html').getAttribute('lang'), 'fr');
  await readOnly.close();

  // Each creation tab shows its own flow in the introduction beside the form.
  for (const [locale, flows] of [
    ['en-US', [
      ['Set the question and deadline', ['Poll creator', 'Poll creator', 'Voter', 'Poll reader', 'Poll creator', 'Poll reader']],
      ['Publish a task', ['Task publisher', 'Respondent', 'Task publisher', 'Task publisher']],
      ['Publish an item and pickup details', ['Giver', 'Pickup visitor', 'Giver']],
      ['Publish an item request', ['Requester', 'Giver', 'Requester']],
      ['Publish a found notice', ['Finder', 'Claimant', 'Finder', 'Finder']],
      ['Publish a lost notice', ['Item owner', 'Neighbour', 'Item owner']],
      ['Enter the message to encrypt', ['Sender', 'Sender', 'Recipient', 'Recipient', 'ScaleTag']],
    ]],
    ['zh-CN', [
      ['设置问题和截止时间', ['投票发起者', '投票发起者', '投票者', '查看结果的人', '投票发起者', '查看结果的人']],
      ['发布任务', ['任务发布者', '回复者', '任务发布者', '任务发布者']],
      ['发布物品与领取安排', ['赠予者', '领取者', '赠予者']],
      ['发布求赠', ['求赠者', '赠予者', '求赠者']],
      ['发布招领', ['拾获者', '认领者', '拾获者', '拾获者']],
      ['发布寻物', ['失主', '邻居', '失主']],
      ['输入要加密的消息', ['发送者', '发送者', '收件人', '收件人', 'ScaleTag']],
    ]],
  ]) {
    const context = await browser.newContext({ locale, viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    await page.goto(`${origin}/create`);
    const routes = ['/create', '/create/task', '/create/sale', '/create/wanted', '/create/found', '/create/lost', '/secrex'];
    for (const [index, path] of routes.entries()) {
      const tabSelector = path === '/create/lost' ? '.lost-found-switch' : '.post-kind-switch';
      if (index) await page.locator(`${tabSelector} a[href="${path}"]`).click();
      assert.equal(new URL(page.url()).pathname, path);
      const activeTab = path === '/create/lost' ? '/create/found' : path;
      assert.equal(await page.locator('.post-kind-switch [aria-current="page"]').getAttribute('href'), activeTab);
      if (activeTab === '/create/found') {
        const mode = page.locator('.lost-found-switch [aria-current="page"]');
        assert.equal(await mode.getAttribute('href'), path);
        assert.equal(await mode.evaluate(el => getComputedStyle(el).backgroundColor),
          await page.locator('.post-kind-switch [aria-current="page"]').evaluate(el => getComputedStyle(el).backgroundColor));
      }
      assert.public.deepEqual(await page.locator('.site-header nav a').evaluateAll(links =>
        links.map(link => link.getAttribute('href'))), ['/create', '/saved', '/PostList', 'https://secrex.scaletag.top']);
      const flow = page.locator('.section-intro .help-flow');
      await flow.waitFor();
      const accent = page.locator('.section-intro h1 em');
      assert.public.equal(await accent.count(), 1, `Title accent on ${path}`);
      assert.ok(await accent.evaluate(em => {
        const heading = em.closest('h1');
        return em.textContent.trim() && getComputedStyle(em).color !== getComputedStyle(heading).color;
      }));
      const [firstAction, actors] = flows[index];
      assert.equal(await flow.locator('.help-step-action').first().textContent(), firstAction);
      assert.deepEqual(await flow.locator('.help-step-actor').allTextContents(), actors);
      assert.ok(await flow.evaluate(el =>
        el.getBoundingClientRect().right < document.querySelector('.form-card').getBoundingClientRect().left));
      for (const [width, expectedRows] of [[1440, [6]], [768, [3, 3]], [320, [3, 3]]]) {
        await page.setViewportSize({ width, height: 900 });
        const boxes = await page.locator('.post-kind-switch a').evaluateAll(links =>
          links.map(link => link.getBoundingClientRect().toJSON()));
        const rows = [...new Set(boxes.map(box => box.top))];
        assert.deepEqual(rows.map(top => boxes.filter(box => box.top === top).length), expectedRows, path);
        assert.ok(Math.max(...boxes.map(box => box.width)) - Math.min(...boxes.map(box => box.width)) <= 1);
        assert.ok(boxes.every(box => box.height >= 44));
        assert.ok(await flow.isVisible());
        assert.public.notEqual(await page.locator('.section-intro h1 br').evaluate(br => getComputedStyle(br).display), 'none');
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), path);
      }
      await page.setViewportSize({ width: 1440, height: 900 });
    }
    const savedLink = page.locator('.site-header nav')
      .getByRole('link', { name: locale === 'zh-CN' ? '已保存链接' : 'Saved links', exact: true });
    await savedLink.click();
    assert.equal(new URL(page.url()).pathname, '/saved');
    await context.close();
  }

  // The longest header labels fit on both sides of every header breakpoint.
  for (const [locale, lang] of addedLocales.filter(([, lang]) => lang === 'es' || lang === 'de')) {
    const context = await browser.newContext({ locale });
    const page = await context.newPage();
    await page.goto(`${origin}/create`);
    await page.locator('.site-header nav').getByText(TRANSLATIONS['Create a post'][lang], { exact: true }).waitFor();
    await page.locator('.section-intro .help-flow').waitFor();
    for (const width of [320, 381, 481, 901, 981, 1181]) {
      await page.setViewportSize({ width, height: 900 });
      const checks = await page.evaluate(() => {
        const header = document.querySelector('.site-header');
        const nav = header.querySelector('nav');
        const range = (start, end) => `${start.toFixed(1)}..${end.toFixed(1)}`;
        const checks = [
          ['page', document.documentElement, innerWidth],
          ...[header, header.querySelector('.header-inner'), nav].map(el =>
            [el.className || 'nav', el, el.clientWidth]),
        ].map(([element, el, limit]) => ({
          element, pass: el.scrollWidth <= limit,
          expected: `scrollWidth <= ${limit}`, actual: `scrollWidth ${el.scrollWidth}`,
        }));
        const outer = header.getBoundingClientRect();
        const row = nav.getBoundingClientRect();
        const left = Math.max(0, row.left), right = Math.min(innerWidth, row.right);
        for (const link of nav.querySelectorAll('a')) {
          const box = link.getBoundingClientRect();
          const visible = link.checkVisibility({ opacityProperty: true, visibilityProperty: true });
          // Half a pixel absorbs fractional layout rounding.
          checks.push({
            element: `nav a[href="${link.getAttribute('href')}"]`,
            pass: visible && box.width > 0 && box.height > 0 &&
              box.left >= left - 0.5 && box.right <= right + 0.5 &&
              box.top >= outer.top - 0.5 && box.bottom <= outer.bottom + 0.5 &&
              link.scrollWidth <= link.clientWidth && link.scrollHeight <= link.clientHeight,
            expected: `visible, x within ${range(left, right)}, y within ${range(outer.top, outer.bottom)}, ` +
              `content <= ${link.clientWidth}x${link.clientHeight}`,
            actual: `${visible ? 'visible' : 'hidden'}, x ${range(box.left, box.right)}, y ${range(box.top, box.bottom)}, ` +
              `content ${link.scrollWidth}x${link.scrollHeight}`,
          });
        }
        const toggle = header.querySelector('#theme-toggle');
        const button = toggle.getBoundingClientRect();
        const overlaps = [...header.querySelectorAll('.brand, nav a, #language-select')].filter(el => {
          const box = el.getBoundingClientRect();
          return box.left < button.right - 0.5 && box.right > button.left + 0.5 &&
            box.top < button.bottom - 0.5 && box.bottom > button.top + 0.5;
        }).map(el => el.id || el.getAttribute('href'));
        checks.push({
          element: 'theme-toggle',
          pass: toggle.checkVisibility() && button.width >= 40 && button.left >= 0 && button.right <= innerWidth &&
            button.top >= outer.top && button.bottom <= outer.bottom && !overlaps.length,
          expected: `width >= 40, x within ${range(0, innerWidth)}, y within ${range(outer.top, outer.bottom)}, overlaps none`,
          actual: `x ${range(button.left, button.right)}, y ${range(button.top, button.bottom)}, overlaps ${overlaps.join() || 'none'}`,
        });
        return checks;
      });
      const failed = checks.filter(check => !check.pass);
      for (const { element, expected, actual } of failed)
        record({ name: `${locale} header at ${width}px: ${element}`, expected, actual, pass: false, isPublic: true });
      assert.public.deepEqual(failed.map(check => check.element), [], `${locale} header at ${width}px`);
    }
    await context.close();
  }

  const mcPoll = await store.create({
    title: 'Wann passt das Nachbarschaftstreffen?',
    options: ['Bibliothek am Vormittag', 'Gemeindezentrum am Nachmittag'],
    selectionMode: 'multiple',
    visibility: 'unlisted',
  });
  for (let i = 0; i < 100; i++) await store.vote(mcPoll.id, `de-voter-${i}`, [1]);
  const availPoll = await store.create({
    title: 'Verfügbarkeit für den Arbeitseinsatz',
    options: ['Montagmorgen', 'Dienstagnachmittag'],
    selectionMode: 'multiple',
    allowIfNeeded: true,
    visibility: 'unlisted',
  });
  await store.reply(task.id, 'Nachbar', { message: 'Ich kann gerne helfen.', encryptedContact: {} });

  const longLabels = await browser.newContext({ locale: 'de-DE', viewport: { width: 320, height: 844 } });
  const longPage = await longLabels.newPage();
  for (const path of ['/help', '/privacy', '/secrex']) {
    await longPage.goto(origin + path);
    await longPage.locator('main h1').waitFor();
    assert.ok(await longPage.evaluate(() => document.documentElement.scrollWidth <= innerWidth), path);
  }
  await longPage.goto(`${origin}/vote/${mcPoll.id}`);
  await longPage.locator('.results-heading').waitFor();
  const pollSaveBtn = longPage.locator(`.share-card [data-saved-post-path="/vote/${mcPoll.id}"]`);
  await pollSaveBtn.click();
  await pollSaveBtn.filter({ hasText: TRANSLATIONS['Remove from saved links'].de }).waitFor();
  assert.ok(await longPage.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `/vote/${mcPoll.id}`);

  await longPage.goto(`${origin}/vote/${availPoll.id}`);
  await longPage.locator('.availability-ballot .ballot-heading').waitFor();
  assert.ok(await longPage.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `/vote/${availPoll.id}`);

  await longPage.goto(`${origin}/task/${task.id}`);
  const replySaveBtn = longPage.locator(`.social-card [data-saved-post-path^="/task/${task.id}#reply-"]`).first();
  await replySaveBtn.click();
  await replySaveBtn.filter({ hasText: TRANSLATIONS['Remove from saved links'].de }).waitFor();
  assert.ok(await longPage.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `/task/${task.id}`);
  await longLabels.close();
});

test('Secrex link is localized in ja-JP and ko-KR across homepage, footer, and /secrex without overflow', async (t) => {
  const { browser, origin } = await fixture(t);
  for (const [locale, expectedSecrex] of [
    ['ja-JP', 'Secrex 読んだら消去'],
    ['ko-KR', 'Secrex 열람 후 파기'],
  ]) {
    const context = await browser.newContext({ locale });
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));

    await page.goto(origin);
    await page.locator('.home-actions a[href="/secrex"]').waitFor();
    assert.equal((await page.locator('.home-actions a[href="/secrex"]').innerText()).trim(), expectedSecrex, `${locale} .home-actions`);
    assert.equal((await page.locator('.home-story-links a[href="/secrex"] strong').innerText()).trim(), expectedSecrex, `${locale} .home-story-links`);
    assert.equal((await page.locator('.footer-links a[href="/secrex"]').innerText()).trim(), expectedSecrex, `${locale} home footer`);

    for (const width of [1440, 801, 768, 320]) {
      await page.setViewportSize({ width, height: 900 });
      const homeCheck = await page.evaluate(() => {
        const checkEl = (el) => {
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.left >= 0 && r.right <= innerWidth && el.scrollWidth <= el.clientWidth;
        };
        const actionLinks = [...document.querySelectorAll('.home-actions a')];
        const storyLinks = [...document.querySelectorAll('.home-story-links a')];
        const footerLinks = [...document.querySelectorAll('.footer-links a')];
        return {
          pageOverflow: document.documentElement.scrollWidth > innerWidth,
          actionsOk: actionLinks.length === 6 && actionLinks.every(checkEl),
          storyOk: storyLinks.length === 4 && storyLinks.every(checkEl),
          footerOk: footerLinks.every(checkEl),
        };
      });
      assert.public.equal(homeCheck.pageOverflow, false, `${locale} home page overflow at ${width}px`);
      assert.public.equal(homeCheck.actionsOk, true, `${locale} home .home-actions overflow at ${width}px`);
      assert.public.equal(homeCheck.storyOk, true, `${locale} home .home-story-links overflow at ${width}px`);
      assert.public.equal(homeCheck.footerOk, true, `${locale} home footer overflow at ${width}px`);
    }

    await page.goto(`${origin}/secrex`);
    await page.locator('.post-kind-switch a[href="/secrex"]').waitFor();
    assert.equal((await page.locator('.post-kind-switch a[href="/secrex"]').innerText()).trim(), expectedSecrex, `${locale} .post-kind-switch`);
    assert.equal((await page.locator('.footer-links a[href="/secrex"]').innerText()).trim(), expectedSecrex, `${locale} /secrex footer`);

    for (const width of [1440, 801, 768, 320]) {
      await page.setViewportSize({ width, height: 900 });
      const secrexCheck = await page.evaluate(() => {
        const checkEl = (el) => {
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.left >= 0 && r.right <= innerWidth && el.scrollWidth <= el.clientWidth;
        };
        const switchLinks = [...document.querySelectorAll('.post-kind-switch a')];
        const footerLinks = [...document.querySelectorAll('.footer-links a')];
        return {
          pageOverflow: document.documentElement.scrollWidth > innerWidth,
          switchOk: switchLinks.length === 6 && switchLinks.every(checkEl),
          footerOk: footerLinks.every(checkEl),
        };
      });
      assert.public.equal(secrexCheck.pageOverflow, false, `${locale} /secrex page overflow at ${width}px`);
      assert.public.equal(secrexCheck.switchOk, true, `${locale} /secrex .post-kind-switch overflow at ${width}px`);
      assert.public.equal(secrexCheck.footerOk, true, `${locale} /secrex footer overflow at ${width}px`);
    }

    assert.public.deepEqual(errors, [], `${locale} page errors`);
    await context.close();
  }
});

const THEME_LABELS = {
  'en-US': ['Switch to dark mode', 'Switch to light mode'],
  'zh-CN': ['切换到深色模式', '切换到浅色模式'],
  'ja-JP': ['ダークモードに切り替える', 'ライトモードに切り替える'],
  'ko-KR': ['다크 모드로 전환', '라이트 모드로 전환'],
  'fr-FR': ['Passer en mode sombre', 'Passer en mode clair'],
  'pt-BR': ['Mudar para o modo escuro', 'Mudar para o modo claro'],
  'es-MX': ['Cambiar al modo oscuro', 'Cambiar al modo claro'],
  'de-CH': ['Zum dunklen Design wechseln', 'Zum hellen Design wechseln'],
  'it-IT': ['Passa alla modalità scura', 'Passa alla modalità chiara'],
};
// Uploaded by ci.yml as one artifact for a visual review; no check depends on them.
const SCREENSHOTS = fileURLToPath(new URL('../ci-evidence/screenshots/', import.meta.url));

test('the theme is light until chosen, survives navigation and works without storage', async (t) => {
  const { browser, origin } = await fixture(t);
  const { check, done } = themeChecks();
  const light = { theme: 'light', atBody: 'light', page: LIGHT_PAGE, icon: 'moon' };
  const dark = { theme: 'dark', atBody: 'dark', page: DARK_PAGE, icon: 'sun' };
  const open = async options => {
    const context = await browser.newContext({ locale: 'en-US', colorScheme: 'dark', reducedMotion: 'reduce' });
    await context.addInitScript(themeProbe);
    if (options?.init) await context.addInitScript(options.init);
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    return { context, page, errors, toggle: page.locator('#theme-toggle') };
  };
  const visit = async (page, path) => {
    await page.goto(origin + path);
    await page.locator('#theme-toggle').waitFor();
  };
  const stored = page => page.evaluate(() => localStorage.getItem('scaletag-theme'));

  const { context, page, errors, toggle } = await open();
  await visit(page, '/');
  check('first visit with a dark system setting', light, await themeState(page));
  check('first visit stores nothing', null, await stored(page));
  await page.locator('#footer-visits').waitFor();
  const cookies = async () => (await context.cookies()).map(cookie => cookie.name).sort();
  const before = await cookies();
  await toggle.click();
  check('after choosing dark', { ...dark, atBody: 'light' }, await themeState(page));
  check('stored choice', 'dark', await stored(page));
  check('cookie names after the choice', before, await cookies());
  await page.reload();
  await toggle.waitFor();
  check('dark after reload', dark, await themeState(page));
  for (const path of ['/create', '/PostList', '/secrex']) {
    await visit(page, path);
    check(`dark on ${path}`, dark, await themeState(page));
  }
  await toggle.click();
  check('after choosing light again', { ...light, atBody: 'dark' }, await themeState(page));
  await page.reload();
  await toggle.waitFor();
  check('light after reload', light, await themeState(page));
  await visit(page, '/create');
  check('light on the next page', light, await themeState(page));

  // Back after a change on a later page, first with a reloaded page and then with one kept in memory.
  await visit(page, '/');
  await page.locator('.home-actions a[href="/create"]').click();
  await page.waitForURL(`${origin}/create`);
  await toggle.click();
  await page.goBack();
  await page.waitForURL(`${origin}/`);
  await toggle.waitFor();
  const synced = async tab => ({ theme: (await themeState(tab)).theme, label: await tab.locator('#theme-toggle').getAttribute('aria-label') });
  check('Back to the previous page', { theme: 'dark', label: THEME_LABELS['en-US'][1] }, await synced(page));
  const other = await context.newPage();
  await visit(other, '/create');
  await other.locator('#theme-toggle').click();
  await page.evaluate(() => {
    dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }));
    dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
  });
  check('a page restored from memory', { theme: 'light', label: THEME_LABELS['en-US'][0] }, await synced(page));
  check('page errors', [], errors);
  await context.close();

  for (const [name, init] of [
    ['blocked storage', () => Object.defineProperty(window, 'localStorage', {
      get() { throw new DOMException('Blocked', 'SecurityError'); },
    })],
    ['full storage', () => { Storage.prototype.setItem = () => { throw new DOMException('Full', 'QuotaExceededError'); }; }],
  ]) {
    const { context, page, errors, toggle } = await open({ init });
    await visit(page, '/');
    check(`${name}: first visit`, light, await themeState(page));
    await toggle.click();
    check(`${name}: dark`, { ...dark, atBody: 'light' }, await themeState(page));
    await toggle.click();
    check(`${name}: light again`, light, await themeState(page));
    check(`${name}: page errors`, [], errors);
    await context.close();
  }
  done();
});

test('the theme button sits left of the language menu with a label in every language', async (t) => {
  const { browser, origin } = await fixture(t);
  const { check, done } = themeChecks();
  await mkdir(SCREENSHOTS, { recursive: true });
  for (const [locale, [toDark, toLight]] of Object.entries(THEME_LABELS)) {
    const context = await browser.newContext({ locale, reducedMotion: 'reduce' });
    const page = await context.newPage();
    await page.goto(`${origin}/create`);
    const toggle = page.locator('#theme-toggle');
    await toggle.waitFor();
    for (const [theme, label] of [['light', toDark], ['dark', toLight]]) {
      if (theme === 'dark') await toggle.click();
      check(`${locale} ${theme} label, title and visible text`, [label, label, ''], await toggle.evaluate(button =>
        [button.getAttribute('aria-label'), button.title, button.textContent.trim()]));
      for (const width of [320, 901, 1440]) {
        await page.setViewportSize({ width, height: 900 });
        const at = await page.evaluate(() => {
          const button = document.querySelector('#theme-toggle').getBoundingClientRect();
          const select = document.querySelector('#language-select').getBoundingClientRect();
          const text = document.createRange();
          text.selectNodeContents(document.querySelector('.brand'));
          const brand = text.getBoundingClientRect();
          return {
            menu: Math.round(select.left - button.right),
            sameRow: button.top < select.bottom && select.top < button.bottom,
            brand: Math.round(button.left - brand.right),
            overflow: document.documentElement.scrollWidth - innerWidth,
          };
        });
        check(`${locale} ${theme} at ${width}px`, 'menu >= 0 on the same row, brand >= 4, overflow <= 0', at,
          at.menu >= 0 && at.sameRow && at.brand >= 4 && at.overflow <= 0);
      }
      if (locale === 'en-US') {
        await page.setViewportSize({ width: 320, height: 900 });
        await page.locator('.site-header').screenshot({ path: join(SCREENSHOTS, `header-320-${theme}.png`) });
      }
    }
    await context.close();
  }
  done();
});

test('every page is dark in the dark theme', { timeout: 120000 }, async (t) => {
  const { browser, origin, store } = await fixture(t);
  const { check, done } = themeChecks();
  await mkdir(SCREENSHOTS, { recursive: true });
  const { authKey, contactPublicKey, encryptedPrivateKey } = await createTaskCredentials();
  const place = { signature: 'Neighbour', images: [], location: { latitude: 43.65, longitude: -79.38 }, mapVisible: true };
  const task = extra => store.create({ ...place, type: 'task', description: 'Test notice for the theme check.',
    options: [], authKey, contactPublicKey, encryptedPrivateKey, ...extra });
  const poll = await store.create({ ...place, title: 'Trees for our street?', options: ['Yes', 'No'] });
  await store.vote(poll.id, 'theme-voter', 1);
  const help = await task({ title: 'Water the garden', reward: 'Coffee' });
  const wanted = await task({ title: 'Moving boxes', taskKind: 'wanted' });
  const found = await task({ title: 'Found a keyring', taskKind: 'found' });
  const lost = await task({ title: 'Lost a blue umbrella', taskKind: 'lost' });
  const sale = await store.create({ ...place, type: 'sale', title: 'Pine bookshelf', description: 'Ready for pickup.',
    options: [], giveawayVersion: 1, pickupLocation: 'Library entrance' });

  const context = await browser.newContext({ locale: 'en-US', viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' });
  await context.addInitScript(themeProbe);
  const page = await context.newPage();
  page.setDefaultTimeout(15000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(origin);
  await page.locator('.home-hero').waitFor();
  await page.screenshot({ path: join(SCREENSHOTS, 'home-light.png'), fullPage: true });
  await page.evaluate(path => localStorage.setItem('scaletag-saved-posts',
    JSON.stringify([{ path, title: 'Trees for our street?' }])), `/vote/${poll.id}`);
  await page.locator('#theme-toggle').click();
  // A real secret, so that its page and its result are the ones visitors see.
  await page.goto(`${origin}/secrex`);
  await page.locator('#secrex-text').fill('Theme check');
  await page.locator('#secrex-create').click();
  const shareLink = page.locator('#secrex-link');
  await shareLink.waitFor();
  const secret = new URL(await shareLink.inputValue()).pathname;
  const resultCard = await page.locator('.secrex-qr-card').evaluate(card => themeProbe.luminance(card));
  check('secrex result card is dark', 'luminance <= 0.1', resultCard, resultCard <= 0.1);
  check('secrex QR background', LIGHT_PAGE, await page.locator('#secrex-qr').evaluate(image => getComputedStyle(image).backgroundColor));
  await page.screenshot({ path: join(SCREENSHOTS, 'dark-secrex-result.png'), fullPage: true });

  // The one list of routes; the labels keep generated IDs and keys out of the log.
  for (const [label, path, ...cards] of [
    ['home', '/', '.home-hero', '.home-install', '.home-story-links a'],
    ['create-poll', '/create', '.form-card', '.location-box'],
    ['create-task', '/create/task', '.form-card'],
    ['create-sale', '/create/sale', '.form-card'],
    ['create-wanted', '/create/wanted', '.form-card'],
    ['create-found', '/create/found', '.form-card'],
    ['create-lost', '/create/lost', '.form-card'],
    ['create-secrex', '/create/secrex', '.secrex-card', '.secrex-guide'],
    ['secrex-open', secret, '.secrex-card', '.secrex-guide'],
    ['list', '/PostList', '.poll-list-card', '.task-list-card', '.sale-list-card'],
    ['saved', '/saved', '.saved-posts li'],
    ['poll', `/vote/${poll.id}`, '.ballot-card', '.share-card'],
    ['task', `/task/${help.id}`, '.share-card', '.social-card'],
    ['wanted', `/task/${wanted.id}`, '.share-card', '.social-card'],
    ['found', `/task/${found.id}`, '.share-card', '.social-card'],
    ['lost', `/task/${lost.id}`, '.share-card', '.social-card'],
    ['sale', `/sale/${sale.id}`, '.share-card'],
    ['task-manage', `/task/${help.id}/manage#key=${authKey}`, '.manage-card'],
    ['help', '/help', '.help-topic'],
    ['privacy', '/privacy'],
    ['install', '/install', '.install-steps'],
  ]) {
    await page.goto(origin + path);
    await page.locator('#theme-toggle').waitFor();
    await page.locator('main h1').first().waitFor();
    for (const card of cards)
      await page.locator(`${card}:visible`).first().waitFor().catch(() => {}); // The check below reports a missing card.
    check(`${label} page and text`, { theme: 'dark', page: DARK_PAGE, body: DARK_TEXT, main: DARK_TEXT }, await page.evaluate(() => ({
      theme: document.documentElement.dataset.theme,
      page: themeProbe.background(document.body),
      body: getComputedStyle(document.body).color,
      main: getComputedStyle(document.querySelector('main')).color,
    })));
    for (const selector of ['.site-header', ...cards]) {
      const found = await page.locator(`${selector}:visible`).evaluateAll(elements => elements.map(element =>
        ({ background: themeProbe.background(element), luminance: Number(themeProbe.luminance(element).toFixed(3)) })));
      check(`${label} ${selector} is dark`, 'at least one, luminance <= 0.1', found.slice(0, 6),
        found.length > 0 && found.every(({ luminance }) => luminance <= 0.1));
    }
    await page.screenshot({ path: join(SCREENSHOTS, `dark-${label}.png`), fullPage: true });
  }
  check('page errors', [], errors);
  await context.close();
  done();
});

test('the light theme keeps the previous styles and the header links have no border', async (t) => {
  const { browser, origin, store } = await fixture(t);
  const { check, done } = themeChecks();
  await store.create({ title: 'Trees for our street?', signature: 'Neighbour', options: ['Yes', 'No'], images: [],
    location: { latitude: 43.65, longitude: -79.38 }, mapVisible: true });
  const context = await browser.newContext({ locale: 'en-US', viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' });
  await context.addInitScript(themeProbe);
  const page = await context.newPage();
  // Values of main at bad7012, before the dark theme.
  const line = '1px solid rgb(217, 224, 223)';
  const primary = { backgroundColor: 'rgb(201, 22, 44)', color: 'rgb(255, 255, 255)',
    borderTop: '1px solid rgb(201, 22, 44)', borderTopLeftRadius: '5px', fontWeight: '700' };
  const expected = {
    '/create': {
      body: { color: 'rgb(12, 37, 59)', fontSize: '16px' },
      '.site-header': { backgroundColor: LIGHT_PAGE, borderBottom: line },
      '.header-inner': { minHeight: '94px' },
      '.form-card': { backgroundColor: 'rgb(248, 248, 243)', color: 'rgb(12, 37, 59)', borderTop: line,
        borderTopLeftRadius: '8px', paddingTop: '32px' },
      '.publish-button': primary,
    },
    '/PostList': {
      '.poll-list-card': { backgroundColor: LIGHT_PAGE, color: 'rgb(12, 37, 59)', borderTop: line,
        borderTopLeftRadius: '8px', paddingTop: '23px' },
      '.list-heading .button': primary,
    },
  };
  const read = (selector, names) => page.locator(selector).first().evaluate((element, names) => {
    const style = getComputedStyle(element);
    return Object.fromEntries(names.map(name => [name, style[name]]));
  }, names);
  const borders = async theme => {
    for (const href of ['/PostList', 'https://secrex.scaletag.top'])
      check(`${theme} border widths of ${href}`, ['0px', '0px', '0px', '0px'],
        Object.values(await read(`.site-header nav a[href="${href}"]`, ['borderTopWidth', 'borderRightWidth', 'borderBottomWidth', 'borderLeftWidth'])));
  };
  for (const [path, styles] of Object.entries(expected)) {
    await page.goto(origin + path);
    for (const round of ['first visit', 'after dark and back']) {
      await page.locator(Object.keys(styles).at(-1)).first().waitFor();
      if (round !== 'first visit') {
        await page.locator('#theme-toggle').click();
        await borders(`${path} dark`);
        await page.locator('#theme-toggle').click();
      }
      check(`${path} page background, ${round}`, LIGHT_PAGE, await page.evaluate(() => themeProbe.background(document.body)));
      for (const [selector, style] of Object.entries(styles))
        check(`${path} ${selector}, ${round}`, style, await read(selector, Object.keys(style)));
      await borders(`${path} light, ${round}`);
    }
  }
  await context.close();
  done();
});
