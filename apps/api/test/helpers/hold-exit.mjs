// Preloaded (node --import) into the server that server-shutdown.test.ts starts. process.exit tells the test it was
// called and with which code, then waits for the test's go-ahead, so the test can look at the database connections of a
// server that has finished its shutdown but whose process still exists. (Once the process is gone they are gone too,
// whether or not it closed them.)
const exit = process.exit.bind(process);
process.exit = (code) => {
  process.once('message', () => exit(code));
  process.send({ exitCode: code });
};
