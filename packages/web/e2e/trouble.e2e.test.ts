// The executor's site in a real browser, when things do not go well.
//
// The connection drops after the hash of a result has reached the chain; the
// person hands in again, and later finishes the upload of the first result.
// The customer then rejects it. The person moves to another browser with the
// backup of their key. What the two
// sides are made of is in stage.ts.
//
// Needs Foundry (anvil) and Google Chrome.

import { readFileSync } from 'node:fs';
import type { Page } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Agent } from '@effectors/mcp';
import { sha256Hex, utf8, type ProtocolDocument, type ServerClient } from '@effectors/protocol';
import { newKey } from '@effectors/protocol/testing';
import { MODE, PHOTOS_TO_PICK, openStage, until, type Stage, type Visitor } from './stage.js';

const PROTOCOL = JSON.parse(readFileSync('examples/resistor-tempco.protocol.json', 'utf8')) as ProtocolDocument;
const READINGS = utf8('resistor,phase,minute,temperature_c,resistance_ohm\n1,cold,1,21.3,999.81\n1,hot,1,60.4,1001.52\n');
const OTHER_READINGS = utf8('resistor,phase,minute,temperature_c,resistance_ohm\n1,cold,1,21.3,999.99\n');
const SUMMARY = 'Measured once per resistor with a handheld meter; the hot plate drifted by two degrees.';
const REASON = 'The protocol asks for four-wire readings every minute for ten minutes; one handheld reading per phase cannot show drift.';

