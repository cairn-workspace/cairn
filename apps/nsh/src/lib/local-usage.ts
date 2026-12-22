import { platform } from "nsh";
import { homedir } from "os";
import { run } from "process";
import type { DailyUsageDay, DailyUsageModel, DailyUsageProject, DailyUsageResponse } from "../api/types";

const SCAN = String.raw`
use strict; use warnings; use Time::Local qw(timegm); use File::Find;
my $home = shift; my $since = time - 372 * 86400; my %sum; my %seen;
sub day { my ($y,$m,$d,$H,$M,$S) = $_[0] =~ /^(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d):(\d\d)/ or return; my @l = localtime(timegm($S,$M,$H,$d,$m-1,$y)); sprintf "%04d-%02d-%02d", $l[5]+1900, $l[4]+1, $l[3]; }
sub logs { my @f; for my $d (grep { -d } @_) { find({ no_chdir => 1, wanted => sub { push @f, $_ if /\.jsonl$/ && (stat $_)[9] >= $since } }, $d) } @f }
sub add { my ($tool,$day,$model,$cwd,@n) = @_; return if !$day || $cwd =~ m{/\.cairn(?:/|$)}; my $k = join "\t", $tool, $day, $model, $cwd; $sum{$k}[$_] += $n[$_] for 0..3; }
my %claude;
for my $f (logs("$home/.claude/projects")) {
  open my $h, "<", $f or next;
  while (<$h>) {
    next unless /"type":"assistant"/; my $at = rindex $_, '"usage":{'; next if $at < 0; my $u = substr $_, $at;
    my ($id) = /"id":"(msg_[^"]+)"/ or next; my ($ts) = /.*"timestamp":"([^"]+)"/ or next; my ($m) = /"model":"([^"<]+)"/ or next; my ($c) = /.*"cwd":"([^"]*)"/;
    my ($i) = $u =~ /"input_tokens":(\d+)/; my ($o) = $u =~ /"output_tokens":(\d+)/; my ($r) = $u =~ /"cache_read_input_tokens":(\d+)/; my ($w) = $u =~ /"cache_creation_input_tokens":(\d+)/;
    $claude{$id} = [$ts, $m, $c // "", $i // 0, $o // 0, $r // 0, $w // 0];
  }
}
for (values %claude) { my ($ts,$m,$c,@n) = @$_; add("claude", day($ts), $m, $c, @n) }
for my $f (logs("$home/.codex/sessions", "$home/.codex/archived_sessions")) {
  open my $h, "<", $f or next; my ($m,$c,$last) = ("codex", "", -1);
  while (<$h>) {
    if (/"type":"(?:session_meta|turn_context)"/) { $c = $1 if /"cwd":"([^"]*)"/; $m = $1 if /"model":"([^"]+)"/; next }
    next unless /"type":"token_count"/; my ($all) = /"total_token_usage":\{[^}]*"total_tokens":(\d+)/ or next; my ($ts) = /"timestamp":"([^"]+)"/ or next;
    next if $all == $last || $seen{"$ts $all"}++; $last = $all;
    my ($u) = /"last_token_usage":\{([^}]*)\}/ or next; my ($i) = $u =~ /"input_tokens":(\d+)/; my ($r) = $u =~ /"cached_input_tokens":(\d+)/; my ($w) = $u =~ /"cache_write_input_tokens":(\d+)/; my ($o) = $u =~ /"output_tokens":(\d+)/;
    $r //= 0; $w //= 0; my $fresh = ($i // 0) - $r - $w; add("codex", day($ts), $m, $c, $fresh > 0 ? $fresh : 0, $o // 0, $r, $w);
  }
}
my $db = "$home/.local/share/opencode/opencode.db";
if (-f $db && open my $q, "-|", "/usr/bin/sqlite3", "-readonly", "-separator", "\t", $db, "select strftime('%Y-%m-%d', m.time_created/1000, 'unixepoch', 'localtime'), json_extract(m.data,'\$.model.id'), s.directory, json_extract(m.data,'\$.tokens.input'), json_extract(m.data,'\$.tokens.output') + ifnull(json_extract(m.data,'\$.tokens.reasoning'),0), json_extract(m.data,'\$.tokens.cache.read'), json_extract(m.data,'\$.tokens.cache.write') from session_message m join session_v2 s on s.id = m.session_id where json_extract(m.data,'\$.tokens.input') is not null") {
  while (<$q>) { chomp; my ($d,$m,$c,@n) = split /\t/, $_, -1; add("opencode", $d, $m || "opencode", $c // "", map { $_ || 0 } @n) }
}
print join("\t", $_, map { $_ // 0 } @{$sum{$_}}[0..3]), "\n" for sort keys %sum;
`;

