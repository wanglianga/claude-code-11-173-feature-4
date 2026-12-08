// 173-4 缺陷保障核对页 · Chromium 验证脚本
//
// 取证目标（题面要求）：
//  1. Chromium 禁缓存冷开，到“首份结算状态稳定”，统计实际取得的脚本响应体（预算 16 KiB）；
//  2. 完整演练：第 0 日尾款 10,000 到账即“尾款已付”；保函 BG-E17（2,000，东卧室）独立确认前
//     恒为“待核”，此时下载被拦截、拿不到核对单；确认后下载第 0 日核对单（保障有效）；
//     推进到第 10 日（无展期）后再次制作，核对单必须标出“保障已失效”，尾款仍已付；
//  3. 分别记录首次/再次生成的制作请求、响应体字节、点击到下载用时，并保存两份实际文件，
//     逐字段核对保函号、金额、日期、保障状态；
//  4. 另跑“柜台只留第 0 日凭据”的独立冷开会话（从业主入口 /index.html 内嵌核对区办理）。
//
// 运行：先启动 `python3 server.py dist --port 8080`，再 `cd tests && node verify.mjs`
// 依赖：playwright（本机全局 1.65.1；tests/node_modules/playwright 软链到全局，或 npm i）。
import { chromium } from 'playwright';
import { mkdirSync, writeFileSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const BASE = (process.env.BASE_URL || 'http://127.0.0.1:8080').replace(/\/+$/, '');
const KIB = 1024;
const SCRIPT_BUDGET = 16 * KIB; // 题面：实际取得的脚本响应体最多 16 KiB
const OUT = join(HERE, 'results');
const FILES = join(OUT, 'files');
mkdirSync(FILES, { recursive: true });

const results = {
  task: '173-4 缺陷保障核对页',
  startedAt: new Date().toISOString(),
  base: BASE,
  scriptBudgetBytes: SCRIPT_BUDGET,
  checks: [],
  coldStarts: [],
  generations: [],
  scenarios: {},
  serverGate: {},
};
let failures = 0;

function check(name, ok, detail = '') {
  results.checks.push({ name, ok: !!ok, detail: String(detail) });
  if (!ok) failures += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
}

const text = async (page, sel) => (await page.locator(sel).textContent()).trim();

// 为页面挂网络记录：请求清单 + 脚本/制作接口响应体实际字节。
function wireNetwork(page) {
  const requests = [];
  const responses = [];
  page.on('request', (r) => {
    requests.push({ method: r.method(), url: r.url(), path: new URL(r.url()).pathname, postData: r.postData() || null });
  });
  page.on('response', async (r) => {
    const u = new URL(r.url());
    const ct = r.headers()['content-type'] || '';
    const isScript = /\.(js|mjs)(\?|$)/.test(u.pathname) || ct.includes('javascript');
    const isChecklist = u.pathname === '/api/checklist';
    let bodyBytes = null;
    if (isScript || isChecklist) {
      try { bodyBytes = (await r.body()).length; } catch { bodyBytes = null; }
    }
    responses.push({
      status: r.status(), path: u.pathname, contentType: ct,
      contentLengthHeader: r.headers()['content-length'] ? Number(r.headers()['content-length']) : null,
      bodyBytes, isScript, isChecklist,
    });
  });
  return { requests, responses };
}

async function newColdPage(browser, entry) {
  const context = await browser.newContext({ cacheEnabled: false, acceptDownloads: true }); // 真冷开：禁 HTTP 缓存
  const page = await context.newPage();
  const net = wireNetwork(page);
  await page.goto(BASE + entry, { waitUntil: 'domcontentloaded' });
  // 首份结算状态稳定：核对面板挂载、两行状态都渲染出非空文本，再等 400ms 收齐冷开响应。
  await page.waitForSelector('[data-warranty-app] #paid', { timeout: 8000 });
  await page.waitForFunction(() => {
    const p = document.querySelector('#paid');
    const c = document.querySelector('#cover');
    return p && c && p.textContent.trim() && c.textContent.trim();
  }, { timeout: 8000 });
  await page.waitForTimeout(400);
  const scripts = net.responses.filter((r) => r.isScript);
  const maxScript = scripts.reduce((m, r) => Math.max(m, r.bodyBytes ?? 0), 0);
  const probe = {
    entry,
    initialPaid: await text(page, '#paid'),
    initialCover: await text(page, '#cover'),
    scriptResponses: scripts.map((r) => ({ path: r.path, status: r.status, bodyBytes: r.bodyBytes, kiB: +((r.bodyBytes ?? 0) / KIB).toFixed(2) })),
    maxScriptBodyBytes: maxScript,
    maxScriptKiB: +(maxScript / KIB).toFixed(2),
    within16KiB: maxScript <= SCRIPT_BUDGET,
    allRequestPaths: net.requests.map((r) => r.path),
  };
  results.coldStarts.push(probe);
  check(`冷开 ${entry}：首份结算状态稳定（尾款待付 / 保函待核）`,
    probe.initialPaid.includes('待付') && probe.initialCover.includes('待核'),
    `paid="${probe.initialPaid}" cover="${probe.initialCover}"`);
  check(`冷开 ${entry}：实际取得的脚本响应体 ≤ 16 KiB`,
    probe.within16KiB, `最大脚本 ${maxScript} B = ${probe.maxScriptKiB} KiB；` +
    scripts.map((s) => `${s.path}=${s.bodyBytes}B`).join(', '));
  check(`冷开 ${entry}：未预载旧制作程序 print.mjs（无 modulepreload 式抢载）`,
    !net.responses.some((r) => r.path.includes('print.mjs')),
    net.requests.map((r) => r.path).join(' -> '));
  return { context, page, net, probe };
}

const FILE_CHECKS = [
  ['guaranteeNo', (c) => c.includes('保函号：BG-E17'), '保函号 BG-E17'],
  ['guaranteeAmount', (c) => c.includes('保函金额：2,000 元（CNY 2000）'), '保函金额 2,000 元（2000）'],
  ['finalPayment', (c) => c.includes('金额：10,000 元（CNY 10000）') && c.includes('尾款状态：已付'), '尾款 10,000 元已付'],
  ['extensionNone', (c) => c.includes('展期记录：无'), '无展期记录'],
];

// 执行一次“点击下载 -> 制作请求 -> 下载落盘 -> 文件核对”，返回取证记录。
async function generateChecklist(page, net, { scenario, label, day, saveName }) {
  const dlPromise = page.waitForEvent('download', { timeout: 15000 })
    .then((d) => { clickToDownloadMs = Date.now() - t0; return d; });
  const respPromise = page.waitForResponse((r) => r.url().includes('/api/checklist'), { timeout: 15000 });
  let clickToDownloadMs = null;
  const t0 = Date.now();
  await page.click('#print');
  const download = await dlPromise;
  const response = await respPromise;
  const respBody = await response.body();
  const request = response.request();

  const savePath = join(FILES, saveName);
  await download.saveAs(savePath);
  const fileBytes = statSync(savePath).size;
  const content = readFileSync(savePath, 'utf8');

  let reqBody = null;
  try { reqBody = request.postData() ? JSON.parse(request.postData()) : null; } catch { reqBody = request.postData(); }

  const dateExpect = day === 0 ? '2026-12-08' : '2026-12-18';
  const statusLineOk = day === 0
    ? /本时点保障状态：保障有效(?!（)/.test(content) && !content.includes('本时点保障状态：保障已失效')
    : content.includes('本时点保障状态：保障已失效');
  const dayOk = content.includes(`生成时点：第 ${day} 日`) && content.includes(dateExpect);
  const checks = {};
  for (const [key, fn, desc] of FILE_CHECKS) { checks[key] = fn(content); check(`[${label}] 文件核对：${desc}`, checks[key]); }
  check(`[${label}] 文件核对：日期含“第 ${day} 日 / ${dateExpect}”`, dayOk, `day=${day} date=${dateExpect}`);
  check(`[${label}] 文件核对：保障状态${day === 0 ? '为“保障有效”' : '标出“保障已失效”'}`, statusLineOk,
    (content.match(/本时点保障状态：[^\n]*/) || [''])[0]);
  check(`[${label}] 制作请求为 POST /api/checklist 且请求体 day=${day}, confirmed=true`,
    request.method() === 'POST' && new URL(request.url()).pathname === '/api/checklist' &&
    reqBody?.day === day && reqBody?.confirmed === true,
    `${request.method()} ${new URL(request.url()).pathname} body=${JSON.stringify(reqBody)}`);
  check(`[${label}] 响应体字节与实际下载文件字节一致`, respBody.length === fileBytes,
    `responseBody=${respBody.length} B file=${fileBytes} B`);
  check(`[${label}] 点击到下载用时 < 5000ms`, clickToDownloadMs !== null && clickToDownloadMs < 5000, `${clickToDownloadMs} ms`);

  const rec = {
    scenario, label, day,
    productionRequest: { method: request.method(), path: '/api/checklist', requestBody: reqBody },
    responseBodyBytes: respBody.length,
    responseHeaderBytes: response.headers()['content-length'] ? Number(response.headers()['content-length']) : null,
    clickToDownloadMs,
    suggestedFilename: download.suggestedFilename(),
    savedFile: savePath,
    savedFileName: saveName,
    fileBytes,
    checklistNo: (content.match(/核对单号：(\S+)/) || [])[1] || null,
    statusLine: (content.match(/本时点保障状态：([^\n]+)/) || [, ''])[1],
    dateLine: (content.match(/生成时点：([^\n]+)/) || [, ''])[1],
    contentChecks: { ...checks, dayOk, statusLineOk },
    content,
  };
  results.generations.push(rec);
  return rec;
}

const browser = await chromium.launch({ headless: true, args: ['--no-sandbox'] });
try {
  // ============ 主场景：Chromium 冷开 /warranty.html，同一会话连续留第0日、第10日两份 ============
  const main = await newColdPage(browser, '/warranty.html');
  const { page, net } = main;

  // 1) 第 0 日尾款到账
  await page.click('#deposit');
  await page.waitForFunction(() => document.querySelector('#paid')?.textContent.includes('已付'), { timeout: 5000 });
  const paidAfterDeposit = await text(page, '#paid');
  const paidDetail = await text(page, '#paid-detail');
  const coverAfterDeposit = await text(page, '#cover');
  check('登记尾款到账后：尾款 10,000 元即标已付（含付款记录号）',
    paidAfterDeposit.includes('已付') && /10[,，]?000/.test(paidAfterDeposit) && paidDetail.includes('PMT-E17-FINAL-10000'),
    `${paidAfterDeposit} | ${paidDetail}`);
  check('尾款到账后保函仍独立显示“待核”，未被“已结清”盖掉（核心修复）',
    coverAfterDeposit.includes('待核') && !coverAfterDeposit.includes('已结清') &&
    (await page.getByText('已结清').count()) === 0,
    `cover="${coverAfterDeposit}"；页面“已结清”出现次数=${await page.getByText('已结清').count()}`);
  check('登记尾款只发出 GET /api/payments 读取，不发出制作请求',
    net.requests.some((r) => r.path === '/api/payments') && net.requests.filter((r) => r.path === '/api/checklist').length === 0,
    net.requests.map((r) => r.path).join(', '));

  // 2) 保函独立确认前尝试下载：必须被拦截、无下载、无制作请求
  const blockedDl = page.waitForEvent('download', { timeout: 1500 }).then(() => 'download').catch(() => null);
  const checklistBeforeBlock = net.requests.filter((r) => r.path === '/api/checklist').length;
  await page.click('#print');
  const blockedDownload = await blockedDl;
  await page.waitForFunction(() => /不得取得核对单|不发出制作请求|待核/.test(document.querySelector('#result')?.textContent || ''), { timeout: 4000 });
  const blockedResult = await text(page, '#result');
  const checklistAfterBlock = net.requests.filter((r) => r.path === '/api/checklist').length;
  check('保函待核时办理下载：不产生下载文件', blockedDownload === null, `downloadEvent=${blockedDownload}`);
  check('保函待核时办理下载：未发出 /api/checklist 制作请求', checklistBeforeBlock === 0 && checklistAfterBlock === 0,
    `checklist requests ${checklistBeforeBlock} -> ${checklistAfterBlock}`);
  check('拦截提示明确说明保函待核、不得取得核对单', blockedResult.includes('待核') && blockedResult.includes('核对单'), blockedResult);

  // 3) 独立核验保函（GET /confirm.json，附件数据 + 175ms 延迟）
  const confirmRespP = page.waitForResponse((r) => r.url().includes('/confirm.json'), { timeout: 8000 });
  await page.click('#confirm');
  const confirmResp = await confirmRespP;
  const confirmBody = await confirmResp.text();
  await page.waitForFunction(() => document.querySelector('#cover')?.textContent.includes('保障有效'), { timeout: 6000 });
  const coverConfirmed = await text(page, '#cover');
  check('独立确认读取附件 /confirm.json 且数据为 BG-E17/2000/until=10',
    confirmResp.status() === 200 && JSON.parse(confirmBody).id === 'BG-E17' &&
    JSON.parse(confirmBody).amount === 2000 && JSON.parse(confirmBody).until === 10,
    `${confirmResp.status()} ${confirmBody.trim()}（实际延迟约 175ms）`);
  check('确认后第 0 日：保函显示 BG-E17 · 2,000 元 · 保障有效',
    coverConfirmed.includes('BG-E17') && coverConfirmed.includes('2,000') && coverConfirmed.includes('保障有效'),
    coverConfirmed);

  // 4) 首次生成：第 0 日核对单（保障有效）
  const gen0 = await generateChecklist(page, net, {
    scenario: 'same-session-two-files', label: '首次·第0日', day: 0,
    saveName: 'BG-E17-核对单-第0日-保障有效.txt',
  });
  await page.screenshot({ path: join(OUT, 'shot-warranty-day0-valid.png'), fullPage: true });
  check('第 0 日生成后台账新增 1 条且状态为保障有效',
    await page.locator('#doc-list li').count() === 1 && (await text(page, '#doc-list')).includes('保障有效'),
    await text(page, '#doc-list'));

  // 5) 推进到第 10 日（无展期）
  await page.click('#time');
  await page.waitForFunction(() => document.querySelector('#cover')?.textContent.includes('保障已失效'), { timeout: 5000 });
  const coverDay10 = await text(page, '#cover');
  const paidDay10 = await text(page, '#paid');
  check('推进第 10 日无展期：保函重算为“保障已失效”', coverDay10.includes('保障已失效'), coverDay10);
  check('第 10 日尾款仍为已付（付款记录停留在第 0 日）', paidDay10.includes('已付') && /10[,，]?000/.test(paidDay10), paidDay10);
  await page.screenshot({ path: join(OUT, 'shot-warranty-day10-expired.png'), fullPage: true });

  // 6) 再次生成：第 10 日核对单（保障已失效）
  const gen10 = await generateChecklist(page, net, {
    scenario: 'same-session-two-files', label: '再次·第10日', day: 10,
    saveName: 'BG-E17-核对单-第10日-保障已失效.txt',
  });
  check('第 10 日生成后台账共 2 条，分别标注两个时点状态',
    await page.locator('#doc-list li').count() === 2 &&
    (await text(page, '#doc-list')).includes('第 0 日') && (await text(page, '#doc-list')).includes('第 10 日'),
    await text(page, '#doc-list'));
  await main.context.close();

  // ============ 次要场景：柜台只留第 0 日凭据（全新冷开会话，从业主首页 /index.html 办理） ============
  const single = await newColdPage(browser, '/index.html');
  const sp = single.page;
  const roomLine = await text(sp, '#room');
  check('业主首页交接区域沿用：#room 默认东卧室 E17/HJ-E17', roomLine.startsWith('东卧室') && roomLine.includes('E17') && roomLine.includes('HJ-E17'), roomLine);
  check('业主首页内嵌同一缺陷保障核对区（按钮 id 齐备）',
    await sp.locator('#deposit,#confirm,#time,#print').count() === 4);
  await sp.click('#deposit');
  await sp.waitForFunction(() => document.querySelector('#paid')?.textContent.includes('已付'), { timeout: 5000 });
  await sp.click('#confirm');
  await sp.waitForFunction(() => document.querySelector('#cover')?.textContent.includes('保障有效'), { timeout: 6000 });
  const genSingle = await generateChecklist(sp, single.net, {
    scenario: 'counter-only-day0', label: '单凭据·第0日(首页)', day: 0,
    saveName: 'single-BG-E17-核对单-第0日-保障有效.txt',
  });
  check('单凭据场景：会话内只制作 1 份且为第 0 日有效单',
    await sp.locator('#doc-list li').count() === 1 && genSingle.checklistNo === 'CL-BG-E17-D00-20261208',
    `${genSingle.checklistNo} / ${genSingle.statusLine}`);
  await sp.screenshot({ path: join(OUT, 'shot-index-embedded-day0.png'), fullPage: true });
  await single.context.close();

  // ============ 服务端闸门与数据接口（Node 侧直连） ============
  const gate = await fetch(BASE + '/api/checklist', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ day: 0 }),
  });
  const gateJson = await gate.json().catch(() => ({}));
  results.serverGate.withoutConfirm = { status: gate.status, body: gateJson };
  check('服务端闸门：未确认 POST /api/checklist 返回 409', gate.status === 409 && gateJson.error === 'guarantee_not_confirmed',
    `status=${gate.status} error=${gateJson.error}`);

  const badDay = await fetch(BASE + '/api/checklist', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ day: 'not-a-day', confirmed: true }),
  });
  check('服务端参数校验：非法 day 返回 400', badDay.status === 400, `status=${badDay.status}`);

  const payments = await (await fetch(BASE + '/api/payments')).json();
  const p0 = payments.records?.[0];
  results.serverGate.payments = p0;
  check('GET /api/payments：第 0 日竣工尾款 10,000 元记录齐备',
    p0 && p0.id === 'PMT-E17-FINAL-10000' && p0.amount === 10000 && p0.day === 0 && p0.date === '2026-12-08',
    JSON.stringify(p0));
} finally {
  await browser.close();
}

