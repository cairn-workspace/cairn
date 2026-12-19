import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);
const DAY = 24 * 60 * 60 * 1000;

export function overlaps({ ownFiles, landedSubjects, heads, now = Date.now() }) {
  const own = new Set(ownFiles);
  return heads
    .filter(({ date }) => now - Date.parse(date) < DAY)
    .filter(({ subjects }) => subjects.some((subject) => !landedSubjects.has(subject)))
    .map(({ ref, sha, files }) => ({ ref, sha, files: files.filter((file) => own.has(file)) }))
    .filter(({ files }) => files.length > 0);
}

export function committedDatesQuery(shas) {
  const aliases = shas
    .filter((sha) => /^[0-9a-f]{40}$/.test(sha))
    .map((sha, index) => `h${index}: object(oid: "${sha}") { ... on Commit { committedDate } }`);
  return `query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { ${aliases.join(' ')} } }`;
}

export function freshListed({ listed, dates, now = Date.now() }) {
  return listed.filter(([sha]) => now - Date.parse(dates.get(sha) ?? '1970-01-01T00:00:00Z') < DAY);
}

export function formatOverlap({ ref, sha, files }) {
  const lane = ref.replace(/^refs\/heads\//, '');
  const shown = files.slice(0, 5).join(', ');
  const more = files.length > 5 ? ` and ${files.length - 5} more` : '';
  return `[preflight] heads up: ${lane} (${sha.slice(0, 9)}) also changes ${shown}${more}; whichever lands second rebases onto the other, so check with that lane now`;
}

export async function laneOverlaps({ repo, cwd, ownRef, ownSha, ownFiles }) {
  const git = async (args) => (await run('git', args, { cwd, maxBuffer: 16 * 1024 * 1024 })).stdout;
  const listed = (await git(['ls-remote', 'origin', 'refs/heads/preflight/*']))
    .split('\n')
    .filter(Boolean)
    .map((line) => line.split(/\s+/))
    .filter(([sha, ref]) => sha !== ownSha && ref !== `refs/heads/${ownRef}`);
  const landedSubjects = new Set(
    (await git(['log', '-500', '--format=%s', 'origin/main'])).split('\n'),
  );
  const validShas = listed.map(([sha]) => sha).filter((sha) => /^[0-9a-f]{40}$/.test(sha));
  const [owner, name] = repo.split('/');
  const { stdout: datesJson } = await run(
    'gh',
    [
      'api',
      'graphql',
      '-f',
      `query=${committedDatesQuery(validShas)}`,
      '-f',
      `owner=${owner}`,
      '-f',
      `name=${name}`,
    ],
    { cwd, maxBuffer: 16 * 1024 * 1024, timeout: 20_000 },
  );
  const found = JSON.parse(datesJson)?.data?.repository ?? {};
  const dates = new Map(validShas.map((sha, index) => [sha, found[`h${index}`]?.committedDate]));
  const heads = await Promise.all(
    freshListed({ listed, dates }).map(async ([sha, ref]) => {
      const { stdout } = await run(
        'gh',
        [
          'api',
          '--cache',
          '10m',
          `repos/${repo}/compare/main...${sha}`,
          '--jq',
          '{files: [.files[].filename], subjects: [.commits[].commit.message | split("\\n")[0]], date: (.commits[-1].commit.committer.date // "1970-01-01T00:00:00Z")}',
        ],
        { cwd, maxBuffer: 16 * 1024 * 1024, timeout: 20_000 },
      );
      return { ref, sha, ...JSON.parse(stdout) };
    }),
  );
  return overlaps({ ownFiles, landedSubjects, heads });
}
