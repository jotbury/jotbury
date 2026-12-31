import { buildApp } from './app.ts';
import { closeAllCollabRooms } from './collab/index.ts';
import { closeDatabasePools } from './db.ts';
import { resolveListenHost } from './listen-host.ts';
import { removeLeftovers } from './notion-import/jobs.ts';
import { createShutdown } from './shutdown.ts';

// Thin server entrypoint. The app itself is built by buildApp() (shared with tests
// via inject()); this just binds a port. Config comes from the environment:
//   PORT   (default 3000), HOST (default 127.0.0.1).
const port = Number(process.env.PORT ?? 3000);
const host = resolveListenHost(process.env);

removeLeftovers();

const app = buildApp();

app
  .listen({ port, host })
  .then((address) => {
    console.log(`jotbury api listening on ${address}`);
  })
  .catch((err) => {
    app.log.error(err);
    process.exit(1);
  });

// Graceful shutdown on SIGINT/SIGTERM: the HTTP server, then the open live-editing rooms, then every database pool.
const shutdown = createShutdown({
  closeApp: () => app.close(),
  saveRooms: () => closeAllCollabRooms(5_000), // less than saveRoomsMs, so that it can still name the pages it leaves
  closePools: closeDatabasePools,
  exit: (code) => process.exit(code),
});
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => void shutdown(signal));
}