describe(`trouble at the executor's site in Chrome (${MODE})`, () => {
  let stage: Stage;
  let api: ServerClient;
  let customer: Agent;
  let executor: Visitor;
  let page: Page;
  let taskId: string;
  let executorKey: string;
  let backup: string;

  beforeAll(async () => {
    stage = await openStage();
    ({ api, customer, executor } = stage);
    page = executor.page;
  });

  afterAll(async () => {
    await stage?.close();
  });

  const stageShown = (on: Page = page) => on.getByTestId('stage').getAttribute('data-stage');

  it('keeps the result the chain took when the page saw only a failure and the person handed in again', async () => {
    // One place only: once it is handed in, the result is open and review starts.
    taskId = (await customer.postTask({ protocol: PROTOCOL, rewardUsdc: '5', slots: 1, claimHours: 1, workHours: 2, reviewHours: 1 }))
      .taskId;

    await page.goto(`${stage.url}#/tasks/${taskId}`);
    await expect.poll(() => page.getByTestId('protocol').count(), { timeout: 30_000 }).toBe(1);
    await page.getByTestId('take').click();
    await executor.waitForStage('to-do');

    await page.getByTestId('result-summary').fill(SUMMARY);
    for (const id of ['tcr-1', 'tcr-2', 'tcr-3']) await page.getByTestId(`value-${id}`).fill('44');
    await page.getByTestId('value-t-cold').fill('21,4');
    await page.getByTestId('value-t-hot').fill('60.3');
    // A decimal comma is taken, and the form says how it read it.
    expect(await page.locator('tr', { has: page.getByTestId('value-t-cold') }).locator('.read-as').innerText()).toBe('read as 21.4');
    await page.getByTestId('file-readings').setInputFiles({ name: 'readings.csv', mimeType: 'text/csv', buffer: Buffer.from(READINGS) });
    await page.getByTestId('file-photo').setInputFiles(PHOTOS_TO_PICK);
    await expect.poll(() => page.getByTestId('photo-count').innerText(), { timeout: 10_000 }).toContain('3 of at least 3');
    await page.getByTestId('handin-payout-address').fill(newKey().address);
    await page.getByTestId('understood').check();

    // The connection drops at the worst moment: the server has the call and
    // puts it on chain, and the answer never reaches the page. From then on
    // the page cannot read the task again either.
    const taskUrl = `**/api/tasks/${taskId}`;
    await page.route('**/api/relay', async (route) => {
      await route.fetch();
      await page.route(taskUrl, (poll) => poll.abort());
      await route.abort();
    });
    await page.getByTestId('hand-in').click();
    const failures = () => executor.errorsShown().then((errors) => errors.length);
    await expect.poll(failures, { timeout: 3 * 60_000, interval: 500 }).toBe(1);
    await page.unroute('**/api/relay');
    await expect.poll(() => page.getByTestId('stale').count(), { timeout: 30_000 }).toBe(1);

    // The chain holds the hash of what was handed in; the server has no document for it.
    const slot = (await until(() => api.task(taskId), (seen) => seen?.slots[0]?.status === 'submitted'))!.slots[0]!;
    expect(slot).toMatchObject({ status: 'submitted', result: { state: 'missing' } });
    executorKey = slot.executor;

    // The page still shows the form, so the person corrects a word and hands in again.
    // The contract takes a result once: the server tries the second call and sends nothing.
    await page.getByTestId('result-summary').fill(`${SUMMARY} Second try.`);
    await page.getByTestId('hand-in').click();
    await expect.poll(failures, { timeout: 3 * 60_000, interval: 500 }).toBe(2);
    expect((await api.task(taskId))!.slots[0]!.resultHash).toBe(slot.resultHash);

    // Back in touch, the page offers to send the first result: its record was not written over by the second.
    await page.unroute(taskUrl);
    await expect.poll(() => page.getByTestId('finish-upload').count(), { timeout: 30_000 }).toBe(1);
    expect(await page.getByTestId('stale').count()).toBe(0);
    expect(await stageShown()).toBe('in-review');
    expect(await page.getByTestId('finish-upload').innerText()).toContain('the result document (this browser has it)');
    // The page still holds the file it never got to send.
    expect(await page.getByTestId('finish-upload').innerText()).toContain('readings.csv (ready to send)');
    await executor.shot('t1-cut-off');

    // The answer to the hand-in never came, so the page did not give the server the payment: it offers to now.
    expect(await page.getByTestId('payout-arranged').getAttribute('data-arranged')).toBe('false');
    await page.getByTestId('arrange-address').fill(newKey().address);
    await page.getByTestId('arrange').click();
    await expect.poll(() => page.getByTestId('payout-arranged').getAttribute('data-arranged'), { timeout: 30_000 }).toBe('true');
    expect((await api.task(taskId))!.slots[0]!.payoutArranged).toBe(true);
  });

  it('finishes the upload later, from the same files only', async () => {
    // Coming back another day: the page remembers the document, but not the file.
    await page.reload();
    const finish = page.getByTestId('finish-upload');
    await expect.poll(() => finish.count(), { timeout: 30_000 }).toBe(1);
    expect(await finish.innerText()).toContain('the result document (this browser has it)');
    expect(await finish.innerText()).toContain('readings.csv (choose it again below)');

    // A file that is not the one the chain commits to is not sent.
    await page.getByTestId('finish-files').setInputFiles({ name: 'readings.csv', mimeType: 'text/csv', buffer: Buffer.from(OTHER_READINGS) });
    await expect.poll(() => finish.innerText(), { timeout: 10_000 }).toContain('Not part of what you handed in, or changed since: readings.csv.');

    await page.getByTestId('finish-files').setInputFiles({ name: 'renamed.csv', mimeType: 'text/csv', buffer: Buffer.from(READINGS) });
    await expect.poll(() => finish.innerText(), { timeout: 10_000 }).toContain('readings.csv (ready to send)');
    // The photos are cleaned again the same way, so the ones straight from the phone match what the chain holds.
    expect(await finish.innerText()).toContain('photo-1.jpg (choose it again below)');
    await page.getByTestId('finish-files').setInputFiles(PHOTOS_TO_PICK);
    await expect.poll(() => finish.innerText(), { timeout: 10_000 }).toContain('photo-1.jpg (ready to send)');
    await page.getByTestId('finish').click();
    await expect.poll(() => finish.count(), { timeout: 60_000 }).toBe(0);
    expect(await executor.errorsShown()).toEqual([]);

    // Every place is handed in, so the result is open, and the customer can read all of it.
    const report = await until(
      () => customer.task(taskId),
      (seen) => seen.results[0]?.manifest !== null && !('unavailable' in (seen.results[0]?.manifest ?? {})) && seen.results[0]?.files[0]?.onServer === true,
    );
    expect(report.results).toMatchObject([
      {
        executor: executorKey,
        problems: [],
        manifest: { summary: SUMMARY },
        files: [{ name: 'readings.csv', onServer: true }, { onServer: true }, { onServer: true }, { onServer: true }],
      },
    ]);
    const fetched = await customer.fetchFile(taskId, await sha256Hex(READINGS));
    expect(new Uint8Array(readFileSync(fetched.path))).toEqual(READINGS);
  });

  it("shows the customer's rejection and its reason, and offers no payment", async () => {
    await customer.rejectResult(taskId, executorKey, REASON);

    await expect.poll(() => stageShown(), { timeout: 60_000 }).toBe('rejected');
    const slot = page.locator('[data-testid="slot"][data-status="rejected"]');
    await expect.poll(() => slot.innerText(), { timeout: 30_000 }).toContain(REASON);
    expect(await slot.innerText()).toContain(SUMMARY);
    expect(await page.getByTestId('collect').count()).toBe(0);
    await executor.shot('t2-rejected');
    // The server forgets the payment it was given: nothing is left to pay.
    await expect.poll(async () => (await api.task(taskId))!.slots[0]!.payoutArranged, { timeout: 30_000 }).toBe(false);

    // The rejection counts against the customer, for everybody to see.
    const customerKey = (await api.task(taskId))!.task.customer;
    const standing = await until(() => api.standing(customerKey), (seen) => seen.asCustomer.rejected === 1, 30);
    expect(standing.asCustomer).toMatchObject({ rejected: 1 });

    await page.getByTestId('nav-work').click();
    const rejected = page.getByTestId('work-rejected');
    await expect.poll(() => rejected.count(), { timeout: 30_000 }).toBe(1);
    expect(await rejected.innerText()).toContain(PROTOCOL.title);
    expect(await page.getByTestId('collect').count()).toBe(0);
    expect(await page.getByTestId('executor-key').innerText()).toBe(executorKey);
    await page.getByTestId('show-backup').click();
    backup = await page.getByTestId('backup').innerText();
    expect(backup).toMatch(/^[0-9a-f]{72}$/);
    await executor.shot('t3-work-rejected');

    // The reward goes back to the customer.
    await customer.acceptResults(taskId, 1);
    await customer.refund(taskId);
    expect((await customer.status()).wallet.usdc).toBe('100');
  });

  it('carries the work to another browser with the backup of the key', async () => {
    const other = await stage.newVisitor();
    const { page: there } = other;

    // A stranger: another key, no work, and a task that takes nobody else.
    await there.goto(`${stage.url}#/tasks/${taskId}`);
    await expect.poll(() => stageShown(there), { timeout: 30_000 }).toBe('not-open');
    expect(await there.getByTestId('take').count()).toBe(0);

    await there.goto(`${stage.url}#/`);
    await expect.poll(() => there.getByTestId('no-tasks').count(), { timeout: 30_000 }).toBe(1);
    await there.getByTestId('show-all').click();
    await expect.poll(() => there.locator('[data-testid="task-row"]', { hasText: PROTOCOL.title }).count(), { timeout: 30_000 }).toBe(1);

    await there.getByTestId('nav-work').click();
    await expect.poll(() => there.getByTestId('no-work').count(), { timeout: 30_000 }).toBe(1);
    expect(await there.getByTestId('executor-key').innerText()).not.toBe(executorKey);

    await there.locator('details', { has: there.getByTestId('restore-input') }).locator('summary').click();
    await there.getByTestId('restore-input').fill('not a key');
    await there.getByTestId('restore').click();
    expect(await there.locator('.key .bad').innerText()).toContain('A backup is 72 characters');

    await there.getByTestId('restore-input').fill(`  ${backup.toUpperCase()}\n`);
    await there.getByTestId('restore').click();
    await expect.poll(() => there.getByTestId('executor-key').innerText(), { timeout: 30_000 }).toBe(executorKey);
    await expect.poll(() => there.getByTestId('work-rejected').count(), { timeout: 30_000 }).toBe(1);
    expect(await there.getByTestId('work-rejected').innerText()).toContain(PROTOCOL.title);
    // The key came from a backup, so the page does not nag about making one.
    expect(await there.getByTestId('backup-warning').count()).toBe(0);
    await other.shot('t4-restored');

    expect(await other.errorsShown()).toEqual([]);
    expect(other.pageErrors).toEqual([]);
    expect(executor.pageErrors).toEqual([]);
  });

  it('opens the form for a measurement whose id every object has a property of', async () => {
    // The customer picks the ids. "constructor" once blanked the whole page as soon as the task was taken.
    const odd: ProtocolDocument = { ...PROTOCOL, measurements: PROTOCOL.measurements.map((m, at) => (at === 0 ? { ...m, id: 'constructor' } : m)) };
    const oddTask = (await customer.postTask({ protocol: odd, rewardUsdc: '5', slots: 1, claimHours: 1, workHours: 2, reviewHours: 1 })).taskId;

    await page.goto(`${stage.url}#/tasks/${oddTask}`);
    await expect.poll(() => page.getByTestId('protocol').count(), { timeout: 30_000 }).toBe(1);
    await page.getByTestId('take').click();
    await executor.waitForStage('to-do');

    expect(await page.getByTestId('value-constructor').inputValue()).toBe('');
    await page.getByTestId('value-constructor').fill('44,5');
    expect(await page.locator('tr', { has: page.getByTestId('value-constructor') }).locator('.read-as').innerText()).toBe('read as 44.5');
    expect(await page.getByTestId('page-fault').count()).toBe(0);
    expect(executor.pageErrors).toEqual([]);
  });
});