results.finishedAt = new Date().toISOString();
results.failures = failures;
writeFileSync(join(OUT, 'warranty-verify.json'), JSON.stringify(results, null, 2), 'utf-8');

// ---------- 人工可读报告 ----------
const md = [];
md.push('# 173-4 缺陷保障核对页 · Chromium 验证记录', '');
md.push(`- 执行时间：${results.startedAt} ~ ${results.finishedAt}`);
md.push(`- 目标地址：${BASE}`);
md.push(`- 浏览器：Playwright ${'1.65.1'} + 本机 Chromium（禁缓存新上下文 = 真冷开）`);
md.push(`- 结论：**${failures === 0 ? '全部通过（' + results.checks.length + ' 项）' : failures + ' 项失败'}**`, '');

md.push('## 一、冷开脚本响应体预算（题面上限 16 KiB = 16,384 B）', '');
md.push('| 入口 | 首份结算稳定时初始状态 | 脚本响应 | 响应体字节 | KiB | ≤16KiB |');
md.push('| --- | --- | --- | --- | --- | --- |');
for (const c of results.coldStarts) {
  const scripts = c.scriptResponses.map((s) => `${s.path}(${s.bodyBytes}B)`).join('<br>') || '无脚本';
  md.push(`| \`${c.entry}\` | paid="${c.initialPaid}"；cover="${c.initialCover}" | ${scripts} | ${c.maxScriptBodyBytes} | ${c.maxScriptKiB} | ${c.within16KiB ? 'PASS' : 'FAIL'} |`);
}
md.push('');
md.push('冷开请求顺序（确认未抢载旧制作程序 print.mjs、未预取任何核对单）：');
for (const c of results.coldStarts) md.push(`- \`${c.entry}\`：${c.allRequestPaths.join(' → ')}`);
md.push('');

