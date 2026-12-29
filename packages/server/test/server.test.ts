import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { encodeFunctionData, type Hex } from 'viem';
import { accountOf, relayWalletKey } from '@effectors/protocol/node';
import {
  CATEGORIES,
  escrowAbi,
  encodeDocument,
  escrowActions,
  hashDocument,
  PHOTO_FILE_ID,
  registryCalls,
  sha256Hex,
  utf8,
  withoutMetadata,
  type ProtocolDocument,
  type TaskParams,
} from '@effectors/protocol';
import { ANVIL_KEYS, PHONE, TEST_JPEG, prunedEndpoint, withPhoneMetadata } from '@effectors/protocol/testing';
import { CHAIN_COPY_FILE } from '../src/chain.js';
import {
  OPERATOR_TOKEN,
  REWARD,
  T0,
  TEST_LIMITS,
  asBody,
  person,
  photoEntries,
  protocol,
  result,
  startTestNet,
  startTestServer,
  stopServers,
  type TestNet,
  type TestServer,
} from './support.js';

const CUSTOMER = person();
const ALICE = person();
const BOB = person();
const ALICE_KEY = ALICE.key;
const BOB_KEY = BOB.key;

/** Posts a task for a protocol document, and returns its id. */
async function post(net: TestNet, document: ProtocolDocument, overrides: Partial<TaskParams> = {}) {
  const protocolHash = await hashDocument(document);
  const taskId = await net.post(CUSTOMER, protocolHash, overrides);
  return { id: taskId, taskId, protocolHash };
}

const feed = async (server: TestServer, query = '') =>
  ((await server.get(`/api/tasks${query}`)).body.tasks as { id: string; title: string | null }[]).map((t) => t.id);

