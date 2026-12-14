// A client for an effectors server's HTTP API. Works in a browser and in Node.
//
// `download` checks what the server sends against the hash it was asked for.
// The other answers are the server's word: a caller who must not take it on
// trust reads the chain itself and downloads each document by its hash.

import type {
  DocumentCheck,
  ExecutorSlots,
  ServerInfo,
  ServerList,
  Standing,
  TaskDetail,
  TaskPage,
  Verdict,
} from './api.js';
import { sha256Hex } from './bytes.js';
import { encodeDocument, encodeValue, type AnyDocument } from './documents.js';

/** The server answered with an error. `status` is the HTTP status. */
export class ServerError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export type TaskQuery = {
  /** Category code. */
  category?: number;
  /** Only tasks with a slot that can still be claimed. */
  open?: boolean;
  /** Tasks of one customer key, whatever their verdict. */
  customer?: string;
  /** With `customer`: only tasks with this verdict. */
  verdict?: Verdict;
  limit?: number;
  /** The `next` value of the previous page. */
  before?: string;
};

type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

export class ServerClient {
  private readonly base: string;

  /**
   * `baseUrl` is where the server answers, for example "http://localhost:3001"
   * or "" for the server a page was loaded from.
   */
  constructor(
    baseUrl: string,
    private readonly fetcher: Fetch = (input, init) => fetch(input, init),
  ) {
    this.base = baseUrl.replace(/\/+$/, '');
  }

  private async send(path: string, init?: RequestInit): Promise<Response> {
    let response: Response;
    try {
      response = await this.fetcher(`${this.base}${path}`, init);
    } catch (error) {
      throw new ServerError(0, `The server at ${this.base || 'this address'} cannot be reached: ${String(error)}`);
    }
    if (response.ok) return response;
    let message = `The server answered HTTP ${response.status}`;
    try {
      const body = (await response.json()) as { error?: unknown };
      if (typeof body.error === 'string') message = body.error;
    } catch {
      // Not JSON: keep the status line.
    }
    throw new ServerError(response.status, message);
  }

  private async json<T>(path: string, init?: RequestInit): Promise<T> {
    return (await (await this.send(path, init)).json()) as T;
  }

  private post<T>(path: string, body: unknown): Promise<T> {
    return this.json<T>(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  }

  info(): Promise<ServerInfo> {
    return this.json('/api/config');
  }

  tasks(query: TaskQuery = {}): Promise<TaskPage> {
    const params = new URLSearchParams();
    if (query.category !== undefined) params.set('category', String(query.category));
    if (query.open) params.set('phase', 'open');
    if (query.customer !== undefined) params.set('customer', query.customer);
    if (query.verdict !== undefined) params.set('verdict', query.verdict);
    if (query.limit !== undefined) params.set('limit', String(query.limit));
    if (query.before !== undefined) params.set('before', query.before);
    const search = params.toString();
    return this.json(`/api/tasks${search ? `?${search}` : ''}`);
  }

  /** Null when the server has not seen the task. */
  async task(id: string): Promise<TaskDetail | null> {
    try {
      return await this.json(`/api/tasks/${id}`);
    } catch (error) {
      if (error instanceof ServerError && error.status === 404) return null;
      throw error;
    }
  }

  standing(key: string): Promise<Standing> {
    return this.json(`/api/keys/${key}`);
  }

  /** The slots a key holds as an executor, with their tasks, whatever the server's verdict on them. */
  slots(executor: string): Promise<ExecutorSlots> {
    return this.json(`/api/keys/${executor}/slots`);
  }

  servers(): Promise<ServerList> {
    return this.json('/api/servers');
  }

  /**
   * Asks the server whether it would accept a document, without storing it.
   * The hash in the answer is the one to record on chain.
   */
  checkDocument(document: unknown): Promise<DocumentCheck> {
    return this.json('/api/documents/check', {
      method: 'POST',
      body: encodeValue(document) as Uint8Array<ArrayBuffer>,
    });
  }

  /**
   * Gives the server the bytes for a hash that the chain, or a stored
   * document, already points at. Returns false when the server had them.
   */
  async upload(hash: string, bytes: Uint8Array | Blob): Promise<boolean> {
    const answer = await this.json<{ stored: boolean }>(`/api/blobs/${hash}`, {
      method: 'PUT',
      body: bytes as Uint8Array<ArrayBuffer> | Blob,
    });
    return answer.stored;
  }

  /** Uploads a document under its own hash and returns the hash. */
  async uploadDocument(document: AnyDocument): Promise<string> {
    const bytes = encodeDocument(document);
    const hash = await sha256Hex(bytes);
    await this.upload(hash, bytes);
    return hash;
  }

  /** The bytes behind a hash. Throws when what the server sent does not hash to it. */
  async download(hash: string): Promise<Uint8Array> {
    const response = await this.send(`/api/blobs/${hash}`);
    const bytes = new Uint8Array(await response.arrayBuffer());
    if ((await sha256Hex(bytes)) !== hash) {
      throw new ServerError(502, `The server sent bytes that do not hash to ${hash}`);
    }
    return bytes;
  }

  /**
   * Asks the server to send a call that carries the user's signature, paying
   * its fee. Returns the hash of the transaction once the chain has applied it.
   */
  async relay(data: string): Promise<string> {
    return (await this.post<{ txHash: string }>('/api/relay', { data })).txHash;
  }

  /**
   * Gives the server an executor's signed `collectPayout` call to keep and send
   * once review is over, if the result is not rejected, paying its fee. It
   * takes one call for each handed-in result, and a later one replaces the
   * one before. Nothing goes on the chain now.
   */
  async arrangePayout(data: string): Promise<void> {
    await this.post<{ arranged: true }>('/api/payouts', { data });
  }

  /** Local network only: asks the server for test USDC. */
  faucet(address: string): Promise<{ txHash: string; amount: string }> {
    return this.post('/api/faucet', { address });
  }
}
