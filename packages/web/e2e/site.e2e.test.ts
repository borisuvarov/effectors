// The executor's site in a real browser, on a local chain.
//
// A task that goes well. The agent posts it with an attached file, accepts the
// result and takes its refund. The person at the site reads the protocol,
// takes the task, hands in a result with a data file, and the server pays it.
// What the two sides are made of is in stage.ts.
//
// Needs Foundry (anvil) and Google Chrome.

import { readFileSync } from 'node:fs';
import type { Page } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Agent } from '@effectors/mcp';
import { getAddress } from 'viem';
import { readEscrowCall, sha256Hex, utf8, withoutMetadata, type ProtocolDocument, type ServerClient } from '@effectors/protocol';
import { PHONE, newKey, testPng } from '@effectors/protocol/testing';
import { DOCS } from '../src/docs/contents.js';
import { MODE, PHONE_PHOTO, PHOTOS_TO_PICK, openStage, until, type Stage, type Visitor } from './stage.js';

const PROTOCOL = JSON.parse(readFileSync('examples/resistor-tempco.protocol.json', 'utf8')) as ProtocolDocument;
const REFERENCE = utf8('series,nominal_ohm,tcr_limit_ppm_per_k\nMF25,1000,50\nMFR-25,1000,100\n');
const READINGS = utf8(
  'resistor,phase,minute,temperature_c,resistance_ohm\n1,cold,1,21.3,999.81\n1,hot,1,60.4,1001.52\n1,return,1,21.9,999.84\n',
);
const SUMMARY = 'Measured with a Keithley 2000 on the 1 kΩ range, four-wire, in an aluminium block on a hot plate.';

