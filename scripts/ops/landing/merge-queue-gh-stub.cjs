const fs = require('node:fs');
const { execFileSync } = require('node:child_process');

const readPrs = (file) =>
  fs.existsSync(file)
    ? fs
        .readFileSync(file, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line))
    : [];
const writePrs = (file, prs) =>
  fs.writeFileSync(file, `${prs.map((pr) => JSON.stringify(pr)).join('\n')}\n`);

function handle(args, { prs, bare }) {
  const value = (flag) => args[args.indexOf(flag) + 1];
  if (args[0] === 'pr' && args[1] === 'list') {
    const open = readPrs(prs).filter((pr) => pr.head === value('--head') && !pr.merged);
    console.log(JSON.stringify(open.map((pr) => ({ number: pr.number }))));
    return true;
  }
  if (args[0] === 'pr' && args[1] === 'create') {
    const all = readPrs(prs);
    const number = 100 + all.length;
    all.push({
      number,
      head: value('--head'),
      base: value('--base'),
      title: value('--title'),
      body: value('--body'),
    });
    writePrs(prs, all);
    console.log(`https://github.com/example/repo/pull/${number}`);
    return true;
  }
  if (args[0] === 'pr' && args[1] === 'merge') {
    const all = readPrs(prs);
    const pr = all.find((entry) => entry.number === Number(args[2]));
    if (!process.env.STUB_QUEUE_KICKS && !process.env.STUB_CONFLICT) {
      const git = (...gitArgs) =>
        execFileSync('git', ['--git-dir', bare, ...gitArgs], {
          encoding: 'utf8',
          env: { ...process.env, MERGE_QUEUE_BYPASS: '1' },
        }).trim();
      pr.merged = git('rev-parse', `refs/heads/${pr.head}`);
      git('update-ref', 'refs/heads/main', pr.merged);
      writePrs(prs, all);
    }
    return true;
  }
  if (args[0] === 'api' && args[1] === 'graphql') {
    const number = Number(args.join(' ').match(/number=(\d+)/)[1]);
    const pr = readPrs(prs).find((entry) => entry.number === number);
    console.log(
      JSON.stringify({
        data: {
          repository: {
            pullRequest: {
              state: pr.merged ? 'MERGED' : 'OPEN',
              url: `https://github.com/example/repo/pull/${number}`,
              isInMergeQueue: false,
              autoMergeRequest: process.env.STUB_CONFLICT ? { enabledAt: 'now' } : null,
              mergeable: process.env.STUB_CONFLICT ? 'CONFLICTING' : 'MERGEABLE',
              mergeCommit: pr.merged ? { oid: pr.merged } : null,
            },
          },
        },
      }),
    );
    return true;
  }
  return false;
}

module.exports = { handle };
