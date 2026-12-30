import { mkdir, writeFile } from 'node:fs/promises';
import { createServer } from 'vite';
import { toJSONSchema } from 'zod';

const vite = await createServer({ configFile: false, optimizeDeps: { noDiscovery: true, include: [] }, server: { middlewareMode: true, watch: null } });
try {
  const { ipcSchemas } = await vite.ssrLoadModule('/src/shared/ipc/index.ts');
  const schemas = Object.fromEntries(Object.entries(ipcSchemas).map(([channel, schema]) => [
    channel,
    toJSONSchema(schema),
  ]));
  await mkdir('src-tauri/schema', { recursive: true });
  await writeFile('src-tauri/schema/ipc.json', JSON.stringify(schemas, null, 2) + '\n');
} finally {
  await vite.close();
}