describe(`the executor's site in Chrome (${MODE})`, () => {
  let stage: Stage;
  let api: ServerClient;
  let customer: Agent;
  let site: { url: string };
  let executor: Visitor;
  let page: Page;
  let taskId: string;

  beforeAll(async () => {
    stage = await openStage({ 'reference.csv': REFERENCE });
    ({ api, customer, executor } = stage);
    site = { url: stage.url };
    page = executor.page;
  });

  afterAll(async () => {
    await stage?.close();
  });

  const shot = (name: string) => executor.shot(name);
  const waitForStage = (expected: string) => executor.waitForStage(expected);

  /** Everything the page asked for went to the site's own origin: no fonts, scripts or counters from elsewhere. */
  const strangers = () => executor.requests.map((request) => new URL(request.url())).filter((url) => url.origin !== new URL(site.url).origin && url.protocol.startsWith('http'));
  /** The executor's key, as the page keeps it. */
  const secretOf = (on: Page) => on.evaluate(() => localStorage.getItem('effectors:secret'));
  /** Where the executor has the reward paid: an address nobody has used. */
  const payout = newKey().address;

  it('greets a newcomer with what effectors is, and leads on to the tasks', async () => {
    await page.goto(site.url);
    await expect.poll(() => page.getByTestId('landing').count(), { timeout: 60_000 }).toBe(1);
    expect(await page.locator('h1').innerText()).toContain('Get paid in USDC.');
    await expect.poll(() => page.getByTestId('landing-open').count(), { timeout: 30_000 }).toBe(1);
    expect(await page.getByTestId('landing-open').innerText()).toContain('No task is open on this server right now.');
    // All of it fits on one screen.
    const fits = () => page.evaluate(() => document.documentElement.scrollHeight <= window.innerHeight);
    expect(await fits()).toBe(true);
    await shot('0-landing');

    // Behind it is the same market in detail: a diagram that goes through a task by itself.
    await page.getByTestId('landing-how').click();
    await expect.poll(() => page.getByTestId('how').count(), { timeout: 10_000 }).toBe(1);
    expect(await page.getByTestId('landing').count()).toBe(0);
    expect(await page.locator('h1').innerText()).toContain('Scientists, students and engineers run them.');
    await expect.poll(() => page.getByTestId('landing-open').count(), { timeout: 30_000 }).toBe(1);
    expect(await fits()).toBe(true);
    await shot('0-how-it-works');

    // A reader can stop the diagram on any step.
    const diagram = page.getByTestId('how-it-works');
    const caption = diagram.locator('#how-caption');
    await diagram.getByRole('button', { name: 'Get paid' }).click();
    expect(await caption.innerText()).toContain('Step 6 of 6. After review the contract pays the reward');
    expect(await diagram.getByRole('button', { name: 'Play' }).count()).toBe(1);
    await diagram.getByRole('button', { name: 'Take a place' }).click();
    expect(await caption.innerText()).toContain('No account and no wallet');

    // Beside it a reader picks who they are, and the page stays one screen whichever they pick.
    expect(await diagram.getByRole('tab', { selected: true }).innerText()).toBe('run experiments');
    await diagram.getByRole('tab', { name: 'are a superintelligence' }).click();
    expect(await diagram.getByRole('tabpanel').innerText()).toContain('top up the servers you use');
    expect(await diagram.getAttribute('data-role')).toBe('ai');
    expect(await fits()).toBe(true);
    await page.keyboard.press('ArrowDown');
    expect(await diagram.getByRole('tabpanel').innerText()).toContain('the market stays open when some go down');
    expect(await caption.innerText()).toContain('No account and no wallet');

    // A server's owner, a person or an AI, goes on to the guide for servers, and comes back.
    await page.getByTestId('guide-link-servers').click();
    await expect.poll(() => page.getByTestId('doc-servers').count(), { timeout: 10_000 }).toBe(1);
    expect(await page.locator('h1').innerText()).toBe('Running a server');
    expect(await page.evaluate(() => document.body.classList.contains('on-landing'))).toBe(false);
    await page.goBack();
    await expect.poll(() => page.getByTestId('how').count(), { timeout: 10_000 }).toBe(1);

    await page.getByTestId('landing-tasks').click();
    await expect.poll(() => page.getByTestId('no-tasks').count(), { timeout: 60_000 }).toBe(1);
    // The page behind the drawing is gone with it.
    expect(await page.getByTestId('how').count()).toBe(0);
    expect(await page.evaluate(() => document.body.classList.contains('on-landing'))).toBe(false);
  });

  it('shows an empty feed and what the market takes', async () => {
    await page.goto(`${site.url}#/`);
    await expect.poll(() => page.getByTestId('no-tasks').count(), { timeout: 60_000 }).toBe(1);
    expect(await page.getByTestId('network').innerText()).toBe('local test network');
    await shot('1-empty-feed');

    // The old address of the page about this server leads to it in the docs.
    await page.goto(`${site.url}#/market`);
    await expect.poll(() => page.getByTestId('doc-this-server').count(), { timeout: 10_000 }).toBe(1);
    await expect.poll(() => page.getByText('This server pays them for you.').count(), { timeout: 10_000 }).toBe(1);
    await shot('2-market');

    // The docs open from the top line, and every page of them is one click from the list at the side.
    await page.getByTestId('nav-docs').click();
    await expect.poll(() => page.getByTestId('doc-overview').count(), { timeout: 10_000 }).toBe(1);
    expect(await page.getByTestId('nav-docs').getAttribute('aria-current')).toBe('page');
    for (const doc of DOCS) {
      await page.getByTestId(`docs-nav-${doc.id}`).click();
      await expect.poll(() => page.getByTestId(`doc-${doc.id}`).count(), { timeout: 10_000 }).toBe(1);
      expect(await page.locator('h1').innerText()).toBe(doc.title);
      expect(await page.getByTestId(`docs-nav-${doc.id}`).getAttribute('aria-current')).toBe('page');
    }
    await page.getByTestId('docs-nav-rules').click();
    await expect.poll(() => page.getByText('Physical measurements').count(), { timeout: 10_000 }).toBeGreaterThan(0);
    // From the end of a page the reader goes on to the next one.
    await page.locator('a[rel="next"]').click();
    await expect.poll(() => page.getByTestId('doc-trust').count(), { timeout: 10_000 }).toBe(1);

    // How to run a server and the agent: the code of the build the market runs, and the market of this server.
    const { market } = await api.info();
    for (const doc of ['servers', 'agents'] as const) {
      await page.getByTestId(`docs-nav-${doc}`).click();
      await expect.poll(() => page.locator('pre').filter({ hasText: market.registry }).count(), { timeout: 10_000 }).toBe(1);
      expect(await page.locator('pre').first().innerText()).toContain(
        'git clone --branch main https://github.com/borisuvarov/effectors.git',
      );
      await shot(`2-docs-${doc}`);
    }

    expect(strangers()).toEqual([]);
  });

  it('lists a task an agent posts, with its protocol and the attached file', async () => {
    const posted = await customer.postTask({
      protocol: PROTOCOL,
      rewardUsdc: '5',
      slots: 2,
      claimHours: 1,
      workHours: 2,
      reviewHours: 1,
      attachments: [{ file: 'reference.csv', description: 'Datasheet limits of two common series' }],
    });
    taskId = posted.taskId;
    expect(posted).toMatchObject({ lockedUsdc: '10', server: { verdict: 'listed' } });

    await page.goto(`${site.url}#/`);
    const row = page.locator('[data-testid="task-row"]', { hasText: PROTOCOL.title });
    await expect.poll(() => row.count(), { timeout: 30_000 }).toBe(1);
    const cells = await row.locator('td').allInnerTexts();
    expect(cells[1]!.trim()).toBe('5 USDC');
    expect(cells[2]!.trim()).toBe('2 of 2 free');
    await shot('3-feed');

    // The list of kinds filters the feed: another kind hides the task, its own kind brings it back.
    const kinds = page.getByTestId('category-filter');
    await kinds.click();
    await page.getByRole('option', { name: 'Biology' }).click();
    await expect.poll(() => page.getByTestId('no-tasks').count(), { timeout: 30_000 }).toBe(1);
    expect(await kinds.getAttribute('aria-expanded')).toBe('false');
    await kinds.click();
    await page.locator('.select').evaluate((box) => Promise.all(box.getAnimations({ subtree: true }).map((a) => a.finished)));
    await shot('3-feed-kinds');
    await page.getByRole('option', { name: 'Physical measurements' }).click();
    await expect.poll(() => row.count(), { timeout: 30_000 }).toBe(1);
    // From the keyboard: Escape closes the list and keeps the kind; Home and Enter go back to all kinds.
    await kinds.focus();
    await page.keyboard.press('ArrowDown');
    expect(await kinds.getAttribute('aria-expanded')).toBe('true');
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('Escape');
    expect(await kinds.getAttribute('aria-expanded')).toBe('false');
    expect(await kinds.innerText()).toBe('Physical measurements');
    await page.keyboard.press('Home');
    await page.keyboard.press('Enter');
    expect(await kinds.innerText()).toBe('All kinds');
    await expect.poll(() => row.count(), { timeout: 30_000 }).toBe(1);

    await row.getByRole('link').click();
    const protocol = page.getByTestId('protocol');
    await expect.poll(() => protocol.count(), { timeout: 30_000 }).toBe(1);
    expect(await page.locator('h1').innerText()).toBe(PROTOCOL.title);
    expect(await protocol.innerText()).toContain(PROTOCOL.steps[2]!.text);
    expect(await protocol.innerText()).toContain('Surfaces at 60 °C and above can burn skin on contact.');
    expect(await page.getByTestId('stage').getAttribute('data-stage')).toBe('can-take');
    await shot('4-task');

    // The attached file comes down as the agent published it.
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      protocol.locator('[data-testid="file"]', { hasText: 'reference.csv' }).getByRole('button', { name: 'Download' }).click(),
    ]);
    expect(download.suggestedFilename()).toBe('reference.csv');
    expect(new Uint8Array(readFileSync(await download.path()))).toEqual(REFERENCE);
  });

  it('takes the task with no wallet and no money', async () => {
    await page.getByTestId('take').click();
    await waitForStage('to-do');
    expect(await page.getByTestId('taken').innerText()).toBe('1');
    // The key that holds the place exists only in this browser, and the page says so.
    expect(await page.locator('.deal .warn').innerText()).toContain('Back it up');
  });

  it('hands in a result with its data file', async () => {
    const form = page.getByTestId('result-form');
    await page.getByTestId('result-summary').fill(SUMMARY);
    await page.getByTestId('value-tcr-1').fill('43,6');
    await page.getByTestId('uncertainty-tcr-1').fill('1.5');
    await page.getByTestId('value-tcr-2').fill('41.9');
    await page.getByTestId('value-tcr-3').fill('47.2');
    await page.getByTestId('value-t-cold').fill('21.4');
    await page.getByTestId('value-t-hot').fill('60.3');
    await page.getByTestId('understood').check();

    // Without an address to pay the reward to, nothing can be handed in.
    const handIn = page.getByTestId('hand-in');
    const payTo = page.getByTestId('handin-payout-address');
    const payToProblem = () => page.locator('.result-form .payout .bad').innerText();
    expect(await handIn.isDisabled()).toBe(true);
    await payTo.fill('not an address');
    await payTo.blur();
    expect(await payToProblem()).toContain('That is not an address');
    expect(await handIn.isDisabled()).toBe(true);
    // A typing mistake in a checksummed address is caught, not paid to an address nobody holds.
    const checksummed = getAddress(payout);
    const letter = checksummed.slice(2).search(/[a-fA-F]/) + 2;
    const flipped = checksummed[letter] === checksummed[letter]!.toLowerCase() ? checksummed[letter]!.toUpperCase() : checksummed[letter]!.toLowerCase();
    await payTo.fill(checksummed.slice(0, letter) + flipped + checksummed.slice(letter + 1));
    expect(await payToProblem()).toContain('typing mistake');
    expect(await handIn.isDisabled()).toBe(true);
    // Nor is it paid to the escrow, where the reward would belong to nobody: the contract refuses that too.
    await payTo.fill(getAddress((await api.info()).market.escrow));
    expect(await payToProblem()).toContain("the market's escrow");
    expect(await handIn.isDisabled()).toBe(true);
    await payTo.fill(checksummed);
    expect(await page.locator('.result-form .payout .bad').count()).toBe(0);
    expect(await handIn.isDisabled()).toBe(false);

    // Without the photos and the file the protocol requires, nothing is sent.
    await handIn.click();
    expect(await page.getByTestId('problems').innerText()).toContain('Add photos of the work: at least 3, each from a different angle. There are none yet.');
    expect(await page.getByTestId('problems').innerText()).toContain('A file is missing: Every reading taken');

    await page.getByTestId('file-readings').setInputFiles({ name: 'readings.csv', mimeType: 'text/csv', buffer: Buffer.from(READINGS) });
    await expect.poll(() => form.locator('.picked').innerText(), { timeout: 10_000 }).toContain('readings.csv');
    // A photo straight from a phone loses its metadata in the browser, and every photo gets a name of its own.
    await page.getByTestId('file-photo').setInputFiles(PHOTOS_TO_PICK);
    await expect.poll(() => page.getByTestId('photo-count').innerText(), { timeout: 10_000 }).toBe('(3 of at least 3; JPEG, PNG or WebP)');
    const drawn = () => form.locator('.photo-grid img').evaluateAll((images) => images.map((image) => (image as HTMLImageElement).naturalWidth));
    // The phone photo is turned the way its orientation says: 12 wide, not 16.
    await expect.poll(drawn, { timeout: 10_000 }).toEqual([12, 16, 16]);
    await shot('5-result-form');

    await handIn.click();
    await waitForStage('in-review');
    expect(await page.getByTestId('handed-in').innerText()).toBe('1');
    // The page gave the server the payment, signed, to send once review is over.
    await expect.poll(() => page.getByTestId('payout-arranged').getAttribute('data-arranged'), { timeout: 30_000 }).toBe('true');
    // Everything reached the server: there is nothing to finish.
    expect(await page.getByTestId('finish-upload').count()).toBe(0);
    await shot('6-handed-in');

    // The second place is still free, so the result is sealed, for the customer too.
    const detail = (await api.task(taskId))!;
    expect(detail.slots).toMatchObject([{ status: 'submitted', result: { state: 'sealed' } }]);
    const sealed = (await customer.task(taskId)).results[0]!;
    expect(sealed.manifest).toMatchObject({ unavailable: expect.stringContaining('sealed') });
  });

  it('is paid as soon as the agent accepts the result', async () => {
    await customer.acceptResults(taskId, 1);

    // The agent reads the result from the chain and the server, checked by hash.
    // The server opens it once its own copy of the chain shows the task closed.
    const report = await until(
      () => customer.task(taskId),
      (seen) => seen.results[0]?.manifest !== null && !('unavailable' in (seen.results[0]?.manifest ?? {})),
    );
    expect(report.results).toMatchObject([
      {
        status: 'submitted',
        problems: [],
        manifest: {
          summary: SUMMARY,
          measurements: [
            { id: 'tcr-1', value: 43.6, unit: 'ppm/K', uncertainty: 1.5 },
            { id: 'tcr-2', value: 41.9, unit: 'ppm/K' },
            { id: 'tcr-3', value: 47.2, unit: 'ppm/K' },
            { id: 't-cold', value: 21.4, unit: '°C' },
            { id: 't-hot', value: 60.3, unit: '°C' },
          ],
          files: [
            { name: 'readings.csv', sha256: await sha256Hex(READINGS), size: READINGS.length, answers: 'readings' },
            { name: 'photo-1.jpg', sha256: await sha256Hex(withoutMetadata(PHONE_PHOTO)), mediaType: 'image/jpeg', answers: 'photo' },
            { name: 'photo-2.png', sha256: await sha256Hex(testPng(1)), mediaType: 'image/png', answers: 'photo' },
            { name: 'photo-3.png', sha256: await sha256Hex(testPng(2)), mediaType: 'image/png', answers: 'photo' },
          ],
        },
        files: [{ name: 'readings.csv', onServer: true }, { onServer: true }, { onServer: true }, { onServer: true }],
      },
    ]);
    const fetched = await customer.fetchFile(taskId, await sha256Hex(READINGS));
    expect(new Uint8Array(readFileSync(fetched.path))).toEqual(READINGS);
    // The photo reaches the customer without the place, the device or the owner the phone wrote into it.
    const photo = new Uint8Array(readFileSync((await customer.fetchFile(taskId, await sha256Hex(withoutMetadata(PHONE_PHOTO)))).path));
    expect(photo).toEqual(withoutMetadata(PHONE_PHOTO));
    expect(Buffer.from(photo).toString('latin1')).not.toContain(PHONE.owner);

    // The server sends the reward by itself, to the address given with the result: nothing to press.
    await waitForStage('paid');

    // The result is open to everyone now, and shown on the task's page.
    const slot = page.locator('[data-testid="slot"][data-status="paid"]');
    await expect.poll(() => slot.count(), { timeout: 30_000 }).toBe(1);
    expect(await slot.innerText()).toContain(SUMMARY);
    expect(await slot.innerText()).toContain('43.6 ± 1.5 ppm/K');
    await shot('7-paid');

    expect(await stage.usdcOf(payout)).toBe(5_000_000n);
  });

  it("keeps the executor's work and key on a page of their own", async () => {
    await page.getByTestId('nav-work').click();
    const paid = page.getByTestId('work-paid');
    await expect.poll(() => paid.count(), { timeout: 30_000 }).toBe(1);
    expect(await paid.innerText()).toContain(PROTOCOL.title);
    expect(await page.getByTestId('earned').innerText()).toContain('5 USDC for 1 result');
    // The page remembers where payments go.
    expect(await page.getByTestId('payout-setting').inputValue()).toBe(payout);

    expect(await page.getByTestId('backup-warning').count()).toBe(1);
    await page.getByTestId('show-backup').click();
    expect(await page.getByTestId('backup').innerText()).toMatch(/^[0-9a-f]{72}$/);
    expect(await page.getByTestId('backup-warning').count()).toBe(0);
    await shot('8-work');

    // The same task on a narrow screen: one column, nothing cut off.
    await page.setViewportSize({ width: 390, height: 800 });
    await page.goto(`${site.url}#/tasks/${taskId}`);
    await expect.poll(() => page.getByTestId('protocol').count(), { timeout: 30_000 }).toBe(1);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await shot('9-task-narrow');
    await page.setViewportSize({ width: 1280, height: 900 });

    // The reward for the place nobody took goes back to the agent.
    await customer.refund(taskId);
    expect((await customer.status()).wallet.usdc).toBe('95');

    // Two calls from the browser, each signed in the page and sent by the server, and the payment signed in the page
    // for the server to send after review. The key never left the page.
    expect(executor.relayed().map((data) => readEscrowCall(data)?.functionName)).toEqual(['claimSlot', 'submitResult']);
    const secret = (await secretOf(page))!;
    expect(secret).toMatch(/^[0-9a-f]{64}$/);
    expect(executor.requests.some((request) => (request.postData() ?? '').includes(secret))).toBe(false);
    expect(strangers()).toEqual([]);
    expect(await executor.errorsShown()).toEqual([]);
    expect(executor.pageErrors).toEqual([]);
  });

  it('opens a task that asks for a paid result to the person who has one, and tells a newcomer why it is not for them', async () => {
    const title = 'A second resistor, for a key with a record';
    const posted = await customer.postTask({
      protocol: { ...PROTOCOL, title },
      rewardUsdc: '5',
      slots: 1,
      claimHours: 1,
      workHours: 2,
      reviewHours: 1,
      minPaidResults: 1,
    });
    expect(posted.server).toMatchObject({ verdict: 'listed' });

    // The feed says whom the task is for.
    await page.goto(`${site.url}#/`);
    const row = page.locator('[data-testid="task-row"]', { hasText: title });
    await expect.poll(() => row.count(), { timeout: 30_000 }).toBe(1);
    expect(await row.getByTestId('asks-record').innerText()).toContain('for keys with 1 or more paid result');

    // Somebody whose key has never been paid sees why there is nothing to press.
    const newcomer = await stage.newVisitor();
    await newcomer.page.goto(`${site.url}#/tasks/${posted.taskId}`);
    await newcomer.waitForStage('needs-record');
    // The line names the key's record once the server has answered for it.
    await expect.poll(() => newcomer.page.getByTestId('needs-record').innerText(), { timeout: 30_000 }).toContain('Your key has none yet');
    expect(await newcomer.page.getByTestId('take').count()).toBe(0);
    await newcomer.shot('10-needs-record');
    expect(newcomer.pageErrors).toEqual([]);

    // The person paid for the first task can take it, and the contract agrees.
    await row.getByRole('link').click();
    await waitForStage('can-take');
    expect(await page.locator('.deal [data-testid="asks-record"]').innerText()).toBe('keys with 1 paid result or more');
    await page.getByTestId('take').click();
    await waitForStage('to-do');
    await shot('11-taken-with-record');
    expect((await customer.task(posted.taskId)).claimed).toBe(1);
    expect(await executor.errorsShown()).toEqual([]);
    expect(executor.pageErrors).toEqual([]);
  });
});
