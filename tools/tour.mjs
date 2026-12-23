// npm run tour: lê o estado da MAW no GitHub, classifica as paradas do World Tour e grava src/data/tour.json.
// Só aqui o site fala com a rede (gh já autenticado) e com o Claude CLI (textos das paradas novas).
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { compareVersions } from './lib/publish.mjs';
import { mergePlatforms, pageShowsDownload } from './lib/release-check.mjs';
import { adoptMawRelease, classifyStops, mergeTexts, rememberTexts, snapshotProblems, updateVersions } from './lib/tour.mjs';
import { buildPrompt, parseTexts, versionText } from './lib/tour-texts.mjs';
import { collectMainWork } from './lib/tour-github.mjs';

const REPO = 'WaynerMoraes12/MAW';
const SITE = 'WaynerMoraes12/Site-oficial-MAW';
const OUT = 'src/data/tour.json';
const readJson = (path) => (existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : null);
const gh = (...args) => execFileSync('gh', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
const ghJson = (...args) => JSON.parse(gh(...args));

// No Windows o npm instala o Claude Code como claude.cmd, que o Node não roda sem shell: usa o claude.exe dele.
let bin;
function claudeBin() {
  bin ??= findClaude();
  return bin;
}
function findClaude() {
  if (process.env.CLAUDE_BIN) return process.env.CLAUDE_BIN;
  if (process.platform !== 'win32') return 'claude';
  const where = (name) => {
    try {
      return execFileSync('where', [name], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).split(/\r?\n/)[0].trim();
    } catch {
      return '';
    }
  };
  const exe = where('claude.exe');
  if (exe) return exe;
  const shim = where('claude.cmd');
  const bundled = shim && join(dirname(shim), 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe');
  return bundled && existsSync(bundled) ? bundled : 'claude';
}

function writeTexts(source) {
  const cli = claudeBin();
  let lastError;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const out = execFileSync(cli, ['-p', '--tools', '', '--no-session-persistence'], {
        input: buildPrompt(source),
        encoding: 'utf8',
        timeout: 180_000,
      });
      return parseTexts(out);
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError;
}

// Último release da MAW: o da esteira de lá (windows-release.yml, no repositório privado) ou o que o Build Windows
// deste repositório publicou do código-fonte, o de versão maior. O release.json dele vira o do site e a versão do
// site acompanha. Sem release ainda (ou sem acesso), fica o release.json que já está aqui.
function latestMawRelease() {
  try {
    const quiet = { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 16 * 1024 * 1024 };
    const latest = (repo) => {
      try {
        return { repo, tag: execFileSync('gh', ['release', 'view', '-R', repo, '--json', 'tagName', '--jq', '.tagName'], quiet).trim() };
      } catch {
        return null;
      }
    };
    const newest = [latest(REPO), latest(SITE)].filter((r) => r?.tag).reduce((a, b) => (a && compareVersions(a.tag, b.tag) >= 0 ? a : b), null);
    if (!newest) return null;
    const json = JSON.parse(execFileSync('gh', ['release', 'download', newest.tag, '-R', newest.repo, '-p', 'release.json', '-O', '-'], quiet));
    return pageShowsDownload(json, { version: json.version }) ? json : null;
  } catch {
    return null;
  }
}

const writeJsonIfChanged = (path, value) => {
  const text = `${JSON.stringify(value, null, 2)}\n`;
  if (!existsSync(path) || readFileSync(path, 'utf8').replace(/\r\n/g, '\n') !== text) writeFileSync(path, text);
};

// O site só adota a versão quando a cópia pública dela existe (npm run publish-release): senão o deploy não
// acharia o instalador e o download que já funciona sumiria do ar. Junta os pacotes de macOS, Linux e o
// código-fonte que o release público já tiver (platforms.json).
async function withPublicCopy(json) {
  const base = `${readJson('src/data/site.json').releaseBaseUrl}/v${json.version}`;
  try {
    const head = await fetch(`${base}/${json.file}`, { headers: { Range: 'bytes=0-0' }, redirect: 'follow' });
    if (!head.ok) return null;
    const platforms = await fetch(`${base}/platforms.json`, { redirect: 'follow' });
    return mergePlatforms(json, platforms.ok ? await platforms.json() : undefined);
  } catch {
    return null;
  }
}

let release = readJson('src/data/release.json');
const latest = latestMawRelease();
const mawRelease = latest && (await withPublicCopy(latest));
if (latest && !mawRelease) console.log(`release da MAW ${latest.version} ainda sem cópia pública: rode npm run publish-release (o site fica na versão atual)`);
if (mawRelease) {
  release = mawRelease;
  writeJsonIfChanged('src/data/release.json', mawRelease);
  writeJsonIfChanged('src/data/site.json', adoptMawRelease(readJson('src/data/site.json'), mawRelease));
  console.log(`release da MAW: ${mawRelease.version}`);
}
const previous = readJson(OUT);

const versions = updateVersions(previous?.versions, release);
const commitDate = (sha) => (sha ? gh('api', `repos/${REPO}/commits/${sha}`, '--jq', '.commit.committer.date').trim() : '');
const installerCommit = release?.mawCommit ?? previous?.installerCommit ?? null;
// o que entrou na main até o commit do último release já está num instalador; antes da estreia, é da 1.0
const installedUntil = commitDate(installerCommit);
const debutCommit = versions.length ? versions[0].mawCommit : installerCommit;
const debutUntil = commitDate(debutCommit);

const prs = ghJson(
  'pr', 'list', '-R', REPO, '--state', 'all', '--limit', '1000',
  '--json', 'number,title,body,headRefName,baseRefName,state,mergedAt,mergeCommit,createdAt,updatedAt',
);
const openIssues = ghJson('issue', 'list', '-R', REPO, '--state', 'open', '--label', 'roadmap', '--limit', '200', '--json', 'number,title,body,createdAt,labels')
  .map((i) => ({ ...i, labels: i.labels.map((l) => l.name) }));
const mainWork = collectMainWork({ api: (path) => ghJson('api', path), repo: REPO, installerCommit, debutCommit, prs });
for (const warning of mainWork.warnings) console.warn(warning);
const issues = [...new Map([...openIssues, ...mainWork.issues].map((i) => [i.number, i])).values()];
// branches de recurso e os criados a partir de uma issue ("73-plugin-vst3"): quanto trabalho têm fora da main
const branches = gh('api', '--paginate', `repos/${REPO}/branches?per_page=100`, '--jq', '.[].name')
  .split(/\r?\n/)
  .map((n) => n.trim())
  .filter((n) => n.startsWith('feature/') || /^\d+-/.test(n))
  .map((name) => {
    const c = ghJson('api', `repos/${REPO}/compare/main...${name}`, '--jq', '{ahead: .ahead_by, at: .commits[-1].commit.committer.date, message: .commits[-1].commit.message}');
    return { name, ahead: c.ahead ?? 0, lastCommitAt: c.at ?? '', lastMessage: (c.message ?? '').split('\n')[0] };
  });

const stops = mergeTexts(classifyStops({ versions, prs, branches, issues, commits: mainWork.commits, installedUntil, debutUntil, installerCommit, debutCommit }), previous);
const fresh = stops.filter((s) => !s.text);
for (const stop of fresh) {
  try {
    stop.text = stop.source.kind === 'version' ? versionText(stop.source.version) : writeTexts(stop.source);
    console.log(`texto novo  ${stop.id}: ${stop.text.en}`);
  } catch (err) {
    console.error(`sem texto   ${stop.id}: ${err.message.split('\n')[0]}`);
  }
}

const cleanStops = stops.map(({ source, ...s }) => s);
// texts guarda tudo que já foi escrito, para uma parada que sai do tour e volta não perder o texto (nem a edição à mão)
const snapshot = { installerCommit, versions, stops: cleanStops, texts: rememberTexts(previous, cleanStops) };
writeFileSync(OUT, `${JSON.stringify(snapshot, null, 2)}\n`);

const count = (status) => snapshot.stops.filter((s) => s.status === status).length;
console.log(`World Tour: ${count('live')} na estrada, ${count('reh')} ensaiando, ${count('next')} anunciado(s) → ${OUT}`);
const problems = snapshotProblems(snapshot, release);
for (const p of problems) console.error(p);
if (problems.length) process.exitCode = 1;
