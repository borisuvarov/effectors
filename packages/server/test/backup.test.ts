import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { hashDocument, sha256Hex, utf8 } from '@effectors/protocol';
import { prunedEndpoint } from '@effectors/protocol/testing';
import { backUp } from '../src/backup.js';
import { CHAIN_COPY_FILE } from '../src/chain.js';
import { OPERATOR_TOKEN, person, protocol, startTestNet, startTestServer, stopServers } from './support.js';

const made: string[] = [];

afterEach(async () => {
  await stopServers();
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('backup', () => {
  it('keeps the documents, the files and the decisions, and a server starts from it', async () => {
    const net = await startTestNet();
    const server = await startTestServer(net);
    const firmware = utf8('firmware image, version 3');
    const attachment = { name: 'firmware.bin', sha256: await sha256Hex(firmware), size: firmware.length, mediaType: 'application/octet-stream' };
    // The word list holds this one for the operator.
    const document = protocol({ title: 'Resting heart rate of dogs after a walk', attachments: [attachment] });
    const taskId = await net.post(person(), await hashDocument(document));
    await server.app.refresh();
    await server.putDocument(document);
    expect((await server.put(attachment.sha256, firmware)).status).toBe(201);
    await server.post(`/api/operator/tasks/${taskId}/approve`, {}, OPERATOR_TOKEN);

    const target = mkdtempSync(path.join(tmpdir(), 'effectors-backup-test-'));
    made.push(target);
    expect(await backUp(server.dataDir, target)).toMatchObject({ files: 1, copied: 1, copiedBytes: firmware.length });
    expect(await backUp(server.dataDir, target)).toMatchObject({ files: 1, copied: 0 });
    await server.close();

    const restored = await startTestServer(net, { dataDir: target });
    const detail = (await restored.get(`/api/tasks/${taskId}`)).body;

    expect(detail.task.verdict).toBe('listed');
    expect(detail.protocol).toMatchObject({ state: 'public', document });
    expect((await restored.bytes(attachment.sha256)).bytes).toEqual(firmware);
  });

  it('keeps the copy of the market, so a server started from it reads the chain only from where the copy stops', async () => {
    const net = await startTestNet();
    const server = await startTestServer(net);
    const before = await net.post(person(), await hashDocument(protocol({ title: 'A task posted before the backup' })));
    await server.app.refresh();

    const target = mkdtempSync(path.join(tmpdir(), 'effectors-backup-test-'));
    made.push(target);
    expect((await backUp(server.dataDir, target)).chainCopyBytes).toBeGreaterThan(0);
    await server.close();
    const after = await net.post(person(), await hashDocument(protocol({ title: 'A task posted after the backup' })));

    // An endpoint that gives nothing older than the copy, as a free plan of a provider does once the market is old.
    const copy = JSON.parse(readFileSync(path.join(target, CHAIN_COPY_FILE), 'utf8')) as { block: number };
    const endpoint = await prunedEndpoint(net.anvil.network, () => BigInt(copy.block));
    try {
      const restored = await startTestServer(net, { dataDir: target, network: endpoint.network });

      expect((await restored.get(`/api/tasks/${before}`)).body.task).toMatchObject({ id: before });
      expect((await restored.get(`/api/tasks/${after}`)).body.task).toMatchObject({ id: after });
      expect(endpoint.refused).toEqual([]);
      await restored.close();
    } finally {
      await endpoint.close();
    }
  });

  it('will not back up into the data folder, however the path is written', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'effectors-backup-test-'));
    made.push(root);
    const data = path.join(root, 'data');
    mkdirSync(path.join(data, 'files'), { recursive: true });
    writeFileSync(path.join(data, 'server.sqlite'), '');
    symlinkSync(data, path.join(root, 'link'));

    await expect(backUp(data, path.join(root, 'link'))).rejects.toThrow('Put the backup outside the data folder and its files');
    await expect(backUp(data, path.join(root, 'link', 'files', 'x'))).rejects.toThrow('Put the backup outside the data folder and its files');
    expect(readdirSync(path.join(data, 'files'))).toEqual([]);
  });

  it('refuses a folder with no server database', async () => {
    const empty = mkdtempSync(path.join(tmpdir(), 'effectors-backup-test-'));
    made.push(empty);

    await expect(backUp(empty, path.join(empty, 'backup'))).rejects.toThrow(/There is no server database/);
  });
});
