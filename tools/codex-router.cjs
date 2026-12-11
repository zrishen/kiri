#!/usr/bin/env node
const path = require('node:path');
const { startCodexRouter } = require('../dist/core/codex/router');

const root = process.argv[2] ? path.resolve(process.argv[2]) : process.cwd();
const logPath = path.join(root, 'logs', 'codex-router.log');

startCodexRouter({ root, logPath })
  .then((handle) => {
    console.log(`Codex router listening on 127.0.0.1:${handle.port}`);
    const shutdown = () => {
      handle.close().then(() => process.exit(0));
    };
    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);
  })
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
