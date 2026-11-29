import test, { after, before, describe } from 'node:test';
import assert from 'node:assert/strict';
import { browserSkipReason, launchBrowser } from '../../test-support/browser.js';
import { ADMIN_PASSWORD, startConsole } from '../../test-support/lab.js';
import { exitWhenIdle } from '../../test-support/exit-guard.js';

// When the console fetches the machine list (apps/web/refresh-policy.js), in a real browser. The list once went over the network every second; it now goes every half minute, and
// at once when there is a reason. These tests check both halves: that it is quiet when nothing happens, and that nothing a person waits for got slower than they would notice.
const skip = await browserSkipReason();

describe('how often the console fetches the machine list', { skip: skip ?? false }, () => {
  let lab, browser;
  before(async () => { lab = await startConsole(); browser = await launchBrowser(); });
  after(async () => { await browser?.close(); await lab?.close(); exitWhenIdle(); });

  const signedInPage = async (rows = 2) => {
    const page = await browser.newPage(); await page.goto(lab.url);
    for (let attempt = 1; ; attempt++) {                       // a click on "Sign in" is sometimes lost on a slow runner (see console.e2e.test.js)
      await page.fill('#login-form [name=username]', 'admin'); await page.fill('#login-form [name=password]', ADMIN_PASSWORD);
      await page.clickText('Sign in →', '#login-form');
      try { await page.waitFor(wanted => document.querySelectorAll('#view-inventory tbody tr').length === wanted, rows, { timeout: attempt < 3 ? 8000 : 20000 }); return page; } catch (error) { if (attempt === 3) throw error; console.error(`e2e: sign-in attempt ${attempt} had no effect; trying again`); }
    }
  };
  const startCounting = page => page.evaluate(() => { performance.setResourceTimingBufferSize(2000); performance.clearResourceTimings(); });
  const counted = page => page.evaluate(() => {
    const paths = performance.getEntriesByType('resource').map(entry => new URL(entry.name)).filter(url => url.pathname.startsWith('/api/v1/'));
    return { list: paths.filter(url => url.pathname === '/api/v1/resources').length, measurements: paths.filter(url => url.pathname === '/api/v1/performance/latest').length, tasks: paths.filter(url => url.pathname === '/api/v1/tasks').length };
  });
  const sleep = (page, ms) => page.evaluate(time => new Promise(resolve => setTimeout(resolve, time)), ms);
  const machine = async name => (await lab.api('GET', '/api/v1/resources?resourceType=virtual_machine')).json.items.find(item => item.name === name);
  const rowText = (page, name) => page.evaluate(wanted => [...document.querySelectorAll('#view-inventory tbody tr')].find(row => row.textContent.includes(wanted))?.textContent ?? '', name);
  const rowHas = (page, name, text, timeout) => page.waitFor((wanted, expected) => [...document.querySelectorAll('#view-inventory tbody tr')].find(row => row.textContent.includes(wanted))?.textContent.includes(expected), name, text, { timeout });

  test('a console that is left alone keeps asking for tasks every five seconds and leaves the machine list alone', async () => {
    const page = await signedInPage();
    await sleep(page, 1500);
    await startCounting(page);
    await sleep(page, 16000);
    const seen = await counted(page);
    assert.ok(seen.tasks >= 3, `the five-second refresh goes on: ${JSON.stringify(seen)}`);
    assert.ok(seen.list <= 1, `the machine list was fetched ${seen.list} times in 16 seconds (it used to be about 16)`);
    assert.ok(seen.measurements <= 1, `the performance numbers were fetched ${seen.measurements} times in 16 seconds`);
    await page.close();
  });

  // The list is what is checked, not the machine's state on screen: the lab's mock provider reports the same inventory at every discovery, so a few seconds after the operation the
  // machine reads as it did before (a real provider reports what is true).
  test('an operation started somewhere else makes the console fetch the list at its next refresh, not after half a minute', async () => {
    const page = await signedInPage();
    const target = await machine('nuvrion-db-01');
    await sleep(page, 1500);
    await startCounting(page);
    await sleep(page, 5500);
    assert.equal((await counted(page)).list, 0, 'nothing has happened, so the list is not fetched');
    const started = Date.now();
    const accepted = await lab.api('POST', `/api/v1/resources/${target.id}/operations`, { operation: 'start' }, { 'idempotency-key': `refresh-test-${started}` });
    assert.equal(accepted.status, 202, JSON.stringify(accepted.json));
    await page.waitFor(() => performance.getEntriesByType('resource').some(entry => new URL(entry.name).pathname === '/api/v1/resources'), { timeout: 7500 });
    assert.ok(Date.now() - started < 7500, 'one five-second refresh, with room for a slow runner');
    await page.close();
  });

  test('a change that nothing announces still arrives by itself within the half minute', async () => {
    const page = await signedInPage();
    const target = await machine('nuvrion-app-01');
    assert.equal((await rowText(page, 'nuvrion-app-01')).includes('quietly'), false);
    assert.equal((await lab.api('POST', '/api/v1/tag-operations', { resourceIds: [target.id], set: [{ key: 'changed', value: 'quietly' }] })).status, 200);
    await rowHas(page, 'nuvrion-app-01', 'quietly', 45000);          // no task and no change of health: only the half-minute fetch can bring it
    await page.close();
  });

  test('opening a page after a few seconds shows what is true now', async () => {
    const page = await signedInPage();
    const target = await machine('nuvrion-app-01');
    assert.equal((await lab.api('POST', '/api/v1/tag-operations', { resourceIds: [target.id], set: [{ key: 'opened', value: 'afresh' }] })).status, 200);
    await sleep(page, 6000);
    await startCounting(page);
    await page.click('#navigation button[data-view=overview]');
    await page.click('#navigation button[data-view=inventory]');
    await rowHas(page, 'nuvrion-app-01', 'afresh', 4000);
    assert.ok((await counted(page)).list >= 1);
    await page.close();
  });

  // The five-second refresh asks for the saved views too. This holds one such answer, asked for before a view is saved, and hands it to the page only afterwards.
  test('a list of saved views asked for before a view was saved does not take the new view out of use', async () => {
    const page = await signedInPage();
    await page.click('#navigation button[data-view=inventory]');
    await page.fill('#inventory-search', 'app-01');
    await page.click('#views-button'); await page.click('[data-view-save]');
    await page.fill('#view-name', 'Saved during a refresh');
    await page.evaluate(() => {
      const real = window.fetch;
      window.heldViews = null;
      window.fetch = (...args) => {
        if (window.heldViews || (args[1]?.method ?? 'GET') !== 'GET' || new URL(args[0], location.href).pathname !== '/api/v1/saved-views') return real(...args);
        const answer = real(...args);                                // sent now, so the server answers without the new view
        return new Promise(resolve => { window.heldViews = { release: () => resolve(answer) }; });
      };
    });
    await page.waitFor(() => Boolean(window.heldViews), { timeout: 12000 });
    await page.click('#view-save');
    await page.waitFor(() => !document.getElementById('view-dialog').open, { timeout: 8000 });
    await page.evaluate(() => window.heldViews.release());           // the old answer arrives after the view was saved
    await page.waitFor(() => document.getElementById('views-panel').textContent.includes('Saved during a refresh'), { timeout: 12000 });
    await page.waitFor(() => document.getElementById('views-button').textContent === 'Views: Saved during a refresh', { timeout: 8000 });
    await page.close();
  });

  // Last, because it adds a Workstation agent to the lab. The operation stays "running" until the test lets the agent report it done, so there is time to watch.
  test('while an operation is followed, the console asks about that one machine and leaves the whole list alone', async () => {
    const agent = await lab.addWorkstationAgent();
    const path = 'D:\\VMs\\followed\\followed.vmx';
    const report = powerState => agent.report([{ id: path, nativeId: path, name: 'followed-vm', path, powerState, vcpuCount: 2, memoryBytes: 4 * 1024 ** 3, privateIps: ['10.0.0.77'], toolsStatus: 'Running', hardware: { cdDvdDrives: [] } }]);
    await report('stopped');
    await agent.discover();
    const target = await machine('followed-vm');
    const page = await signedInPage(3);
    const powerOnDisabled = disabled => page.waitFor(wanted => [...document.querySelectorAll('#vm-action-toolbar button')].some(button => button.textContent.includes('Power on') && button.disabled === wanted), disabled, { timeout: 15000 });
    await page.click(`#vm-sidebar-list button[data-select-resource="${target.id}"]`);
    await powerOnDisabled(false);
    await page.clickText('Power on', '#vm-action-toolbar');
    await page.waitFor(() => document.getElementById('confirm-dialog').open);
    await startCounting(page);
    await page.click('#confirm-action');
    await sleep(page, 8000);
    const during = await counted(page);
    const single = await page.evaluate(id => performance.getEntriesByType('resource').filter(entry => new URL(entry.name).pathname === `/api/v1/resources/${id}`).length, target.id);
    assert.ok(single >= 4, `the machine being operated on was asked about ${single} times in 8 seconds, and the list ${during.list} times`);
    assert.ok(during.list <= 3, `the whole list was fetched ${during.list} times while one operation was followed (it used to be about 9)`);

    await agent.completeCommands('running');                          // the end still reaches the screen without anyone pressing Refresh
    await report('running');
    await agent.discover();
    await page.click('#page-title');                                  // the console does not redraw under a pointer that rests on the machine's details, and ours was left there by "Confirm"
    await powerOnDisabled(true);
    await page.close();
  });
});
