// To be imported before anything that opens a connection (src/db.ts reads the address when it is loaded): the server's
// connections in this process get a name of their own. A test that looks at who waits in the database can then leave out
// everybody else: with another run on the same database, a test counted their waits as its own, and ended one of them.
import { resolveDbConfig } from '../../src/db-config.ts';

/** `application_name` of the connections with the rights of a user (appUserPrisma). */
export const OWN_CONNECTIONS = `jotbury_test_${process.pid}`;

const url = new URL(resolveDbConfig(process.env).appUrl!);
url.searchParams.set('application_name', OWN_CONNECTIONS);
process.env.APP_DATABASE_URL = url.href;