describe('server', () => {
  let net: TestNet;
  let server: TestServer;

  beforeEach(async () => {
    net = await startTestNet();
    server = await startTestServer(net);
  });

  afterEach(stopServers);

  it('says it is healthy while it follows the chain and can pay fees', async () => {
    const { status, body } = await server.get('/api/health');

    expect(status).toBe(200);
    expect(body).toMatchObject({ ok: true, problems: [], chainReadSecondsAgo: 0, callsWaiting: 0, heldTasks: 0 });
    expect(body.walletCalls).toBeGreaterThan(100);
  });

  it('says it is not healthy when its copy of the chain is stale', async () => {
    // Three polls: the tests poll once an hour.
    server.clock.now += 3 * 3600 + 1;

    const { status, body } = await server.get('/api/health');

    expect(status).toBe(503);
    expect(body.ok).toBe(false);
    expect(body.problems).toEqual(['the last successful look at the chain was 10801 seconds ago']);

    await server.app.refresh();
    expect((await server.get('/api/health')).status).toBe(200);
  });

  it('says it is not healthy when a look at the chain succeeds and the copy is still far behind', async () => {
    // The test chain makes no blocks by itself: after three hours its last one is as old as a copy that lags.
    server.clock.now += 3 * 3600 + 60;
    await server.app.refresh();
    const local = await server.get('/api/health');
    expect(local.status).toBe(200);
    expect(local.body.chainBlockSecondsAgo).toBeGreaterThan(3 * 3600);

    Object.defineProperty(server.chain, 'network', { value: 'base' });
    const { status, body } = await server.get('/api/health');

    expect(status).toBe(503);
    expect(body.chainReadSecondsAgo).toBe(0);
    expect(body.problems).toEqual([
      `the copy of the chain is ${body.chainBlockSecondsAgo} seconds behind, though the last look at the chain succeeded`,
    ]);

    await net.anvil.setTime(server.clock.now);
    await server.app.refresh();
    expect((await server.get('/api/health')).status).toBe(200);
  });

  it('says it is not healthy when its wallets run low', async () => {
    const poor = await net.wallet();
    const thin = await startTestServer(net, {}, undefined, poor.key);
    const price = await net.anvil.client.getGasPrice();
    await net.anvil.fund(thin.serverKey, price * 400_000n * 50n);

    const { status, body } = await thin.get('/api/health');

    expect(status).toBe(503);
    expect(body.walletCalls).toBeLessThan(100);
    expect(body.problems).toEqual([`the wallets can pay for ${body.walletCalls} more calls at the gas cap; send ETH to ${thin.serverKey}`]);
  });

  it('keeps a good look at its wallets for five minutes, and a failed one for half a minute', async () => {
    const health = () => server.get('/api/health');
    expect((await health()).status).toBe(200);
    const balance = server.chain.balance;
    server.chain.balance = () => Promise.reject(new Error('the endpoint is down'));
    try {
      server.clock.now += 290;
      expect((await health()).status).toBe(200);
      server.clock.now += 11;
      const down = await health();
      expect(down.status).toBe(503);
      expect(down.body.problems).toEqual(['the network endpoint did not answer: the endpoint is down']);
    } finally {
      server.chain.balance = balance;
    }
    server.clock.now += 31;
    expect((await health()).status).toBe(200);
  });

  it('answers the config from the same look at its wallets as the health, however often it is asked', async () => {
    const balance = server.chain.balance;
    let looks = 0;
    server.chain.balance = () => {
      looks += 1;
      return balance.call(server.chain);
    };
    try {
      for (let i = 0; i < 5; i++) expect((await server.get('/api/config')).status).toBe(200);
      expect((await server.get('/api/health')).status).toBe(200);
      expect(looks).toBe(1);

      server.clock.now += 301;
      expect(BigInt((await server.get('/api/config')).body.fees.serverBalance)).toBeGreaterThan(0n);
      expect(looks).toBe(2);

      // A failing endpoint is not asked again for half a minute either.
      server.chain.balance = () => {
        looks += 1;
        return Promise.reject(new Error('the endpoint is down'));
      };
      server.clock.now += 301;
      for (let i = 0; i < 5; i++) expect((await server.get('/api/config')).status).toBe(500);
      expect(looks).toBe(3);
      server.clock.now += 31;
      expect((await server.get('/api/config')).status).toBe(500);
      expect(looks).toBe(4);
    } finally {
      server.chain.balance = balance;
    }
  });

  it('says which market it serves', async () => {
    const { status, body } = await server.get('/api/config');

    expect(status).toBe(200);
    expect(body).toMatchObject({
      time: server.clock.now,
      network: 'local',
      market: net.market,
      serverKey: server.serverKey,
      listing: 'screen',
      fees: { waiting: 0 },
    });
    expect(BigInt(body.fees.serverBalance)).toBeGreaterThan(0n);
    expect(body.market.token).toMatchObject({ symbol: 'USDC', decimals: 6 });
    expect(body.categories).toHaveLength(CATEGORIES.length);
  });

  describe('the feed', () => {
    it('does not show a task until it has the protocol document', async () => {
      const { taskId } = await post(net, protocol());
      await server.app.refresh();

      expect(await feed(server)).toEqual([]);
      expect((await server.get(`/api/tasks/${taskId}`)).body).toMatchObject({
        task: { verdict: 'pending', verdictReason: 'waiting for the protocol document', title: null },
        protocol: { state: 'hidden' },
      });
    });

    it('shows a task once the document its hash points at is uploaded', async () => {
      const { taskId, protocolHash } = await post(net, protocol());

      // The server has not looked at the chain since the task was posted: the upload makes it look.
      const uploaded = await server.putDocument(protocol());

      expect(uploaded).toMatchObject({ status: 201, hash: protocolHash, body: { stored: true } });
      const { tasks } = (await server.get('/api/tasks')).body;
      expect(tasks).toMatchObject([
        { id: taskId, title: protocol().title, phase: 'open', verdict: 'listed', reward: '5000000', slots: 2, flags: 0 },
      ]);
      expect((await server.get(`/api/tasks/${taskId}`)).body.protocol).toEqual({
        state: 'public',
        hash: protocolHash,
        document: protocol(),
      });
    });

    it('serves the document as a download, byte for byte', async () => {
      const { protocolHash } = await post(net, protocol());
      await server.putDocument(protocol());

      const served = await server.bytes(protocolHash);

      expect(served.status).toBe(200);
      expect(await sha256Hex(served.bytes)).toBe(protocolHash);
      expect(served.headers.get('content-disposition')).toBe('attachment');
      expect(served.headers.get('x-content-type-options')).toBe('nosniff');
    });

    it('takes a second upload of the same document without storing it again', async () => {
      await post(net, protocol());
      await server.putDocument(protocol());

      expect(await server.putDocument(protocol())).toMatchObject({ status: 200, body: { stored: false } });
    });

    it('pages through tasks, newest first, and filters by category and by what can be claimed', async () => {
      const first = await post(net, protocol({ title: 'First' }));
      await server.putDocument(protocol({ title: 'First' }));
      server.clock.now = T0 + 10;
      const second = await post(net, protocol({ title: 'Second', category: 'electronics' }), { category: 3 });
      await server.putDocument(protocol({ title: 'Second', category: 'electronics' }));
      server.clock.now = T0 + 20;
      const third = await post(net, protocol({ title: 'Third' }), { claimDeadline: T0 + 30 });
      await server.putDocument(protocol({ title: 'Third' }));

      const page = (await server.get('/api/tasks?limit=2')).body;
      expect(page.tasks.map((t: { id: string }) => t.id)).toEqual([third.taskId, second.taskId]);
      expect(await feed(server, `?limit=2&before=${page.next}`)).toEqual([first.taskId]);
      expect(await feed(server, '?category=3')).toEqual([second.taskId]);

      server.clock.now = T0 + 40;
      expect(await feed(server, '?phase=open')).toEqual([second.taskId, first.taskId]);
    });

    it('tells a customer what became of their tasks, listed or not', async () => {
      const { taskId } = await post(net, protocol());
      await server.app.refresh();
      const customer = (await server.get(`/api/tasks/${taskId}`)).body.task.customer;

      expect(await feed(server, `?customer=${customer}`)).toEqual([taskId]);
      expect(await feed(server, `?customer=${customer}&verdict=listed`)).toEqual([]);
    });
  });

  describe('uploads', () => {
    it('refuses bytes nothing points at', async () => {
      const stray = await server.putDocument(protocol({ title: 'Never posted' }));

      expect(stray.status).toBe(404);
      expect(stray.body.error).toMatch(/Nothing points at this hash/);
    });

    it('refuses bytes that do not hash to the address', async () => {
      const { protocolHash } = await post(net, protocol());

      const wrong = await server.put(protocolHash, encodeDocument(protocol({ title: 'Something else' })));

      expect(wrong.status).toBe(400);
      expect(await feed(server)).toEqual([]);
    });

    it('refuses an upload that is too large to be a document, without reading it', async () => {
      const { protocolHash } = await post(net, protocol());

      const huge = await server.put(protocolHash, new Uint8Array(300 * 1024));

      expect(huge.status).toBe(413);
    });

    it('unlists a task whose hash leads to something that is not a protocol', async () => {
      const junk = utf8('{"schema":"effectors.protocol/1","title":"No steps, no safety"}');
      const hash = await sha256Hex(junk);
      const { taskId } = await post(net, protocol(), { protocolHash: hash });

      const uploaded = await server.put(hash, junk);

      expect(uploaded.status).toBe(422);
      const shown = (await server.get(`/api/tasks/${taskId}`)).body;
      expect(shown).toMatchObject({ task: { verdict: 'unlisted' }, protocol: { state: 'invalid' } });
      // What the server says in public about bad bytes repeats nothing from them.
      expect(JSON.stringify(shown)).not.toContain('No steps');
      // The verdict is about the hash, so a second try changes nothing.
      expect((await server.put(hash, junk)).status).toBe(422);
    });

    it('unlists a task whose hash leads to a document of another kind', async () => {
      const note = { schema: 'effectors.flag-note/1' as const, taskId: 'a'.repeat(64), reason: 'other' as const, text: 'x' };
      const { taskId } = await post(net, protocol(), { protocolHash: await hashDocument(note) });

      await server.putDocument(note);

      expect((await server.get(`/api/tasks/${taskId}`)).body.task).toMatchObject({
        verdict: 'unlisted',
        verdictReason: 'the protocol document is not valid: the hash leads to a effectors.flag-note/1 document, not a protocol',
      });
    });

    it('unlists a task that claims another category than its document', async () => {
      const { taskId } = await post(net, protocol({ category: 'electronics' }), { category: 1 });
      await server.putDocument(protocol({ category: 'electronics' }));

      expect((await server.get(`/api/tasks/${taskId}`)).body.task).toMatchObject({
        verdict: 'unlisted',
        verdictReason: 'the task says "physical-measurement", its protocol document says "electronics"',
      });
    });

    it('unlists a task with a category outside the accepted list', async () => {
      const { taskId } = await post(net, protocol(), { category: 77 });
      await server.app.refresh();

      expect((await server.get(`/api/tasks/${taskId}`)).body.task.verdictReason).toBe(
        'category 77 is not on the accepted list',
      );
    });

    it('checks a document without storing it', async () => {
      const response = await fetch(`${server.url}/api/documents/check`, { method: 'POST', body: asBody(encodeDocument(protocol())) });
      const bad = await fetch(`${server.url}/api/documents/check`, { method: 'POST', body: '{"schema":"x"}' });

      expect(await response.json()).toEqual({
        ok: true,
        hash: await hashDocument(protocol()),
        schema: 'effectors.protocol/1',
      });
      expect((await bad.json()).ok).toBe(false);
    });
  });

  describe('results', () => {
    const LOG = utf8('t_s,v_mV\n0,3210\n86400,2840\n');
    let task: Awaited<ReturnType<typeof post>>;
    let logHash: string;

    const manifestOf = (executor: string, summary = 'Logged for 24 h 10 min at 21 °C.') =>
      result(task.taskId, executor, {
        summary,
        files: [{ name: 'log.csv', sha256: logHash, size: LOG.length, mediaType: 'text/csv', answers: 'log' }, ...photoEntries()],
      });

    /** Claims a slot, records the manifest hash on chain, and returns the hash. */
    const submit = async (executor: typeof ALICE, manifest = manifestOf(executor.key)) => {
      await net.claim(task.id, executor);
      const hash = await hashDocument(manifest);
      await net.submit(task.id, executor, hash);
      return hash;
    };

    const slotOf = async (executor: string) =>
      ((await server.get(`/api/tasks/${task.taskId}`)).body.slots as any[]).find((slot) => slot.executor === executor);

    beforeEach(async () => {
      logHash = await sha256Hex(LOG);
      task = await post(net, protocol());
      await server.putDocument(protocol());
    });

    it('takes a manifest and its files, and keeps them sealed while another executor could copy them', async () => {
      const hash = await submit(ALICE);

      expect((await server.putDocument(manifestOf(ALICE_KEY))).status).toBe(201);
      expect((await server.put(logHash, LOG)).status).toBe(201);

      expect((await server.bytes(hash)).status).toBe(403);
      expect((await server.bytes(logHash)).status).toBe(403);
      expect(await slotOf(ALICE_KEY)).toMatchObject({ status: 'submitted', result: { state: 'sealed', hash } });
    });

    it('opens results once every slot has one', async () => {
      const aliceHash = await submit(ALICE);
      await server.putDocument(manifestOf(ALICE_KEY));
      await server.put(logHash, LOG);

      await submit(BOB, manifestOf(BOB_KEY, 'Second run, 22 °C.'));
      await server.app.refresh();

      expect((await server.bytes(aliceHash)).status).toBe(200);
      expect((await server.bytes(logHash)).bytes).toEqual(LOG);
      const detail = (await server.get(`/api/tasks/${task.taskId}`)).body;
      expect(await slotOf(ALICE_KEY)).toMatchObject({
        result: { state: 'public', document: manifestOf(ALICE_KEY) },
        resultProblems: [],
      });
      // Bob has recorded a hash on chain and has not uploaded anything yet.
      expect(await slotOf(BOB_KEY)).toMatchObject({ result: { state: 'missing' } });
      expect(detail.storedFiles).toEqual([logHash]);
    });

    it('opens results at the submit deadline even when a slot is still empty', async () => {
      const hash = await submit(ALICE);
      await server.putDocument(manifestOf(ALICE_KEY));
      expect((await server.bytes(hash)).status).toBe(403);

      // The server's clock alone is not enough: the copy of the chain has to have reached the deadline too.
      server.clock.now = T0 + 200;
      await server.app.refresh();
      expect((await server.bytes(hash)).status).toBe(403);

      await net.setTime(T0 + 200);
      await server.app.refresh();
      expect((await server.bytes(hash)).status).toBe(200);
    });

    it('keeps results sealed past a deadline until it has looked at the chain again', async () => {
      const hash = await submit(ALICE);
      await server.putDocument(manifestOf(ALICE_KEY));
      // Bob claims in time, but the server's copy of the contract is from before that.
      await net.claim(task.id, BOB);

      server.clock.now = T0 + 150;
      // By the stale copy everyone who claimed has submitted. By the chain, Bob still can.
      expect((await server.bytes(hash)).status).toBe(403);

      await server.app.refresh();
      expect((await server.bytes(hash)).status).toBe(403);
    });

    it('waits out the clock margin before opening results', async () => {
      const strict = await startTestServer(net, { clockMargin: 30 }, server.clock);
      await strict.putDocument(protocol());
      const hash = await submit(ALICE);
      await strict.putDocument(manifestOf(ALICE_KEY));

      // Claiming closes at T0 + 100, and the only executor who claimed has submitted.
      await net.setTime(T0 + 130);
      server.clock.now = T0 + 129;
      await strict.app.refresh();
      expect((await strict.bytes(hash)).status).toBe(403);
      server.clock.now = T0 + 130;
      await strict.app.refresh();
      expect((await strict.bytes(hash)).status).toBe(200);
    });

    it('says where a manifest does not have what the protocol asks for', async () => {
      const bare = result(task.taskId, ALICE_KEY, { measurements: [{ id: 'v-end', value: 2840, unit: 'mV' }], files: [] });
      await submit(ALICE, bare);
      await server.putDocument(bare);
      server.clock.now = T0 + 200;
      await net.setTime(T0 + 200);
      await server.app.refresh();

      expect((await slotOf(ALICE_KEY)).resultProblems).toEqual([
        'required result file "log" is missing',
        'the result has 0 different photos of the work; every result needs at least 3, taken from different angles while the work is done',
        'measurement "v-end" is in "mV", the protocol asks for "V"',
      ]);
    });

    describe('photos', () => {
      const PHOTO = withPhoneMetadata(TEST_JPEG);
      const CLEAN = withoutMetadata(PHOTO);

      const listing = async (bytes: Uint8Array) => ({
        name: 'bench.jpg',
        sha256: await sha256Hex(bytes),
        size: bytes.length,
        mediaType: 'image/jpeg',
        answers: PHOTO_FILE_ID,
      });

      const handIn = async (bytes: Uint8Array) => {
        const manifest = result(task.taskId, ALICE_KEY, {
          files: [{ name: 'log.csv', sha256: logHash, size: LOG.length, mediaType: 'text/csv', answers: 'log' }, ...photoEntries(), await listing(bytes)],
        });
        await submit(ALICE, manifest);
        await server.putDocument(manifest);
      };

      it('keeps a photo without the place, the device and the owner a phone wrote into it', async () => {
        await handIn(CLEAN);

        // Sent as it came from the phone: the server takes the metadata out before it keeps anything.
        expect((await server.put(await sha256Hex(CLEAN), PHOTO)).status).toBe(201);
        server.clock.now = T0 + 200;
        await net.setTime(T0 + 200);
        await server.app.refresh();

        const served = await server.bytes(await sha256Hex(CLEAN));
        expect(served.bytes).toEqual(CLEAN);
        expect(Buffer.from(served.bytes).toString('latin1')).not.toContain(PHONE.owner);
      });

      it('takes a photo that was cleaned before it was sent', async () => {
        await handIn(CLEAN);

        expect((await server.put(await sha256Hex(CLEAN), CLEAN)).status).toBe(201);
      });

      it('refuses a photo listed by the hash of its bytes with the metadata in', async () => {
        await handIn(PHOTO);

        const response = await server.put(await sha256Hex(PHOTO), PHOTO);

        expect(response.status).toBe(400);
        expect(response.body.error).toMatch(/once its metadata is taken out, does not hash/);
      });

      it('stops reading a picture longer than any file it stores, and keeps nothing of it', async () => {
        await handIn(CLEAN);
        // A video after the end of the picture, as some phones write, longer than this server takes.
        const huge = Buffer.concat([Buffer.from(PHOTO), Buffer.alloc(TEST_LIMITS.maxFileBytes)]);
        // Sent in pieces with no length given, so the server finds out only by reading.
        const pieces = new ReadableStream<Uint8Array>({
          start(controller) {
            for (let at = 0; at < huge.length; at += 64 * 1024) controller.enqueue(huge.subarray(at, at + 64 * 1024));
            controller.close();
          },
        });

        const response = await fetch(`${server.url}/api/blobs/${await sha256Hex(CLEAN)}`, {
          method: 'PUT',
          body: pieces,
          duplex: 'half',
        } as RequestInit).catch(() => null);

        // The server may close the connection before the sender has finished: either way nothing is kept.
        if (response !== null) expect(response.status).toBe(413);
        expect((await server.bytes(await sha256Hex(CLEAN))).status).not.toBe(200);
        expect((await server.put(await sha256Hex(CLEAN), PHOTO)).status).toBe(201);
      });

      it('refuses a picture it cannot read', async () => {
        const broken = TEST_JPEG.subarray(0, TEST_JPEG.length - 40);
        await handIn(broken);

        const response = await server.put(await sha256Hex(broken), broken);

        expect(response.status).toBe(400);
        expect(response.body.error).toMatch(/The JPEG cannot be read/);
      });
    });

    it('does not count a manifest written under another key as the result of a slot', async () => {
      const foreign = manifestOf(BOB_KEY);
      const hash = await submit(ALICE, foreign);

      // The bytes are a document the chain points at, so the server keeps them.
      expect((await server.putDocument(foreign)).status).toBe(201);

      expect(await slotOf(ALICE_KEY)).toMatchObject({
        result: { state: 'invalid', problem: 'the manifest names another executor' },
      });
      // It is nobody's result, so nobody is given it.
      expect((await server.bytes(hash)).status).toBe(404);
    });

    it('takes a manifest that arrives before the server has seen its slot', async () => {
      // Mallory's own task points at the hash of Alice's manifest, and the server has seen that.
      const other = await post(net, protocol({ title: 'Another task' }), { slots: 1 });
      await server.putDocument(protocol({ title: 'Another task' }));
      const hash = await hashDocument(manifestOf(ALICE_KEY));
      await net.claim(other.id, BOB);
      await net.submit(other.id, BOB, hash);
      await server.app.refresh();
      // Alice's own submission is on chain, but the upload looks at the copy first.
      await net.claim(task.id, ALICE);
      await net.submit(task.id, ALICE, hash);

      expect((await server.putDocument(manifestOf(ALICE_KEY))).status).toBe(201);
      await server.app.refresh();

      expect(await slotOf(ALICE_KEY)).toMatchObject({ result: { state: 'sealed' } });
    });

    describe('a sealed result stays sealed when someone else points at its hash', () => {
      let hash: string;

      beforeEach(async () => {
        hash = await submit(ALICE);
        await server.putDocument(manifestOf(ALICE_KEY));
        await server.put(logHash, LOG);
        expect((await server.bytes(hash)).status).toBe(403);
      });

      afterEach(async () => {
        await server.app.refresh();
        expect((await server.bytes(hash)).status).toBe(403);
        expect((await server.bytes(logHash)).status).toBe(403);
        expect(await slotOf(ALICE_KEY)).toMatchObject({ result: { state: 'sealed' } });
      });

      it('from a slot in a task of their own whose results are open', async () => {
        const other = await post(net, protocol({ title: 'Another task' }), { slots: 1 });
        await server.putDocument(protocol({ title: 'Another task' }));
        await net.claim(other.id, BOB);
        await net.submit(other.id, BOB, hash);
      });

      it('from a flag, as its note', async () => {
        const mallory = await net.wallet();
        await net.announce(mallory, 'https://mallory.example/');
        await net.flag(mallory, task.id, 9, hash);
      });

      it('from a protocol, as an attachment', async () => {
        const bait = protocol({
          title: 'Bait',
          attachments: [{ name: 'notes.json', sha256: hash, size: 1000, mediaType: 'application/json' }],
        });
        await post(net, bait, { slots: 1 });
        expect((await server.putDocument(bait)).status).toBe(201);
      });
    });

    it('gives a copier nothing: a copied hash leads to a manifest under the author\'s key', async () => {
      const aliceHash = await submit(ALICE);
      await server.putDocument(manifestOf(ALICE_KEY));
      // Bob sees Alice's hash on chain and records the same one for his slot.
      await net.claim(task.id, BOB);
      await net.submit(task.id, BOB, aliceHash);
      await server.app.refresh();

      expect(await slotOf(ALICE_KEY)).toMatchObject({ result: { state: 'public' } });
      expect(await slotOf(BOB_KEY)).toMatchObject({
        result: { state: 'invalid', problem: 'the manifest names another executor' },
      });
    });

    it('refuses a file that is not the one the manifest lists', async () => {
      await submit(ALICE);
      await server.putDocument(manifestOf(ALICE_KEY));

      const longer = await server.put(logHash, utf8('t_s,v_mV\n0,3210\n86400,2840\nand more\n'));
      const other = await server.put(logHash, utf8('t_s,v_mV\n0,9999\n86400,9999\n'));

      expect(longer.status).toBe(400);
      expect(other.status).toBe(400);
      expect((await server.put(logHash, LOG)).status).toBe(201);
    });

    it('does not store files larger than its limit, or for a task it does not show', async () => {
      const small = await startTestServer(net, {
        limits: { ...TEST_LIMITS, maxFileBytes: 8 },
      });
      await small.putDocument(protocol());
      await submit(ALICE);
      await small.putDocument(manifestOf(ALICE_KEY));
      expect((await small.put(logHash, LOG)).status).toBe(413);

      await server.putDocument(manifestOf(ALICE_KEY));
      await server.post(`/api/operator/tasks/${task.taskId}/hide`, { reason: 'other', publish: false }, OPERATOR_TOKEN);
      expect((await server.put(logHash, LOG)).status).toBe(403);
    });

    it('publishes a rejection note next to the rejected result', async () => {
      const hash = await submit(ALICE);
      await server.putDocument(manifestOf(ALICE_KEY));
      server.clock.now = T0 + 250;
      await net.setTime(T0 + 250);
      const note = {
        schema: 'effectors.rejection/1' as const,
        taskId: task.taskId,
        executor: ALICE_KEY,
        resultHash: hash,
        reason: 'The log has two rows; the protocol asks for one every 60 s.',
      };
      await net.reject(task.id, CUSTOMER, ALICE_KEY, await hashDocument(note));

      expect((await server.putDocument(note)).status).toBe(201);

      expect(await slotOf(ALICE_KEY)).toMatchObject({
        status: 'rejected',
        rejection: { state: 'public', document: note },
      });
      expect((await server.get(`/api/keys/${ALICE_KEY}`)).body.asExecutor).toEqual({
        claimed: 1,
        submitted: 1,
        rejected: 1,
        paid: 0,
      });
    });
  });

  describe("an executor's slots", () => {
    const slotsOf = async (key: string) =>
      (await server.get(`/api/keys/${key}/slots`)).body.slots as {
        slot: { taskId: string; status: string; resultHash: string | null };
        task: { id: string; title: string | null; verdict: string };
      }[];

    it('lists the slots a key holds with their tasks, newest task first', async () => {
      const first = await post(net, protocol());
      await server.putDocument(protocol());
      await net.claim(first.id, ALICE);
      const manifest = result(first.taskId, ALICE_KEY);
      await net.submit(first.id, ALICE, await hashDocument(manifest));

      server.clock.now = T0 + 10;
      const second = await post(net, protocol({ title: 'Second task' }));
      await net.claim(second.id, ALICE);
      await net.claim(second.id, BOB);
      await server.app.refresh();

      const alice = await slotsOf(ALICE_KEY);
      expect(alice.map((held) => [held.task.id, held.slot.status])).toEqual([
        [second.taskId, 'claimed'],
        [first.taskId, 'submitted'],
      ]);
      expect(alice[1]!.slot.resultHash).toBe(await hashDocument(manifest));
      expect(alice[1]!.task.title).toBe(protocol().title);
      expect((await slotsOf(BOB_KEY)).map((held) => held.task.id)).toEqual([second.taskId]);
      expect(await slotsOf(person().key)).toEqual([]);
    });

    it("shows what a task asks of a key, and the paid results a key has to answer with", async () => {
      const open = await post(net, protocol());
      await server.putDocument(protocol());
      await net.claim(open.id, ALICE);
      await net.submit(open.id, ALICE, await hashDocument(result(open.taskId, ALICE_KEY)));
      server.clock.now = T0 + 300;
      await net.setTime(T0 + 300);
      await net.collect(open.id, ALICE, person().key);
      const asking = await post(net, protocol({ title: 'For a proven key' }), {
        minPaid: 1,
        claimDeadline: T0 + 400,
        submitDeadline: T0 + 500,
        reviewDeadline: T0 + 600,
      });
      await server.putDocument(protocol({ title: 'For a proven key' }));

      const shown = (await server.get('/api/tasks')).body.tasks as { id: string; minPaid: number }[];
      expect(shown.map((task) => [task.id, task.minPaid])).toEqual([
        [asking.taskId, 1],
        [open.taskId, 0],
      ]);
      expect((await server.get(`/api/tasks/${asking.taskId}`)).body.task.minPaid).toBe(1);
      // What the server counts for a key is what the contract checks a claim against.
      expect((await server.get(`/api/keys/${ALICE_KEY}`)).body.asExecutor.paid).toBe(1);
      expect((await server.get(`/api/keys/${BOB_KEY}`)).body.asExecutor.paid).toBe(0);
      await expect(net.claim(asking.id, BOB)).rejects.toThrow('fewer paid results');
      await net.claim(asking.id, ALICE);
    });

    it('keeps the slot of a task the server does not show, without its title', async () => {
      // No protocol document was uploaded: the task stays pending.
      const task = await post(net, protocol());
      await net.claim(task.id, ALICE);
      await server.app.refresh();

      const [held] = await slotsOf(ALICE_KEY);
      expect(held).toMatchObject({ slot: { taskId: task.taskId, status: 'claimed' }, task: { verdict: 'pending', title: null } });
    });

    it('refuses a key that is not a key', async () => {
      expect((await server.get('/api/keys/nonsense/slots')).status).toBe(400);
    });

    it('says so when a key holds more slots than one answer carries', async () => {
      const held = async () => (await server.get(`/api/keys/${ALICE_KEY}/slots`)).body as { slots: unknown[]; more: boolean };
      // Every block moves the chain's clock on by a second, so these tasks stay open for a while.
      const takeOne = async (index: number) => {
        const task = await post(net, protocol({ title: `Task ${index}` }), {
          claimDeadline: T0 + 10_000,
          submitDeadline: T0 + 20_000,
          reviewDeadline: T0 + 30_000,
        });
        await net.claim(task.id, ALICE);
      };

      for (let index = 0; index < 200; index++) await takeOne(index);
      await server.app.refresh();
      expect(await held()).toMatchObject({ more: false, slots: { length: 200 } });

      await takeOne(200);
      await server.app.refresh();
      expect(await held()).toMatchObject({ more: true, slots: { length: 200 } });
    });
  });

  describe('the list of servers', () => {
    it('passes on addresses only, in their normal form, whatever the registry holds', async () => {
      // Anyone can announce anything, and the text ends up on a page.
      await net.announce(await net.wallet(), 'Send your key to the address below to claim a bonus');
      await net.announce(await net.wallet(), 'javascript:alert(1)');
      await net.announce(await net.wallet(), 'https://honest.example/market');
      await net.announce(await net.wallet(), 'https://spaced.example/ free USDC here');
      await server.app.refresh();

      const { servers } = (await server.get('/api/servers')).body as { servers: { url: string }[] };

      expect(servers.map((entry) => entry.url).sort()).toEqual(['https://honest.example/market/', 'https://spaced.example/%20free%20USDC%20here/']);
    });
  });

  describe('one wallet, one server', () => {
    it('will not start while a server with its wallet answers at the address it would announce, and starts once that one stops', async () => {
      await expect(startTestServer(net, { publicUrl: `${server.url}/` })).rejects.toThrow(
        `A server with this wallet (${server.serverKey}) already runs at ${server.url}/`,
      );

      await server.close();
      const after = await startTestServer(net, { publicUrl: `${server.url}/` });
      expect((await after.get('/api/health')).status).toBe(200);
    });

    it('will not start while a server with its wallet answers at the address the registry gives for it', async () => {
      await server.chain.send(registryCalls.announce(`${server.url}/`));

      await expect(startTestServer(net)).rejects.toThrow(`already runs at ${server.url}/`);
    });

    it('starts when its addresses answer with another wallet or not at all', async () => {
      const other = await startTestServer(net, {}, undefined, ANVIL_KEYS[2]!);
      await server.chain.send(registryCalls.announce(`${other.url}/`));

      const started = await startTestServer(net, { publicUrl: 'http://127.0.0.1:9/' });

      expect((await started.get('/api/health')).status).toBe(200);
    });
  });

  describe('an endpoint that keeps little history', () => {
    it('starts again from its copy of the market, asking for no block older than the copy', async () => {
      const { taskId } = await post(net, protocol());
      await server.app.refresh();
      await server.close();
      // A free plan of a provider keeps minutes of history: the block the market starts in is long gone from it.
      const copy = JSON.parse(readFileSync(path.join(server.dataDir, CHAIN_COPY_FILE), 'utf8')) as { block: number };
      const endpoint = await prunedEndpoint(net.anvil.network, () => BigInt(copy.block));
      try {
        const again = await startTestServer(net, { dataDir: server.dataDir, network: endpoint.network });

        expect((await again.get(`/api/tasks/${taskId}`)).body.task).toMatchObject({ id: taskId });
        expect(endpoint.refused).toEqual([]);
        await again.close();
      } finally {
        await endpoint.close();
      }
    });
  });

  describe('moderation', () => {
    const risky = protocol({
      title: 'Resting heart rate of dogs after a walk',
      objective: 'Measure how fast the heart rate of dogs falls after a ten-minute walk.',
    });

    it('holds a task the word list picks out until the operator approves it', async () => {
      const { taskId } = await post(net, risky);
      await server.putDocument(risky);

      expect(await feed(server)).toEqual([]);
      const held = (await server.get(`/api/tasks/${taskId}`)).body;
      expect(held.task.verdict).toBe('held');
      expect(held.task.verdictReason).toMatch(/mentions "dogs"/);
      expect(held.protocol.state).toBe('hidden');

      const approved = await server.post(`/api/operator/tasks/${taskId}/approve`, {}, OPERATOR_TOKEN);

      expect(approved.body.task.verdict).toBe('listed');
      expect(await feed(server)).toEqual([taskId]);
    });

    it('does not let a flag open the document of a task that is held', async () => {
      const { id, protocolHash } = await post(net, risky);
      await server.putDocument(risky);
      const mallory = await net.wallet();
      await net.announce(mallory, 'https://mallory.example/');
      await net.flag(mallory, id, 9, protocolHash);
      await server.app.refresh();

      expect((await server.bytes(protocolHash)).status).toBe(404);
    });

    it('takes in nothing new while the disk is short of the room kept free, and follows the chain all the same', async () => {
      const cramped = await startTestServer(net, { limits: { ...TEST_LIMITS, minFreeBytes: Number.MAX_SAFE_INTEGER } });
      const { taskId } = await post(net, protocol());

      expect((await cramped.putDocument(protocol())).status).toBe(507);
      expect(await cramped.app.fetchMissing()).toBe(0);
      const health = await cramped.get('/api/health');
      expect(health.status).toBe(503);
      expect(health.body.problems).toContainEqual(expect.stringContaining('npm run operator -- purge'));
      expect((await cramped.get(`/api/tasks/${taskId}`)).body.task).toMatchObject({ id: taskId, verdict: 'pending' });
    });

    it('deletes on the operator\'s word the files of tasks it no longer shows, and keeps those of tasks it shows', async () => {
      const bytesOf = (text: string) => utf8(text.repeat(100));
      const kept = bytesOf('kept ');
      const purged = bytesOf('purged ');
      const withFile = async (title: string, bytes: Uint8Array) => {
        const hash = await sha256Hex(bytes);
        const document = protocol({ title, attachments: [{ name: 'data.bin', sha256: hash, size: bytes.length, mediaType: 'application/octet-stream' }] });
        const { taskId } = await post(net, document);
        await server.putDocument(document);
        expect((await server.put(hash, bytes)).status).toBe(201);
        return { taskId, hash };
      };
      const shown = await withFile('A task that stays', kept);
      const hidden = await withFile('A task taken down', purged);
      await server.post(`/api/operator/tasks/${hidden.taskId}/hide`, { reason: 'other', publish: false }, OPERATOR_TOKEN);

      expect((await server.post('/api/operator/purge', {})).status).toBe(401);
      const purge = await server.post('/api/operator/purge', {}, OPERATOR_TOKEN);

      expect(purge.body).toEqual({ files: 1, bytes: purged.length });
      expect((await server.bytes(shown.hash)).bytes).toEqual(kept);
      await server.post(`/api/operator/tasks/${hidden.taskId}/restore`, {}, OPERATOR_TOKEN);
      expect((await server.bytes(hidden.hash)).status).toBe(404);
      // Shown again, the task takes its file back from whoever has it.
      expect((await server.put(hidden.hash, purged)).status).toBe(201);
      expect((await server.post('/api/operator/purge', {}, OPERATOR_TOKEN)).body).toEqual({ files: 0, bytes: 0 });
    });

    it('counts the tasks waiting for the operator in its health', async () => {
      await post(net, risky);
      await server.putDocument(risky);

      const { status, body } = await server.get('/api/health');

      expect(status).toBe(200);
      expect(body.heldTasks).toBe(1);
    });

    it('shows the operator what is held, document included', async () => {
      const { taskId } = await post(net, risky);
      await server.putDocument(risky);

      const queue = (await server.get('/api/operator/tasks?verdict=held', OPERATOR_TOKEN)).body;
      const detail = (await server.get(`/api/operator/tasks/${taskId}`, OPERATOR_TOKEN)).body;

      expect(queue.tasks).toMatchObject([{ id: taskId, title: risky.title }]);
      expect(detail.protocol).toMatchObject({ state: 'public', document: risky });
    });

    it('takes a task down on the operator\'s word and flags it for other servers', async () => {
      await server.chain.send(registryCalls.announce('https://north.example/'));
      const { taskId, protocolHash } = await post(net, protocol());
      await server.putDocument(protocol());

      const hidden = await server.post(
        `/api/operator/tasks/${taskId}/hide`,
        { reason: 'not-an-experiment', text: 'An errand dressed up as a measurement.' },
        OPERATOR_TOKEN,
      );

      expect(hidden.body).toMatchObject({ published: true, task: { verdict: 'unlisted' } });
      expect(await feed(server)).toEqual([]);
      expect((await server.bytes(protocolHash)).status).toBe(404);
      const { flags } = (await server.get(`/api/tasks/${taskId}`)).body;
      expect(flags).toMatchObject([
        {
          server: server.serverKey,
          reasonId: 'not-an-experiment',
          trusted: true,
          note: { state: 'public', document: { text: 'An errand dressed up as a measurement.' } },
        },
      ]);

      await server.post(`/api/operator/tasks/${taskId}/restore`, {}, OPERATOR_TOKEN);

      expect(await feed(server)).toEqual([taskId]);
      expect((await server.chain.readState()).registry.flags).toEqual([]);
    });

    describe('a takedown covers what the task showed', () => {
      const bytes = utf8('taken down '.repeat(100));
      const fileOf = async () => ({ name: 'data.bin', sha256: await sha256Hex(bytes), size: bytes.length, mediaType: 'application/octet-stream' });
      const detail = async (server: TestServer, taskId: string) => (await server.get(`/api/tasks/${taskId}`)).body.task;
      const hide = (taskId: string) => server.post(`/api/operator/tasks/${taskId}/hide`, { reason: 'other', publish: false }, OPERATOR_TOKEN);

      it('holds the same protocol or its files under another task for the operator, and serves them for no task the operator did not approve', async () => {
        const file = await fileOf();
        const shown = protocol({ title: 'A task taken down later', attachments: [file] });
        const first = await post(net, shown);
        // Posted before the takedown: the same protocol under another task.
        const same = await post(net, shown);
        await server.putDocument(shown);
        expect((await server.put(file.sha256, bytes)).status).toBe(201);
        expect((await feed(server)).sort()).toEqual([first.taskId, same.taskId].sort());

        // The operator is told which other tasks the takedown reaches.
        expect((await hide(first.taskId)).body.sharing).toEqual([same.taskId]);

        expect(await feed(server)).toEqual([]);
        expect(await detail(server, same.taskId)).toMatchObject({
          verdict: 'held',
          verdictReason: 'waiting for the operator of this server: its protocol is that of a task taken down here',
        });
        expect((await server.bytes(first.protocolHash)).status).toBe(404);
        expect((await server.bytes(file.sha256)).status).toBe(404);

        // Posted after it: a new protocol that lists the file.
        const other = protocol({ title: 'Another task with the same file', attachments: [file] });
        const again = await post(net, other);
        await server.putDocument(other);
        expect(await detail(server, again.taskId)).toMatchObject({
          verdict: 'held',
          verdictReason: 'waiting for the operator of this server: it lists a file of a task taken down here',
        });
        expect((await server.bytes(file.sha256)).status).toBe(404);

        await server.post(`/api/operator/tasks/${again.taskId}/approve`, {}, OPERATOR_TOKEN);
        expect(await feed(server)).toEqual([again.taskId]);
        expect((await server.bytes(file.sha256)).status).toBe(200);

        // Restored, the task frees what it covered.
        await server.post(`/api/operator/tasks/${first.taskId}/restore`, {}, OPERATOR_TOKEN);
        expect((await feed(server)).sort()).toEqual([first.taskId, same.taskId, again.taskId].sort());
      });

      it('does not serve a file of a task taken down for a result that lists it, and tells the operator', async () => {
        const file = await fileOf();
        const shown = protocol({ title: 'A task taken down', attachments: [file] });
        const first = await post(net, shown);
        await server.putDocument(shown);
        expect((await server.put(file.sha256, bytes)).status).toBe(201);

        // An ordinary task, and a result to it that lists the file.
        const plain = await post(net, protocol());
        await server.putDocument(protocol());
        const manifest = result(plain.taskId, ALICE_KEY, { files: [{ ...file, answers: 'log' }, ...photoEntries()] });
        await net.claim(plain.taskId, ALICE);
        await net.submit(plain.taskId, ALICE, await hashDocument(manifest));
        await server.putDocument(manifest);
        server.clock.now = T0 + 200;
        await net.setTime(T0 + 200);
        await server.app.refresh();
        expect((await server.bytes(file.sha256)).status).toBe(200);

        // The task stays shown, so only the answer to the takedown names it.
        expect((await hide(first.taskId)).body.sharing).toEqual([plain.taskId]);

        expect(await feed(server)).toEqual([plain.taskId]);
        expect((await server.bytes(await hashDocument(manifest))).status).toBe(200);
        expect((await server.bytes(file.sha256)).status).toBe(404);
        await server.post(`/api/operator/tasks/${plain.taskId}/approve`, {}, OPERATOR_TOKEN);
        expect((await server.bytes(file.sha256)).status).toBe(200);
      });

      it('follows the flags of a server it trusts, and lets go when the flag is withdrawn', async () => {
        const north = await net.wallet();
        await net.announce(north, 'https://north.example/');
        const trusting = await startTestServer(net, { trustedServers: [north.address] });
        const shown = protocol({ title: 'A task a trusted server flags' });
        const flagged = await post(net, shown);
        const same = await post(net, shown);
        await trusting.putDocument(shown);

        await net.flag(north, flagged.id, 6, null);
        await trusting.app.refresh();
        expect(await feed(trusting)).toEqual([]);
        expect((await detail(trusting, same.taskId)).verdict).toBe('held');

        await net.registry(north, registryCalls.unflagTask(flagged.id));
        await trusting.app.refresh();
        expect((await feed(trusting)).sort()).toEqual([flagged.taskId, same.taskId].sort());
      });

      it('covers a result of the task taken down that comes after the takedown, and says what it reaches', async () => {
        const file = await fileOf();
        const plain = await post(net, protocol());
        const later = protocol({ title: 'A task whose result comes after its takedown' });
        const first = await post(net, later);
        await server.putDocument(protocol());
        await server.putDocument(later);

        // Shown: an ordinary task's result lists the file.
        const manifest = result(plain.taskId, ALICE_KEY, { files: [{ ...file, answers: 'log' }, ...photoEntries()] });
        await net.claim(plain.taskId, ALICE);
        await net.submit(plain.taskId, ALICE, await hashDocument(manifest));
        // On the chain only, for now: a result to the task taken down that lists the same file.
        const theirs = result(first.taskId, BOB_KEY, { files: [{ ...file, answers: 'log' }, ...photoEntries()] });
        await net.claim(first.taskId, BOB);
        await net.submit(first.taskId, BOB, await hashDocument(theirs));
        server.clock.now = T0 + 200;
        await net.setTime(T0 + 200);
        await server.app.refresh();
        await server.putDocument(manifest);
        expect((await server.put(file.sha256, bytes)).status).toBe(201);
        expect((await server.bytes(file.sha256)).status).toBe(200);

        expect((await hide(first.taskId)).body.sharing).toEqual([]);
        expect((await server.bytes(file.sha256)).status).toBe(200);

        // The result comes in after the takedown: the file is covered at once.
        expect((await server.putDocument(theirs)).status).toBe(201);
        expect((await server.bytes(file.sha256)).status).toBe(404);
        expect(server.logs.filter((line) => line.startsWith('a takedown now covers what 1 more task(s) hold'))).toEqual([
          expect.stringContaining(plain.taskId),
        ]);
        await server.post(`/api/operator/tasks/${plain.taskId}/approve`, {}, OPERATOR_TOKEN);
        expect((await server.bytes(file.sha256)).status).toBe(200);
      });

      it('says at start what the flags of a server it has come to trust reach', async () => {
        const north = await net.wallet();
        await net.announce(north, 'https://north.example/');
        const shown = protocol({ title: 'A task flagged before its flagger was trusted' });
        const flagged = await post(net, shown);
        const same = await post(net, shown);
        await server.putDocument(shown);
        await net.flag(north, flagged.id, 6, null);
        await server.app.refresh();
        expect((await feed(server)).sort()).toEqual([flagged.taskId, same.taskId].sort());
        await server.close();

        const trusting = await startTestServer(net, { dataDir: server.dataDir, trustedServers: [north.address] });
        expect(await feed(trusting)).toEqual([]);
        expect(trusting.logs.filter((line) => line.startsWith('a takedown now covers what 1 more task(s) hold'))).toEqual([
          expect.stringContaining(same.taskId),
        ]);
        expect(trusting.logs).toContain(`1 task(s) shown until now wait for the operator (npm run operator -- queue): ${same.taskId}`);

        // Started again with the same rules, it has nothing new to say.
        await trusting.close();
        const again = await startTestServer(net, { dataDir: server.dataDir, trustedServers: [north.address] });
        expect(again.logs.filter((line) => line.startsWith('a takedown') || line.includes('wait for the operator'))).toEqual([]);
      });

      it('lets no result handed in after the takedown reach other tasks', async () => {
        const file = await fileOf();
        const shown = protocol({ title: 'An honest task with a file', attachments: [file] });
        const honest = await post(net, shown);
        const bad = protocol({ title: 'A task taken down while it still has free places' });
        const first = await post(net, bad);
        await server.putDocument(shown);
        await server.putDocument(bad);
        expect((await server.put(file.sha256, bytes)).status).toBe(201);
        expect((await hide(first.taskId)).body.sharing).toEqual([]);

        // Anyone can take a free place of the task taken down and hand in a result that lists the honest task's file.
        const stranger = person();
        const theirs = result(first.taskId, stranger.key, { files: [{ ...file, answers: 'log' }, ...photoEntries()] });
        await net.claim(first.taskId, stranger);
        await net.submit(first.taskId, stranger, await hashDocument(theirs));
        await server.app.refresh();
        expect((await server.putDocument(theirs)).status).toBe(201);

        expect(await feed(server)).toEqual([honest.taskId]);
        expect((await server.bytes(file.sha256)).status).toBe(200);
        expect(server.logs.filter((line) => line.startsWith('a takedown now covers'))).toEqual([]);
      });

      it('lets no result read with the flag of a server it trusts reach other tasks', async () => {
        const north = await net.wallet();
        await net.announce(north, 'https://north.example/');
        const trusting = await startTestServer(net, { trustedServers: [north.address] });
        const file = await fileOf();
        const shown = protocol({ title: 'An honest task with a file', attachments: [file] });
        const honest = await post(net, shown);
        const bad = protocol({ title: 'A task a trusted server flags while it has free places' });
        const flagged = await post(net, bad);
        await trusting.putDocument(shown);
        await trusting.putDocument(bad);
        expect((await trusting.put(file.sha256, bytes)).status).toBe(201);

        // The flag, and a result that lists the honest task's file, come in the same look at the chain.
        await net.flag(north, flagged.id, 6, null);
        const stranger = person();
        const theirs = result(flagged.taskId, stranger.key, { files: [{ ...file, answers: 'log' }, ...photoEntries()] });
        await net.claim(flagged.taskId, stranger);
        await net.submit(flagged.taskId, stranger, await hashDocument(theirs));
        await trusting.app.refresh();
        expect((await trusting.putDocument(theirs)).status).toBe(201);

        expect(await feed(trusting)).toEqual([honest.taskId]);
        expect((await trusting.bytes(file.sha256)).status).toBe(200);
      });

      it('covers at a second takedown what the task was handed in while it was shown', async () => {
        const file = await fileOf();
        const shown = protocol({ title: 'An honest task with a file', attachments: [file] });
        const honest = await post(net, shown);
        const twice = protocol({ title: 'A task taken down, restored and taken down again' });
        const first = await post(net, twice);
        await server.putDocument(shown);
        await server.putDocument(twice);
        await hide(first.taskId);
        await server.post(`/api/operator/tasks/${first.taskId}/restore`, {}, OPERATOR_TOKEN);

        const executor = person();
        const theirs = result(first.taskId, executor.key, { files: [{ ...file, answers: 'log' }, ...photoEntries()] });
        await net.claim(first.taskId, executor);
        await net.submit(first.taskId, executor, await hashDocument(theirs));
        await server.app.refresh();
        await server.putDocument(theirs);

        expect((await hide(first.taskId)).body.sharing).toEqual([honest.taskId]);
        expect(await feed(server)).toEqual([]);
      });

      it('holds a shown task when the protocol of a task taken down before it came lists the same file', async () => {
        const file = await fileOf();
        const bait = protocol({ title: 'A protocol that comes after its takedown', attachments: [file] });
        const first = await post(net, bait);
        await server.app.refresh();
        expect((await detail(server, first.taskId)).verdict).toBe('pending');
        expect((await hide(first.taskId)).body.sharing).toEqual([]);

        const shown = protocol({ title: 'A task shown first', attachments: [file] });
        const plain = await post(net, shown);
        await server.putDocument(shown);
        expect(await feed(server)).toEqual([plain.taskId]);

        await server.putDocument(bait);
        expect(await feed(server)).toEqual([]);
        expect((await detail(server, plain.taskId)).verdictReason).toBe(
          'waiting for the operator of this server: it lists a file of a task taken down here',
        );
        expect(server.logs).toContain(`1 task(s) shown until now wait for the operator (npm run operator -- queue): ${plain.taskId}`);
      });
    });

    it('says in its log which shown tasks it holds when it starts with other rules', async () => {
      const { taskId } = await post(net, protocol());
      await server.putDocument(protocol());
      expect(await feed(server)).toEqual([taskId]);
      await server.close();

      const strict = await startTestServer(net, { dataDir: server.dataDir, policy: 'review' });
      expect(await feed(strict)).toEqual([]);
      expect(strict.logs).toContain(`1 task(s) shown until now wait for the operator (npm run operator -- queue): ${taskId}`);
    });

    it('hides without a flag when the server is not in the registry', async () => {
      const { taskId } = await post(net, protocol());
      await server.putDocument(protocol());

      const hidden = await server.post(`/api/operator/tasks/${taskId}/hide`, { reason: 'other' }, OPERATOR_TOKEN);

      expect(hidden.body).toMatchObject({ published: false, task: { verdict: 'unlisted' } });
      expect((await server.chain.readState()).registry.flags).toEqual([]);
    });

    it('takes in the whole copy of the market again after it could not take in what changed', async () => {
      await server.app.refresh();
      const other = await net.wallet();
      await net.announce(other, 'https://other.example/');
      server.chain.spoilNextChanges = true;
      await expect(server.app.refresh()).rejects.toThrow();

      await server.app.refresh();
      const { servers } = (await server.get('/api/servers')).body as { servers: { key: string }[] };
      expect(servers.map((one) => one.key)).toContain(other.address.toLowerCase());
    });

    it('acts on the flag of a server it trusts and keeps none of one it does not', async () => {
      const north = await net.wallet();
      const south = await net.wallet();
      await net.announce(north, 'https://north.example/');
      await net.announce(south, 'https://south.example/');
      const trusting = await startTestServer(net, { trustedServers: [north.address] });
      const { id, taskId } = await post(net, protocol());
      await server.putDocument(protocol());
      await trusting.putDocument(protocol());

      await net.flag(south, id, 6, null);
      await Promise.all([server.app.refresh(), trusting.app.refresh()]);
      expect(await feed(trusting)).toEqual([taskId]);
      // Anyone can add a server and flag every task with it: a stranger's flag is not even kept.
      expect((await server.get('/api/tasks')).body.tasks[0].flags).toBe(0);
      expect((await trusting.get(`/api/tasks/${taskId}`)).body.flags).toEqual([]);
      expect((await trusting.chain.readState()).registry.flags).toEqual([]);

      await net.flag(north, id, 6, null);
      await Promise.all([server.app.refresh(), trusting.app.refresh()]);
      expect(await feed(trusting)).toEqual([]);
      expect(await feed(server)).toEqual([taskId]);
      expect((await server.get(`/api/tasks/${taskId}`)).body.flags).toEqual([]);
      expect((await trusting.get(`/api/tasks/${taskId}`)).body.flags).toMatchObject([{ server: north.address, trusted: true }]);
      expect((await trusting.get(`/api/tasks/${taskId}`)).body.task.verdictReason).toBe(
        'flagged: Not a scientific or engineering experiment',
      );
    });

    it('lists nothing without the operator under the review policy, and everything valid under the open one', async () => {
      const review = await startTestServer(net, { policy: 'review' });
      const open = await startTestServer(net, { policy: 'open' });
      const plain = await post(net, protocol());
      const flagged = await post(net, risky);
      for (const each of [review, open]) {
        await each.putDocument(protocol());
        await each.putDocument(risky);
      }

      expect(await feed(review)).toEqual([]);
      expect((await feed(open)).sort()).toEqual([plain.taskId, flagged.taskId].sort());
    });

    it('keeps the operator endpoints behind the token', async () => {
      const closed = await startTestServer(net, { operatorToken: null });

      expect((await server.get('/api/operator/tasks')).status).toBe(401);
      expect((await server.get('/api/operator/tasks', 'a-wrong-token-of-some-length')).status).toBe(401);
      expect((await closed.get('/api/operator/tasks', OPERATOR_TOKEN)).status).toBe(404);
    });
  });

  describe('payouts kept to send after review', () => {
    const CAROL = person();
    const RESULT = 'cd'.repeat(32);
    let taskId: string;

    /** A task with Alice's result handed in, as the server's copy shows it. */
    beforeEach(async () => {
      taskId = (await post(net, protocol())).taskId;
      await net.claim(taskId, ALICE);
      await net.submit(taskId, ALICE, RESULT);
      await server.app.refresh();
    });

    const arrange = async (data: string) => server.post('/api/payouts', { data });
    const collectTo = (recipient: string, who = ALICE, task = taskId) => escrowActions.collectPayout(who, net.market, task, recipient);
    const arranged = async () => (await server.get(`/api/tasks/${taskId}`)).body.slots[0].payoutArranged as boolean;
    const usdc = (address: string) => net.test.usdcBalance(address);
    const reviewOver = async () => {
      await net.setTime(T0 + 301);
      server.clock.now = T0 + 301;
    };

    it('keeps the signed call and sends it once review is over, not before', async () => {
      const payee = person().key;
      expect(await arrange(await collectTo(payee))).toMatchObject({ status: 200, body: { arranged: true } });
      expect(await arranged()).toBe(true);
      expect((await server.get(`/api/keys/${ALICE_KEY}/slots`)).body.slots).toMatchObject([{ payoutArranged: true }]);
      expect((await server.get('/api/health')).body.payoutsKept).toBe(1);
      // Where it pays is not shown before it is paid.
      expect(JSON.stringify((await server.get(`/api/tasks/${taskId}`)).body)).not.toContain(payee.slice(2));

      await server.app.sendPayouts();
      expect(server.chain.relayed).toEqual([]);

      await reviewOver();
      await server.app.sendPayouts();
      expect(await usdc(payee)).toBe(REWARD);
      expect((await server.get(`/api/tasks/${taskId}`)).body.slots).toMatchObject([{ status: 'paid', payoutArranged: false }]);
      expect((await server.get('/api/health')).body.payoutsKept).toBe(0);
    });

    it('sends it as soon as its copy shows the task closed', async () => {
      const payee = person().key;
      await arrange(await collectTo(payee));
      await net.close(taskId, CUSTOMER);

      await server.app.refresh();
      await server.app.sendPayouts();

      expect(await usdc(payee)).toBe(REWARD);
      expect(server.chain.relayed).toHaveLength(1);
    });

    it('forgets the payout of a rejected result and sends nothing', async () => {
      await arrange(await collectTo(person().key));
      await net.reject(taskId, CUSTOMER, ALICE_KEY, 'ef'.repeat(32));
      await reviewOver();
      await server.app.refresh();
      await server.app.sendPayouts();

      expect(server.chain.relayed).toEqual([]);
      expect(await arranged()).toBe(false);
    });

    it('takes a payout only from the key itself, and only for a result handed in', async () => {
      const payee = person().key;
      const thief = person().key;
      // Bob's signature on a call that names Alice.
      const forged = (await collectTo(thief, BOB)).replace(BOB_KEY.slice(2), ALICE_KEY.slice(2));
      expect(await arrange(forged)).toMatchObject({ status: 422, body: { error: 'The call is not signed by the key it names' } });
      expect(await arranged()).toBe(false);

      expect((await arrange(await escrowActions.claimSlot(ALICE, net.market, taskId))).status).toBe(422);
      expect((await arrange(await collectTo(net.market.escrow))).status).toBe(422);
      expect((await arrange('not hex')).status).toBe(400);
      // Bob holds no place in the task; Carol took one and handed in nothing.
      expect((await arrange(await collectTo(thief, BOB))).status).toBe(404);
      await net.claim(taskId, CAROL);
      expect(await arrange(await collectTo(thief, CAROL))).toMatchObject({ status: 409, body: { error: expect.stringContaining('no result') } });

      // A forgery cannot take the place of what Alice gave either.
      await arrange(await collectTo(payee));
      expect((await arrange(forged)).status).toBe(422);
      await reviewOver();
      await server.app.sendPayouts();
      expect(await usdc(payee)).toBe(REWARD);
      expect(await usdc(thief)).toBe(0n);
    });

    it('lets the key name another address, which takes the place of the first', async () => {
      const first = person().key;
      const second = person().key;
      await arrange(await collectTo(first));
      await arrange(await collectTo(second));

      await reviewOver();
      await server.app.sendPayouts();

      expect(await usdc(second)).toBe(REWARD);
      expect(await usdc(first)).toBe(0n);
    });

    it('keeps payouts across a restart', async () => {
      const payee = person().key;
      await arrange(await collectTo(payee));
      await server.close();

      const again = await startTestServer(net, { dataDir: server.dataDir });
      expect((await again.get(`/api/tasks/${taskId}`)).body.slots[0].payoutArranged).toBe(true);
      await net.setTime(T0 + 301);
      again.clock.now = T0 + 301;
      await again.app.sendPayouts();

      expect(await usdc(payee)).toBe(REWARD);
    });

    it('tries a payout that failed again later, not at every round', async () => {
      const payee = person().key;
      await arrange(await collectTo(payee));
      await reviewOver();
      server.chain.failNextRelay = true;

      await server.app.sendPayouts();
      await server.app.sendPayouts();
      expect(server.chain.relayed).toHaveLength(1);
      expect(await arranged()).toBe(true);

      server.clock.now += 31;
      await server.app.sendPayouts();
      expect(await usdc(payee)).toBe(REWARD);
      expect(server.chain.relayed).toHaveLength(2);
    });

    it('sends payouts only while the hour has room for them', async () => {
      const thrifty = await startTestServer(net, { limits: { ...TEST_LIMITS, relayCallsPerHour: 1 } });
      const other = await post(net, protocol());
      // The hour's one call goes to a claim.
      expect((await thrifty.post('/api/relay', { data: await escrowActions.claimSlot(BOB, net.market, other.taskId) })).status).toBe(200);
      expect((await thrifty.post('/api/payouts', { data: await collectTo(person().key) })).status).toBe(200);

      await net.setTime(T0 + 301);
      thrifty.clock.now = T0 + 301;
      await thrifty.app.sendPayouts();

      expect(thrifty.chain.relayed).toHaveLength(1);
      expect((await thrifty.get(`/api/tasks/${taskId}`)).body.slots[0].payoutArranged).toBe(true);
    });
  });

  describe('sending calls for users', () => {
    /** A call the contract refuses: a claim on a task that does not exist. */
    const doomed = (i: number) => escrowActions.claimSlot(ALICE, net.market, i.toString(16).padStart(64, '9'));

    it('sends a call its user signed, pays the fee, and returns the transaction', async () => {
      const task = await post(net, protocol());
      const data = await escrowActions.claimSlot(ALICE, net.market, task.taskId);

      const sent = await server.post('/api/relay', { data });

      expect(sent.status).toBe(200);
      expect(sent.body.txHash).toMatch(/^0x[0-9a-f]{64}$/);
      expect(server.chain.relayed).toEqual([data]);
      expect((await server.chain.readState()).escrow.slots).toMatchObject([{ taskId: task.taskId, executor: ALICE_KEY }]);
    });

    it('answers a call once its own copy shows it, though it reads the chain blocks behind and seldom', async () => {
      // As on Base: the copy stays two blocks behind the head, and the next
      // scheduled look is an hour away.
      const behind = await startTestServer(net, {
        network: { ...net.anvil.network, confirmations: 2 },
        limits: { ...TEST_LIMITS, chainReadSpacingMs: 1000 },
      });
      const mine = () => net.anvil.client.request({ method: 'anvil_mine' as never, params: ['0x1', '0x0'] as never });
      const task = await post(net, protocol());
      await mine();
      await mine();
      expect((await behind.get(`/api/tasks/${task.taskId}`)).body.slots).toEqual([]);

      // Blocks keep coming while the call is out, as on a live chain.
      const blocks = setInterval(() => void mine(), 200);
      try {
        const sent = await behind.post('/api/relay', { data: await escrowActions.claimSlot(ALICE, net.market, task.taskId) });
        expect(sent.status).toBe(200);
      } finally {
        clearInterval(blocks);
      }

      // A known task is not looked up on chain again: what shows here is the copy as the answer left it.
      const reads = behind.chain.reads;
      expect((await behind.get(`/api/tasks/${task.taskId}`)).body.slots).toMatchObject([{ executor: ALICE_KEY, status: 'claimed' }]);
      expect(behind.chain.reads).toBe(reads);
    });

    it('catches up with a block of its own call within a look or two of the block coming in', async () => {
      const behind = await startTestServer(net, {
        network: { ...net.anvil.network, confirmations: 2 },
        limits: { ...TEST_LIMITS, chainReadSpacingMs: 1000 },
      });
      const mine = () => net.anvil.client.request({ method: 'anvil_mine' as never, params: ['0x1', '0x0'] as never });
      // A block three ahead of the head, which the copy holds once two more have followed it: a second away.
      const block = Number(await net.anvil.client.getBlockNumber()) + 3;
      const blocks = setInterval(() => void mine(), 200);
      const reads = behind.chain.reads;
      const started = Date.now();
      try {
        await behind.app.catchUpTo(block);
      } finally {
        clearInterval(blocks);
      }

      expect((await behind.chain.readState()).block).toBeGreaterThanOrEqual(block);
      // Paced by the spacing between looks, not by the scheduled look an hour away.
      expect(Date.now() - started).toBeLessThan(3500);
      expect(behind.chain.reads - reads).toBeLessThanOrEqual(4);
    });

    it('lets requests that come while a look runs wait for it', async () => {
      const paced = await startTestServer(net, { limits: { ...TEST_LIMITS, lookOnRequestSeconds: 30 } });
      const task = await post(net, protocol());
      paced.clock.now += 31;
      const reads = paced.chain.reads;

      const answers = await Promise.all([1, 2, 3].map(() => paced.get(`/api/tasks/${task.taskId}`)));

      expect(answers.map((answer) => answer.status)).toEqual([200, 200, 200]);
      expect(paced.chain.reads).toBe(reads + 1);
    });

    it('does not look at the chain for every request while looks fail', async () => {
      const paced = await startTestServer(net, { limits: { ...TEST_LIMITS, lookOnRequestSeconds: 30 } });
      paced.clock.now += 31;
      paced.chain.unreadable = true;
      const reads = paced.chain.reads;

      // Answered from the copy: the task is not in it, and the failed look is the server's own trouble.
      for (let i = 0; i < 5; i++) expect((await paced.get(`/api/tasks/${'ab'.repeat(32)}`)).status).toBe(404);
      expect(paced.chain.reads).toBe(reads + 1);

      paced.clock.now += 31;
      expect((await paced.get(`/api/tasks/${'ab'.repeat(32)}`)).status).toBe(404);
      expect(paced.chain.reads).toBe(reads + 2);
    });

    it('looks at the chain for a task it does not know only when its copy is older than half a minute', async () => {
      const paced = await startTestServer(net, { limits: { ...TEST_LIMITS, lookOnRequestSeconds: 30 } });
      const reads = paced.chain.reads;
      for (let i = 0; i < 5; i++) expect((await paced.get(`/api/tasks/${'ab'.repeat(32)}`)).status).toBe(404);
      expect(paced.chain.reads).toBe(reads);

      const task = await post(net, protocol());
      paced.clock.now += 31;
      expect((await paced.get(`/api/tasks/${task.taskId}`)).status).toBe(200);
      expect(paced.chain.reads).toBe(reads + 1);
    });

    it('refuses what is not a call, a call to anything but its escrow, and one the contract refuses', async () => {
      expect((await server.post('/api/relay', { data: 'not hex' })).status).toBe(400);
      expect((await server.post('/api/relay', {})).status).toBe(400);
      expect((await server.post('/api/relay', { data: `0x${'ab'.repeat(5000)}` })).status).toBe(413);
      expect(await server.post('/api/relay', { data: registryCalls.withdraw().data })).toMatchObject({
        status: 422,
        body: { error: 'The server sends calls to its escrow contract only' },
      });
      expect(await server.post('/api/relay', { data: await doomed(1) })).toMatchObject({
        status: 422,
        body: { error: 'The contract refuses this call: Unknown task' },
      });
    });

    it('sends no call without a signature: nobody acts as the server through it', async () => {
      // Unsigned, a call counts as the sender's own; the sender here is the server.
      const task = await post(net, protocol());
      const asServer = encodeFunctionData({
        abi: escrowAbi,
        functionName: 'claimSlot',
        args: [`0x${task.taskId}`, server.serverKey as `0x${string}`, '0x'],
      });

      expect(await server.post('/api/relay', { data: asServer })).toMatchObject({
        status: 422,
        body: { error: 'The server sends only calls signed by the key they belong to' },
      });
      expect((await server.chain.readState()).escrow.slots).toEqual([]);
    });

    it('leaves a contract wallet to send its own calls', async () => {
      const task = await post(net, protocol());
      // The escrow contract stands in for a wallet with code: whatever signature it brings, it decides in its own code.
      const fromContract = encodeFunctionData({
        abi: escrowAbi,
        functionName: 'claimSlot',
        args: [`0x${task.taskId}`, net.market.escrow as `0x${string}`, `0x${'11'.repeat(65)}`],
      });

      expect(await server.post('/api/relay', { data: fromContract })).toMatchObject({
        status: 422,
        body: { error: 'The server sends calls of plain keys only; a contract wallet sends its own' },
      });
    });

    it('looks again for code at the key once the call has waited its turn', async () => {
      const task = await post(net, protocol(), { slots: 2 });
      const rpc = (method: string, params: unknown[]) => net.anvil.client.request({ method, params } as never);
      await rpc('evm_setAutomine', [false]);
      try {
        // The first call holds the only wallet until a block is made.
        const first = server.chain.relay(await escrowActions.claimSlot(ALICE, net.market, task.taskId));
        await expect.poll(() => server.chain.busy).toBe(1);
        const second = server.chain.relay(await escrowActions.claimSlot(BOB, net.market, task.taskId));
        await expect.poll(() => server.chain.busy).toBe(2);
        // Looked at and found plain, the key takes on code (EIP-7702) while its call waits.
        await rpc('anvil_setCode', [BOB.address, '0x00']);
        await rpc('evm_mine', []);

        await first;
        await expect(second).rejects.toMatchObject({ status: 422, message: 'The server sends calls of plain keys only; a contract wallet sends its own' });
      } finally {
        await rpc('evm_setAutomine', [true]);
      }
    });

    it('sends only so many calls in an hour, counting only those it sent', async () => {
      const thrifty = await startTestServer(net, { limits: { ...TEST_LIMITS, relayCallsPerHour: 1 } });
      const task = await post(net, protocol(), { slots: 2 });

      // Refused before it was sent: it costs nothing, and counts for nothing.
      expect((await thrifty.post('/api/relay', { data: await doomed(1) })).status).toBe(422);
      expect((await thrifty.post('/api/relay', { data: await escrowActions.claimSlot(ALICE, net.market, task.taskId) })).status).toBe(200);
      const over = await thrifty.post('/api/relay', { data: await escrowActions.claimSlot(BOB, net.market, task.taskId) });

      expect(over.status).toBe(503);
      expect(over.body.error).toMatch(/as many calls as it pays for in an hour/);
      expect(Number(over.headers.get('retry-after'))).toBeGreaterThan(3000);
      // Not counted as seen: the same call can come back once the hour has room.
      expect(thrifty.chain.relayed).toHaveLength(2);
    });

    it('turns away a call it has seen before', async () => {
      const task = await post(net, protocol());
      const data = await escrowActions.claimSlot(ALICE, net.market, task.taskId);
      await server.post('/api/relay', { data });

      const again = await server.post('/api/relay', { data });

      expect(again.status).toBe(409);
      expect(server.chain.relayed).toEqual([data]);
    });

    it('takes a call again when the first try failed before anything was sent', async () => {
      const task = await post(net, protocol());
      const data = await escrowActions.claimSlot(ALICE, net.market, task.taskId);
      server.chain.failNextRelay = true;

      expect((await server.post('/api/relay', { data })).status).toBe(500);
      const again = await server.post('/api/relay', { data });

      expect(again.status).toBe(200);
      expect(server.chain.relayed).toEqual([data, data]);
    });

    it('limits how often one client is served', async () => {
      const statuses: number[] = [];
      for (let i = 0; i < 4; i++) statuses.push((await server.post('/api/relay', { data: await doomed(i) })).status);
      const last = await server.post('/api/relay', { data: await doomed(9) });

      expect(statuses).toEqual([422, 422, 422, 429]);
      expect(Number(last.headers.get('retry-after'))).toBeGreaterThan(0);
    });

    it('tells clients apart by the address its proxy reports, not by what a client claims', async () => {
      const proxied = await startTestServer(net, { trustProxy: true });
      const send = async (i: number) => {
        const response = await fetch(`${proxied.url}/api/relay`, {
          method: 'POST',
          // A proxy appends the address it saw; everything before it is the client's own text.
          headers: { 'content-type': 'application/json', 'x-forwarded-for': `10.0.0.${i}, 203.0.113.7` },
          body: JSON.stringify({ data: await doomed(i) }),
        });
        return response.status;
      };

      expect([await send(1), await send(2), await send(3), await send(4)]).toEqual([422, 422, 422, 429]);
    });

    it('counts the addresses of one IPv6 /64 as one client', async () => {
      const proxied = await startTestServer(net, { trustProxy: true });
      const send = async (i: number, from: string) => {
        const response = await fetch(`${proxied.url}/api/relay`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-forwarded-for': from },
          body: JSON.stringify({ data: await doomed(i) }),
        });
        return response.status;
      };

      const one = [1, 2, 3, 4].map((i) => `2001:db8:1:2::${i}`);
      expect([await send(1, one[0]!), await send(2, one[1]!), await send(3, one[2]!), await send(4, one[3]!)]).toEqual([422, 422, 422, 429]);
      expect(await send(5, '2001:db8:1:3::1')).toBe(422);
    });

    it('tells its operator where a request comes from and what it is counted as', async () => {
      const proxied = await startTestServer(net, { trustProxy: true });
      const asked = async (url: string, headers: Record<string, string>) =>
        (await fetch(`${url}/api/operator/address`, { headers: { authorization: `Bearer ${OPERATOR_TOKEN}`, ...headers } })).json();

      const direct = await asked(server.url, { 'x-forwarded-for': '203.0.113.7' });
      expect(direct.countedAs).toBe('127.0.0.1');
      expect(direct.address).toMatch(/^(::ffff:)?127\.0\.0\.1$/);
      expect(await asked(proxied.url, { 'x-forwarded-for': '10.0.0.1, 203.0.113.7' })).toEqual({ address: '203.0.113.7', countedAs: '203.0.113.7' });
      expect(await asked(proxied.url, { 'x-forwarded-for': '2001:db8:1:2::77' })).toEqual({ address: '2001:db8:1:2::77', countedAs: '2001:db8:1:2::/64' });
      expect((await server.get('/api/operator/address')).status).toBe(401);
    });

    it('sends the calls of different users at once, from the server wallet and the relay wallets it tops up', async () => {
      const owner = await net.wallet();
      const said: string[] = [];
      const chain = await net.chainFor(owner.key, { relayWallets: 3, log: (line) => said.push(line) });
      const relays = [2, 3].map((i) => accountOf(relayWalletKey(owner.key, i)).address.toLowerCase());
      // Opening the chain sends nothing: the wallets get ready when the server is about to serve.
      for (const address of relays) expect(await net.anvil.client.getBalance({ address: address as Hex })).toBe(0n);
      await chain.prepare();
      for (const address of relays) expect(await net.anvil.client.getBalance({ address: address as Hex })).toBeGreaterThan(0n);
      expect(said.filter((line) => line.startsWith('topped up relay wallet'))).toHaveLength(2);

      const people = [ALICE, BOB, person()];
      const tasks: { taskId: string }[] = [];
      for (let i = 0; i < people.length; i++) tasks.push(await post(net, protocol()));
      const calls = await Promise.all(people.map((who, i) => escrowActions.claimSlot(who, net.market, tasks[i]!.taskId)));
      const hashes = (await Promise.all(calls.map((data) => chain.relay(data)))).map((sent) => sent.hash);

      const senders = await Promise.all(hashes.map(async (hash) => (await net.anvil.client.getTransaction({ hash: hash as Hex })).from.toLowerCase()));
      expect(new Set(senders)).toEqual(new Set([owner.address, ...relays]));
      expect((await chain.readState()).escrow.slots.filter((slot) => tasks.some((task) => task.taskId === slot.taskId))).toHaveLength(3);
    });

    it('does not send a call signed by one of its relay wallets', async () => {
      const owner = await net.wallet();
      const chain = await net.chainFor(owner.key, { relayWallets: 2 });
      const task = await post(net, protocol());
      const data = await escrowActions.claimSlot(accountOf(relayWalletKey(owner.key, 2)), net.market, task.taskId);

      await expect(chain.relay(data)).rejects.toThrow('The server does not send calls of its own keys for others');
    });

    it('hands out test USDC where there is a faucet', async () => {
      const dry = await startTestServer(net, { faucet: false });

      const given = await server.post('/api/faucet', { address: ALICE_KEY });

      expect(given.body).toMatchObject({ amount: '100000000' });
      expect(given.body.txHash).toMatch(/^0x[0-9a-f]{64}$/);
      expect(await net.test.usdcBalance(ALICE_KEY)).toBe(100_000_000n);
      expect((await server.post('/api/faucet', { address: 'not an address' })).status).toBe(400);
      expect((await dry.post('/api/faucet', { address: ALICE_KEY })).status).toBe(404);
    });
  });

  it('does not look at the chain once per upload when many uploads want a look', async () => {
    const paced = await startTestServer(net, { limits: { ...TEST_LIMITS, chainReadSpacingMs: 100 } });
    const before = paced.chain.reads;

    const answers = await Promise.all(
      Array.from({ length: 20 }, (_, i) => paced.put(String(i).padStart(64, 'a'), new Uint8Array([i]))),
    );

    expect(answers.every((answer) => answer.status === 404)).toBe(true);
    expect(paced.chain.reads - before).toBeLessThanOrEqual(3);
  });

  it('survives a request line that is not a path', async () => {
    const { request } = await import('node:http');
    const send = (path: string) =>
      new Promise<number>((resolve, reject) => {
        const req = request(server.url, { path, method: 'GET' }, (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        });
        req.on('error', reject);
        req.end();
      });

    expect([await send('//'), await send('//x:y'), await send('http://a:b/')]).toEqual([400, 400, 400]);
    expect((await server.get('/api/config')).status).toBe(200);
  });

  it('takes a page size that is not a whole number', async () => {
    expect((await server.get('/api/tasks?limit=1.5')).status).toBe(200);
    expect((await server.get('/api/tasks?limit=many')).status).toBe(200);
  });

  it('answers unknown paths and wrong methods with JSON errors', async () => {
    expect(await server.get('/api/nothing')).toMatchObject({ status: 404, body: { error: 'Nothing at /api/nothing' } });
    expect((await server.post('/api/config')).status).toBe(405);
    expect((await server.get('/api/tasks/not-an-id')).status).toBe(404);
    expect((await server.get('/api/blobs/xyz')).status).toBe(400);
  });
});
