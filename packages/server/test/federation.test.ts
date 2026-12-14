import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MAX_DOCUMENT_BYTES, PHOTO_FILE_ID, hashDocument, registryCalls, sha256Hex, utf8, withoutMetadata, type ServerList } from '@effectors/protocol';
import { ANVIL_KEYS, TEST_JPEG, withPhoneMetadata } from '@effectors/protocol/testing';
import { OPERATOR_TOKEN, T0, TEST_LIMITS, person, photoEntries, protocol, result, startTestNet, startTestServer, stopServers, type TestNet, type TestServer } from './support.js';

const CUSTOMER = person();
const ALICE = person();
const ALICE_KEY = ALICE.key;
const LOG = utf8('t_s,v_mV\n0,3210\n86400,2840\n');
/** A file longer than any document can be. */
const BIG = new Uint8Array(MAX_DOCUMENT_BYTES + 1000).fill(0x2a);

// Two servers of one market. The customer and the executor talk to the first;
// the second learns everything from the chain and from the first.
describe('two servers of one market', () => {
  let net: TestNet;
  let north: TestServer;
  let south: TestServer;
  let taskId: string;

  const round = async (server: TestServer) => {
    await server.app.refresh();
    return server.app.fetchMissing();
  };

  beforeEach(async () => {
    net = await startTestNet();
    north = await startTestServer(net, {}, undefined, ANVIL_KEYS[1]);
    south = await startTestServer(net, {}, north.clock, ANVIL_KEYS[2]);
    await north.chain.send(registryCalls.announce(`${north.url}/`));
    await south.chain.send(registryCalls.announce(`${south.url}/`));

    taskId = await net.post(CUSTOMER, await hashDocument(protocol()));
    await north.putDocument(protocol());
  });

  afterEach(stopServers);

  it('list each other', async () => {
    await north.app.refresh();

    const { servers } = (await north.get('/api/servers')).body;

    expect(servers).toHaveLength(2);
    expect(servers.find((s: { self: boolean }) => s.self)).toMatchObject({ key: north.serverKey, url: `${north.url}/` });
  });

  it('share a protocol document: the second server fetches it and lists the task', async () => {
    expect((await south.get('/api/tasks')).body.tasks).toEqual([]);

    expect(await round(south)).toBe(1);

    expect((await south.get('/api/tasks')).body.tasks).toMatchObject([{ id: taskId, title: protocol().title }]);
    expect((await south.get(`/api/tasks/${taskId}`)).body.protocol).toMatchObject({ state: 'public', document: protocol() });
  });

  it('share a result and its files, but only once it is no longer sealed', async () => {
    const logHash = await sha256Hex(LOG);
    const photo = withPhoneMetadata(TEST_JPEG);
    const photoHash = await sha256Hex(withoutMetadata(photo));
    const manifest = result(taskId, ALICE_KEY, {
      files: [
        { name: 'log.csv', sha256: logHash, size: LOG.length, mediaType: 'text/csv', answers: 'log' },
        { name: 'bench.jpg', sha256: photoHash, size: withoutMetadata(photo).length, mediaType: 'image/jpeg', answers: PHOTO_FILE_ID },
        ...photoEntries().slice(1),
      ],
    });
    const manifestHash = await hashDocument(manifest);
    await net.claim(taskId, ALICE);
    await net.submit(taskId, ALICE, manifestHash);
    await north.putDocument(manifest);
    await north.put(logHash, LOG);
    await north.put(photoHash, photo);
    await round(south);

    // Sealed: the first server does not hand the result over, and the second does not ask.
    expect((await north.bytes(manifestHash)).status).toBe(403);
    expect(await round(south)).toBe(0);
    expect((await south.bytes(manifestHash)).status).toBe(404);

    north.clock.now = T0 + 200;
    await net.setTime(T0 + 200);
    await north.app.refresh();
    expect(await round(south)).toBe(1); // the manifest
    expect(await round(south)).toBe(2); // the files the first server has

    expect((await south.bytes(logHash)).bytes).toEqual(LOG);
    expect((await south.bytes(photoHash)).bytes).toEqual(withoutMetadata(photo));
    const slot = (await south.get(`/api/tasks/${taskId}`)).body.slots[0];
    expect(slot.result).toMatchObject({ state: 'public', document: manifest });
  });

  it('do not pass on what one of them took down', async () => {
    await north.post(`/api/operator/tasks/${taskId}/hide`, { reason: 'other', publish: false }, 'operator-token-for-tests-only');

    expect(await round(south)).toBe(0);
    expect((await south.get(`/api/tasks/${taskId}`)).body.task.verdict).toBe('pending');
  });

  it('wait before asking again for what nobody had', async () => {
    const second = protocol({ title: 'Second task' });
    await net.post(CUSTOMER, await hashDocument(second), { slots: 1 });
    // Nobody has the second document yet: the first round gets only the first one.
    expect(await round(south)).toBe(1);

    // It arrives at the first server a second later, but the second server has just asked.
    north.clock.now = T0 + 1;
    await north.putDocument(second);
    expect(await round(south)).toBe(0);

    north.clock.now = T0 + 15;
    expect(await round(south)).toBe(1);
  });

  it('get past a server that answers and then hangs up', async () => {
    // A server that promises the document and drops the connection half way.
    const broken = createServer((_request, response) => {
      response.writeHead(200, { 'content-length': '5000' });
      response.write('{"schema":');
      setTimeout(() => response.destroy(), 20);
    });
    await new Promise<void>((resolve) => broken.listen(0, '127.0.0.1', resolve));
    const { port } = broken.address() as AddressInfo;
    // Servers are asked in a random order, a few at once: whichever comes first, the first server gives it.
    await net.announce(await net.wallet(), `http://127.0.0.1:${port}/`);

    try {
      expect(await round(south)).toBe(1);
      expect((await south.get('/api/tasks')).body.tasks).toMatchObject([{ id: taskId }]);
    } finally {
      broken.closeAllConnections();
      await new Promise((resolve) => broken.close(resolve));
    }
  });

  describe('when the chain points at a listed file over the size of a document', () => {
    let bigHash: string;
    let id: string;
    /** The hashes each test peer was asked for. */
    let asked: string[];
    let stubs: (() => Promise<void>)[];

    /** Another server of the market, run by the test on this machine, that answers as `answer` says. */
    const peer = async (answer: (hash: string, response: ServerResponse) => void) => {
      const stub = createServer((request, response) => {
        const hash = request.url?.split('/').pop() ?? '';
        asked.push(hash);
        answer(hash, response);
      });
      await new Promise<void>((resolve) => stub.listen(0, '127.0.0.1', resolve));
      stubs.push(async () => {
        stub.closeAllConnections();
        await new Promise((resolve) => stub.close(resolve));
      });
      const { port } = stub.address() as AddressInfo;
      const wallet = await net.wallet();
      await net.announce(wallet, `http://127.0.0.1:${port}/`);
      return wallet;
    };
    const notHere = (_hash: string, response: ServerResponse) => void response.writeHead(404).end();
    /** Points the chain at `hash` as a document: the reason the customer gives for rejecting the task's result. */
    const rejectWith = async (hash: string) => {
      const executor = person();
      await net.claim(id, executor);
      await net.submit(id, executor, await sha256Hex(utf8('a result nobody looks at')));
      await net.reject(id, CUSTOMER, executor.address, hash);
    };

    beforeEach(async () => {
      asked = [];
      stubs = [];
      bigHash = await sha256Hex(BIG);
      const withFile = protocol({
        title: 'A task with a large attachment',
        attachments: [{ name: 'data.bin', sha256: bigHash, size: BIG.length, mediaType: 'application/octet-stream' }],
      });
      id = await net.post(CUSTOMER, await hashDocument(withFile), { slots: 1 });
      await north.putDocument(withFile);
    });

    afterEach(async () => {
      await Promise.all(stubs.map((close) => close()));
    });

    it('copy the file all the same, and then stop asking for a document there', async () => {
      expect((await north.put(bigHash, BIG)).status).toBe(201);
      await peer(notHere);
      // Anyone can put any hash on chain as a document: here, as the reason for a rejection.
      await rejectWith(bigHash);

      expect(await round(south)).toBe(2); // the two protocols
      expect(await round(south)).toBe(1); // the file
      expect((await south.bytes(bigHash)).bytes).toEqual(BIG);

      // The bytes kept under the hash are too long to be a document: nobody is asked for one.
      const before = asked.length;
      expect(await round(south)).toBe(0);
      expect(asked.length).toBe(before);
    });

    it('asks nobody for the note of a flag from a server it does not trust', async () => {
      const stranger = await peer(notHere);
      const note = await sha256Hex(utf8('a note about a task, from a server nobody trusts'));
      await net.flag(stranger, id, 6, note);

      await round(south);
      await round(south);

      expect(asked.length).toBeGreaterThan(0);
      expect(asked).not.toContain(note);
    });

    it('copy the file from a server that does not say how long it is', async () => {
      const wallet = await peer((hash, response) => {
        if (hash !== bigHash) return notHere(hash, response);
        response.writeHead(200);
        // Two writes: the bytes come in chunks, with no length announced.
        response.write(BIG.subarray(0, MAX_DOCUMENT_BYTES));
        response.end(BIG.subarray(MAX_DOCUMENT_BYTES));
      });
      await rejectWith(bigHash);

      await round(south);
      await round(south);
      expect((await south.bytes(bigHash)).bytes).toEqual(BIG);
    });

    it('turn it away before reading any of it, where it is not kept', async () => {
      const unlisted = await sha256Hex(utf8('a hash no document lists'));
      await round(south);
      // The second server keeps no file of the task.
      await south.post(`/api/operator/tasks/${id}/hide`, { reason: 'other', publish: false }, OPERATOR_TOKEN);
      // A server that says how long the bytes are, and never sends them.
      await peer((_hash, response) => {
        response.writeHead(200, { 'content-length': String(BIG.length) });
        response.flushHeaders();
      });
      // Flags of its own, the only ones besides those of servers it trusts that a server keeps.
      await south.chain.send(registryCalls.flagTask(id, 9, bigHash));
      await south.chain.send(registryCalls.flagTask(taskId, 9, unlisted));

      const started = Date.now();
      expect(await round(south)).toBe(0);
      expect(asked).toEqual(expect.arrayContaining([bigHash, unlisted]));
      // Refused on the length announced, not after waiting 15 s for bytes that never come.
      expect(Date.now() - started).toBeLessThan(5_000);
      // Nothing is settled about either hash: no bytes were checked against it.
      expect((await south.get(`/api/operator/tasks/${id}`, OPERATOR_TOKEN)).body.flags[0].note).toEqual({ hash: bigHash, state: 'missing' });
      expect((await south.get(`/api/tasks/${taskId}`)).body.flags[0].note).toEqual({ hash: unlisted, state: 'missing' });
    });
  });

  describe('when anyone adds servers that answer badly', () => {
    /** How often each base of the stub was asked, by its number. */
    let asks: Map<number, number>;
    let stub: ReturnType<typeof createServer> | null;

    /**
     * Announces `count` servers at one stub, each under a base of its own, as
     * one host can be for any number of registry entries. Each answers as
     * `answer` says. Their keys are lower than the first server's, so a
     * server that asked in the order of keys would ask them all first.
     */
    const junk = async (count: number, answer: (response: ServerResponse) => void) => {
      stub = createServer((request, response) => {
        const base = Number(request.url?.split('/')[1]);
        asks.set(base, (asks.get(base) ?? 0) + 1);
        answer(response);
      });
      await new Promise<void>((resolve) => stub!.listen(0, '127.0.0.1', resolve));
      const { port } = stub.address() as AddressInfo;
      for (let n = 0; n < count; n++) {
        let wallet = await net.wallet();
        while (wallet.address.toLowerCase() > north.serverKey) wallet = await net.wallet();
        await net.announce(wallet, `http://127.0.0.1:${port}/${n}/`);
      }
    };
    /** Answers that it has the bytes, and never sends them. */
    const silent = (response: ServerResponse) => {
      response.writeHead(200);
      response.flushHeaders();
    };
    /** Answers at once that it has the bytes, and sends one every 100 ms, never all. */
    const trickling = (response: ServerResponse) => {
      response.writeHead(200);
      response.flushHeaders();
      const timer = setInterval(() => response.write('{'), 100);
      response.on('close', () => clearInterval(timer));
    };
    const quick = { ...TEST_LIMITS, peerIdleMs: 300, peerHashMs: 2_000 };

    beforeEach(() => {
      asks = new Map();
      stub = null;
    });

    afterEach(async () => {
      if (stub === null) return;
      stub.closeAllConnections();
      await new Promise((resolve) => stub!.close(resolve));
    });

    it('get past servers that answer and then say nothing, within the time for one hash', async () => {
      await junk(8, silent);
      const patient = await startTestServer(net, { limits: quick }, north.clock, ANVIL_KEYS[3]);

      const started = Date.now();
      expect(await round(patient)).toBe(1);
      // Four at a time, each cut off after 300 ms of silence: the first server is asked within three turns.
      expect(Date.now() - started).toBeLessThan(quick.peerHashMs);
    });

    it('ask a server they trust first, however many servers trickle', async () => {
      await junk(8, trickling);
      const trusting = await startTestServer(net, { limits: quick, trustedServers: [north.serverKey] }, north.clock, ANVIL_KEYS[3]);

      const started = Date.now();
      expect(await round(trusting)).toBe(1);
      // The trickling ones are cut off as soon as the trusted server has given it.
      expect(Date.now() - started).toBeLessThan(1_000);
    });

    it('give up on a hash when its time is up, however many servers trickle', async () => {
      await junk(12, trickling);
      const patient = await startTestServer(net, { limits: quick }, north.clock, ANVIL_KEYS[3]);

      const started = Date.now();
      // Some turns pick the first server early enough, some do not.
      expect(await round(patient)).toBeLessThanOrEqual(1);
      expect(Date.now() - started).toBeLessThan(quick.peerHashMs + 1_000);
    });

    it('ask only a few of them in one round, each once', async () => {
      await junk(40, (response) => void response.writeHead(404).end());
      const patient = await startTestServer(net, { limits: quick }, north.clock, ANVIL_KEYS[3]);
      // Nobody has this one, so every server picked is asked for it.
      await net.post(CUSTOMER, await sha256Hex(utf8('a protocol nobody has')));

      await round(patient);
      const asked = [...asks.values()];
      // 24 picked at random out of 41, the first server among them or not; two hashes each.
      expect(asked.length).toBeLessThanOrEqual(24);
      expect(asked.every((times) => times <= 2)).toBe(true);
    });

    it('take new hashes before those nobody had last time', async () => {
      await junk(1, (response) => void response.writeHead(404).end());
      for (let n = 0; n < 25; n++) await net.post(CUSTOMER, await sha256Hex(utf8(`a protocol nobody has, ${n}`)));
      // The first round asks for the document the first server has and 19 of those nobody has.
      expect(await round(south)).toBe(1);

      north.clock.now = T0 + 1;
      const fresh = protocol({ title: 'A newer task' });
      const freshId = await net.post(CUSTOMER, await hashDocument(fresh));
      await north.putDocument(fresh);
      north.clock.now = T0 + 60;
      // Twenty hashes are due again, and the new one has never been asked for: it goes first.
      expect(await round(south)).toBe(1);
      expect((await south.get(`/api/tasks/${freshId}`)).body.protocol).toMatchObject({ state: 'public' });
    });
  });

  describe('listing', () => {
    it('give themselves and the servers they trust, and a few others picked at random', async () => {
      const trusted = await net.wallet();
      await net.announce(trusted, 'https://trusted.example/');
      const trusting = await startTestServer(net, { trustedServers: [trusted.address.toLowerCase()] }, north.clock, ANVIL_KEYS[3]);
      await trusting.chain.send(registryCalls.announce('https://trusting.example/'));
      for (let n = 0; n < 30; n++) await net.announce(await net.wallet(), `https://other-${n}.example/`);
      await net.announce(await net.wallet(), 'not an address');
      await trusting.app.refresh();

      const { servers, total } = (await trusting.get('/api/servers')).body as ServerList;

      expect(total).toBe(35); // the two of this market, the trusted one, this one, 30 others and one that is no address
      expect(servers.slice(0, 2)).toEqual([
        { key: trusting.serverKey, url: 'https://trusting.example/', self: true, trusted: true },
        { key: trusted.address.toLowerCase(), url: 'https://trusted.example/', self: false, trusted: true },
      ]);
      expect(servers.length).toBeLessThanOrEqual(2 + 24);
      expect(servers.slice(2).every((server) => !server.trusted && !server.self)).toBe(true);
      // The same answer until the server reads the chain again.
      expect((await trusting.get('/api/servers')).body).toEqual({ servers, total });
    });
  });

  it('refuse to fetch from a private address unless the operator allows it', async () => {
    const strict = await startTestServer(net, { allowPrivatePeers: false }, north.clock, ANVIL_KEYS[3]);

    expect(await round(strict)).toBe(0);
    expect((await strict.get(`/api/tasks/${taskId}`)).body.task.verdict).toBe('pending');
  });
});