md.push('## 二、首次 / 再次生成文件的制作请求、响应体字节与点击到下载用时', '');
md.push('| 次序 | 场景/时点 | 制作请求 | 请求体 | 响应体字节 | 文件字节 | 点击→下载 | 下载文件名 | 核对单号/状态行 |');
md.push('| --- | --- | --- | --- | --- | --- | --- | --- | --- |');
for (const g of results.generations) {
  md.push(`| ${g.label} | ${g.scenario} | ${g.productionRequest.method} \`${g.productionRequest.path}\` | \`${JSON.stringify(g.productionRequest.requestBody)}\` | ${g.responseBodyBytes} B | ${g.fileBytes} B | **${g.clickToDownloadMs} ms** | ${g.suggestedFilename} | ${g.checklistNo}；${g.statusLine} |`);
}
md.push('');
md.push('实际保存的两份（及单凭据场景一份）文件：');
for (const g of results.generations) md.push(`- \`${g.savedFile}\`（${g.fileBytes} B）`);
md.push('');

md.push('## 三、打开实际文件逐字段核对（保函号 / 金额 / 日期 / 保障状态）', '');
for (const g of results.generations) {
  md.push(`### ${g.label} — \`${g.savedFileName}\``);
  md.push(`- 日期行：${g.dateLine}`);
  md.push(`- 状态行：${g.statusLine}`);
  md.push('- 自动核对：' + Object.entries(g.contentChecks).map(([k, ok]) => `${k}=${ok ? '✓' : '✗'}`).join('，'));
  md.push('');
  md.push('```text');
  md.push(g.content.trimEnd());
  md.push('```');
  md.push('');
}

md.push('## 四、关键行为断言全表', '');
md.push('| # | 检查项 | 结果 | 备注 |');
md.push('| --- | --- | --- | --- |');
results.checks.forEach((c, i) => {
  md.push(`| ${i + 1} | ${c.name} | ${c.ok ? 'PASS' : 'FAIL'} | ${String(c.detail).replace(/\|/g, '/').replace(/\n/g, ' ').slice(0, 220)} |`);
});
md.push('');
md.push('## 五、服务端闸门与数据', '');
md.push(`- 未确认制作：HTTP ${results.serverGate.withoutConfirm?.status} / \`${results.serverGate.withoutConfirm?.body?.error}\` — ${results.serverGate.withoutConfirm?.body?.message || ''}`);
md.push(`- 付款台账首条：\`${JSON.stringify(results.serverGate.payments)}\``);
md.push('');
writeFileSync(join(OUT, 'warranty-verify.md'), md.join('\n'), 'utf-8');

console.log(`\n报告已写入 tests/results/warranty-verify.md 与 warranty-verify.json；实际文件在 tests/results/files/；失败 ${failures} 项`);
process.exit(failures === 0 ? 0 : 1);
