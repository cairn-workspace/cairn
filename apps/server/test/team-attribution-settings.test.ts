import { expect, test } from 'vitest';
import { bootServer, req } from './helpers.js';

test('retired team settings stay absent from the wire and reject writes', async () => {
  const s = bootServer();
  try {
    const listed = (await (await req(s.app, 'GET', '/api/teams')).json()) as Record<
      string,
      unknown
    >[];
    expect(listed).toHaveLength(1);
    for (const record of listed) {
      expect(record).not.toHaveProperty('coAuthorTrailer');
      expect(record).not.toHaveProperty('requestInstructorReview');
      expect(record).not.toHaveProperty('firstPrReportPrompt');
      expect(record).not.toHaveProperty('maxAutonomousMergesPerDay');
      expect(record).not.toHaveProperty('autonomyPaused');
    }
    for (const body of [
      { coAuthorTrailer: false },
      { requestInstructorReview: true },
      { firstPrReportPrompt: { enabled: true } },
      { maxAutonomousMergesPerDay: 3 },
      { autonomyPaused: true },
    ]) {
      expect((await req(s.app, 'PATCH', `/api/teams/${s.team.id}`, body)).status).toBe(400);
    }
  } finally {
    s.dispose();
  }
});