export interface LocalUsageRow {
  tool: string;
  date: string;
  model: string;
  folder: string;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

export function parseLocalUsage(text: string): LocalUsageRow[] {
  return text.split("\n").flatMap((line) => {
    const [tool, date, model, folder, ...counts] = line.split("\t");
    const [input, output, cacheRead, cacheWrite] = counts.map(Number);
    if (!tool || !date || !model || counts.length !== 4 || counts.some((n) => !Number.isFinite(Number(n)))) return [];
    return [{ tool, date, model, folder: folder ?? "", input, output, cacheRead, cacheWrite }];
  });
}

export async function scanLocalUsage(home: string = homedir()): Promise<LocalUsageRow[]> {
  if (platform.os !== "macos") return [];
  const out = await run("/usr/bin/perl", ["-e", SCAN, home], { timeoutMs: 60_000 });
  if (out.code !== 0) throw new Error(out.stderr.trim().slice(0, 200) || `perl ${out.code}`);
  return parseLocalUsage(out.stdout);
}

export function folderProjectName(folder: string): string {
  if (/com\.raycast/.test(folder)) return "Raycast Agents";
  const parts = folder.split("/").filter(Boolean);
  const nested = parts.find((part) => part.endsWith("-worktrees"));
  if (nested) return nested.slice(0, -"-worktrees".length);
  if (parts.length <= 2 || /[0-9a-f]{16}/.test(parts[parts.length - 1]!)) return "未归属目录";
  return parts[parts.length - 1]!;
}

function modelDisplayName(id: string): string {
  const bare = id.slice(Math.max(id.lastIndexOf("/"), id.lastIndexOf(":")) + 1);
  const words = bare.replace(/(\d)-(?=\d(?:-|$))/g, "$1.").split("-");
  return words.map((w) => (/^gpt$/i.test(w) ? "GPT" : w.charAt(0).toUpperCase() + w.slice(1))).join(" ").replace(/^GPT /, "GPT-");
}

export function mergeLocalUsage(
  cairn: DailyUsageResponse,
  rows: readonly LocalUsageRow[],
  knownProjects: readonly DailyUsageProject[],
): DailyUsageResponse {
  const days = new Map<string, DailyUsageDay>(
    cairn.days.map((d) => [d.date, { ...d, models: { ...d.models }, projects: { ...d.projects } }]),
  );
  const models = new Map<string, DailyUsageModel>((cairn.models ?? []).map((m) => [m.key, m]));
  const projects = new Map<string, DailyUsageProject>((cairn.projects ?? []).map((p) => [p.id, p]));
  const projectIds = new Map([...knownProjects, ...projects.values()].map((p) => [p.name.toLowerCase(), p.id]));
  const usedKeys = new Set([...models.keys(), ...cairn.days.flatMap((d) => Object.keys(d.models ?? {}))]);
  const modelKeyOf = (id: string) =>
    [...usedKeys].find((key) => key === id || key.endsWith(`:${id}`) || key.endsWith(`/${id}`)) ?? id;

  for (const row of rows) {
    const total = row.input + row.output + row.cacheRead + row.cacheWrite;
    if (total <= 0) continue;
    const day: DailyUsageDay = days.get(row.date) ?? {
      date: row.date, coordinator: 0, tasks: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0,
      models: {}, projects: {}, todos: [], cost: null,
    };
    const key = modelKeyOf(row.model);
    if (!models.has(key)) models.set(key, { key, name: modelDisplayName(row.model), provider: "" });
    const name = folderProjectName(row.folder);
    const projectId = projectIds.get(name.toLowerCase()) ?? `folder:${name}`;
    if (!projects.has(projectId)) projects.set(projectId, { id: projectId, name });
    day.outside = (day.outside ?? 0) + total;
    day.input = (day.input ?? 0) + row.input;
    day.output = (day.output ?? 0) + row.output;
    day.cacheRead = (day.cacheRead ?? 0) + row.cacheRead;
    day.cacheWrite = (day.cacheWrite ?? 0) + row.cacheWrite;
    day.models = { ...day.models, [key]: (day.models?.[key] ?? 0) + total };
    day.projects = { ...day.projects, [projectId]: (day.projects?.[projectId] ?? 0) + total };
    days.set(row.date, day);
  }
  return {
    days: [...days.values()].sort((a, b) => a.date.localeCompare(b.date)),
    models: [...models.values()],
    projects: [...projects.values()],
  };
}
