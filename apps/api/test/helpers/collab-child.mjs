// Loaded into the child server of a collab test (--import): mints live-editing tickets on request over IPC and, when
// asked, ends the suspension that repeated bad frames have earned the account on that page, so that a test can open
// thousands of connections without the ticket route's rate limit (both have tests of their own).
import { banUserFromCollab, createCollabTicket } from '../../src/collab/tickets.ts';

process.on('message', (m) => {
  if (m?.ask !== 'ticket') return;
  if (m.unsuspend) banUserFromCollab(m.pageId, m.userId, -1);
  process.send({ id: m.id, ticket: createCollabTicket(m.userId, m.pageId, m.credentialVersion).ticket });
});
// The channel must not keep the server alive once it has been told to stop.
process.channel?.unref();
