// The effectors server this site was served by. In development Vite forwards
// /api to the server from packages/server.

import { ServerClient } from '@effectors/protocol';

export const server = new ServerClient('');
