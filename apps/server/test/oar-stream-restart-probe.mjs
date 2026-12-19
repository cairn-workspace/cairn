import { readFileSync, writeFileSync } from 'node:fs';
import { openDbWithHandle } from '../src/db/client.js';
import { seed } from '../src/db/seed.js';
import { OarStreamStore } from '../src/services/oar/oar-stream-store.js';

const [mode, dbPath, streamsDir, statePath, resultPath] = process.argv.slice(2);
if (!mode || !dbPath || !streamsDir || !statePath || !resultPath) {
  throw new Error('usage: oar-stream-restart-probe.mjs <write|restart> <db> <streams> <state> <result>');
}

function frame(oarSeq, text) {
  return { oarSeq, at: oarSeq + 1, kind: 'assistant', payload: { text } };
}

if (mode === 'write') {
  const opened = openDbWithHandle(dbPath);
  const teamId = seed(opened.db).team.id;
  const store = new OarStreamStore({ db: opened.db, streamsDir, now: () => 1000 });
  const session = await store.createSession({ teamId, kind: 'worker', runtime: 'antigravity' });
  const batch = {
    sessionId: session.id,
    runEpoch: 1,
    records: [frame(0, 'first'), frame(1, 'second')],
  };
  await store.append(batch);
  writeFileSync(statePath, JSON.stringify({ batch }), 'utf8');
  setInterval(() => {}, 1000);
} else if (mode === 'restart') {
  const { batch } = JSON.parse(readFileSync(statePath, 'utf8'));
  const opened = openDbWithHandle(dbPath);
  const store = new OarStreamStore({ db: opened.db, streamsDir, now: () => 1000 });
  const replay = await store.append(batch);
  const continuation = await store.append({
    sessionId: batch.sessionId,
    runEpoch: 1,
    records: [frame(2, 'third')],
  });
  const read = await store.read({ sessionId: batch.sessionId, viewKind: 'worker', afterSeq: 0, limit: 10 });
  writeFileSync(
    resultPath,
    JSON.stringify({
      replay,
      continuation,
      records: read.records.map((record) => [record.oarSeq, record.globalSeq]),
    }),
    'utf8',
  );
  opened.close();
} else {
  throw new Error(`unknown mode ${mode}`);
}
