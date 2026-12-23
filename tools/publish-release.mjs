// npm run publish-release [X.Y.Z] [--rebuild]: publica nos releases deste repositório (público) a versão nova da MAW
// (repositório privado) — é o que deixa o botão de download do site e o atualizador da MAW funcionarem.
// Roda neste PC: o gh daqui lê a MAW, e nada disso precisa de token novo nem de minutos pagos do GitHub.
//
// 1. Release da esteira da MAW mais novo que o último daqui (ou a versão pedida): copia o release inteiro, com o
//    código-fonte daquela versão. Retoma de onde parou (rede lenta) e só publica com tudo conferido.
// 2. Sem isso (a esteira da MAW está parada): a main da MAW com commits depois do último
//    release daqui vira o rascunho da versão seguinte, só com o código-fonte e o platforms.json, e o Build Windows
//    deste repositório compila, testa, monta o instalador e publica. --rebuild dispara de novo um build que falhou.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, createReadStream, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { archivePathspec, compareVersions, parseVersion, publicFiles, releaseNotes, sourcePlan, sourceZipName } from './lib/publish.mjs';

const MAW = 'WaynerMoraes12/MAW';
const SITE = 'WaynerMoraes12/Site-oficial-MAW';
const MAW_CLONE = process.env.MAW_REPO ?? 'C:/Users/User/MAW';

const run = (cmd, args, opts = {}) => execFileSync(cmd, args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, ...opts });
const gh = (...args) => run('gh', args);
const quiet = (...args) => {
  try {
    return run('gh', args, { stdio: ['ignore', 'pipe', 'ignore'] });
  } catch {
    return null;
  }
};
const git = (...args) => run('git', ['-C', MAW_CLONE, ...args]).trim();
const log = (msg) => console.log(`${new Date().toISOString().slice(11, 19)} ${msg}`);
const sha256 = (file) =>
  new Promise((resolve, reject) => {
    const h = createHash('sha256');
    createReadStream(file).on('data', (d) => h.update(d)).on('end', () => resolve(h.digest('hex'))).on('error', reject);
  });
const latestTag = (repo) => quiet('release', 'view', '-R', repo, '--json', 'tagName', '--jq', '.tagName')?.trim() || null;

// Download em trechos de 8 MB pela API (o gh autentica; o Range segue no redirecionamento para o armazenamento do
// GitHub): numa rede lenta e instável, um download de 500 MB de uma vez cai no meio (PROTOCOL_ERROR) e o gh release
// download não retoma. Aqui cada trecho que chega fica no disco, e a próxima tentativa continua dali.
const CHUNK = 8 * 1024 * 1024;
const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
function downloadResumable(asset, local) {
  let have = existsSync(local) ? statSync(local).size : 0;
  if (have > asset.size) {
    rmSync(local);
    have = 0;
  }
  let failures = 0;
  let reported = have;
  while (have < asset.size) {
    const end = Math.min(have + CHUNK, asset.size) - 1;
    try {
      const part = execFileSync('gh', ['api', '-H', 'Accept: application/octet-stream', '-H', `Range: bytes=${have}-${end}`, asset.apiUrl], {
        maxBuffer: CHUNK + 65536,
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 10 * 60 * 1000,
      });
      if (part.length !== end - have + 1) throw new Error(`trecho veio com ${part.length} bytes em vez de ${end - have + 1}`);
      appendFileSync(local, part);
      have += part.length;
      failures = 0;
      if (have - reported >= 64 * 1024 * 1024 || have === asset.size) {
        log(`  ${asset.name}: ${(have / 1048576).toFixed(0)} de ${(asset.size / 1048576).toFixed(0)} MB`);
        reported = have;
      }
    } catch (err) {
      if (++failures > 8) throw new Error(`${asset.name}: a rede falhou 8 vezes seguidas (${String(err.message).split('\n')[0]})`);
      log(`  ${asset.name}: falha de rede, tento de novo (${failures}/8)`);
      pause(15000 * failures);
    }
  }
}

// o envio para o GitHub não retoma: se a rede cair no meio, manda o arquivo de novo (até 3 vezes)
function uploadWithRetry(tag, local, name) {
  for (let attempt = 1; ; attempt++) {
    try {
      gh('release', 'upload', tag, local, '-R', SITE, '--clobber');
      return;
    } catch (err) {
      if (attempt === 3) throw err;
      log(`  envio de ${name} falhou (${String(err.message).split('\n')[0]}); tentativa ${attempt + 1}/3`);
      pause(30000);
    }
  }
}

// código-fonte de um commit da MAW, sem o que é privado do autor
async function sourceZip(work, version, commit) {
  const zip = join(work, sourceZipName(version));
  rmSync(zip, { force: true });
  run('git', ['-C', MAW_CLONE, 'archive', '--format=zip', `--prefix=MAW-${version}/`, '-o', zip, commit, '--', ...archivePathspec()]);
  return { file: sourceZipName(version), bytes: statSync(zip).size, sha256: await sha256(zip) };
}

async function copyFromPrivate(tag) {
  const version = tag.slice(1);
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error(`versão inválida: ${tag}`);

  const privateAssets = JSON.parse(gh('release', 'view', tag, '-R', MAW, '--json', 'assets')).assets.map((a) => ({ name: a.name, size: a.size, apiUrl: a.apiUrl }));
  const wanted = publicFiles(version, privateAssets.map((a) => a.name));

  // já publicada e completa: nada a fazer
  const existing = quiet('release', 'view', tag, '-R', SITE, '--json', 'isDraft,assets');
  const published = existing ? JSON.parse(existing) : null;
  if (published && !published.isDraft && wanted.every((n) => published.assets.some((a) => a.name === n))) {
    log(`${tag} já está publicado em ${SITE}`);
    return;
  }
  if (published && !published.isDraft) throw new Error(`${tag} existe em ${SITE} sem todos os arquivos: confira à mão (não mexo em release publicado)`);

  // 1. arquivos do release privado (só o que falta ou veio pela metade)
  const work = join(tmpdir(), `maw-publish-${version}`);
  mkdirSync(work, { recursive: true });
  for (const asset of privateAssets) {
    const local = join(work, asset.name);
    if (existsSync(local) && statSync(local).size === asset.size) continue;
    log(`baixando ${asset.name} (${(asset.size / 1048576).toFixed(1)} MB)`);
    downloadResumable(asset, local);
  }

  // confere cada arquivo pelo SHA-256 que o próprio release declara (instalador no release.json; FFmpeg e PyAV nos
  // índices deles). Arquivo diferente é apagado, para a próxima tentativa baixar de novo; nada é publicado.
  const release = JSON.parse(readFileSync(join(work, 'release.json'), 'utf8'));
  if (release.version !== version) throw new Error(`release.json é da ${release.version}, não da ${version}`);
  const expected = [[release.file, release.sha256], ...(release.slices ?? []).map((s) => [s.file, s.sha256])];
  for (const index of ['ffmpeg-artifacts.json', `MAW-${version}-pyav-artifacts.json`]) {
    if (!existsSync(join(work, index))) continue;
    const data = JSON.parse(readFileSync(join(work, index), 'utf8'));
    for (const entry of Object.values(data)) if (entry?.file && entry?.sha256) expected.push([entry.file, entry.sha256]);
  }
  for (const [file, sha] of expected) {
    if ((await sha256(join(work, file))) !== sha) {
      rmSync(join(work, file), { force: true });
      throw new Error(`${file} não bate com o SHA-256 do release: apagado, rode de novo para baixar outra vez`);
    }
  }
  log(`${expected.length} arquivos conferidos pelo SHA-256 (instalador, FFmpeg, PyAV)`);

  // 2. código-fonte da versão
  run('git', ['-C', MAW_CLONE, 'fetch', '--quiet', '--tags', 'origin']);
  const commit = git('rev-parse', `${tag}^{commit}`);
  if (release.mawCommit && release.mawCommit !== commit) throw new Error(`a tag ${tag} (${commit}) não é o commit do instalador (${release.mawCommit})`);
  const source = await sourceZip(work, version, tag);
  writeFileSync(join(work, 'platforms.json'), `${JSON.stringify({ version, commit, source }, null, 2)}\n`);
  writeFileSync(join(work, 'notes.md'), releaseNotes(version));
  log(`código-fonte: ${source.file} (${(source.bytes / 1048576).toFixed(1)} MB)`);

  // 3. rascunho público, envio arquivo a arquivo (retomável), conferência e só então publica
  if (!published) gh('release', 'create', tag, '-R', SITE, '--draft', '--title', `MAW ${version}`, '--notes-file', join(work, 'notes.md'));
  for (const name of wanted) {
    const local = join(work, name);
    const size = statSync(local).size;
    const now = JSON.parse(gh('release', 'view', tag, '-R', SITE, '--json', 'assets')).assets.find((a) => a.name === name);
    if (now && now.size === size) continue;
    log(`enviando ${name} (${(size / 1048576).toFixed(1)} MB)`);
    uploadWithRetry(tag, local, name);
  }
  const draft = JSON.parse(gh('release', 'view', tag, '-R', SITE, '--json', 'isDraft,assets'));
  for (const name of wanted) {
    const up = draft.assets.find((a) => a.name === name);
    if (!up || up.size !== statSync(join(work, name)).size) throw new Error(`${name} não subiu inteiro; o release continua em rascunho`);
  }
  gh('release', 'edit', tag, '-R', SITE, '--draft=false', '--latest');
  log(`${tag} publicado em https://github.com/${SITE}/releases/tag/${tag}`);

  // 4. pede o build de macOS e Linux deste repositório (do código-fonte que acabou de subir)
  if (quiet('workflow', 'run', 'build-mac-linux.yml', '-R', SITE, '-f', `version=${version}`) === null) {
    log('não deu para disparar o build de macOS e Linux: rode Actions > Build macOS e Linux à mão');
  } else log('build de macOS e Linux disparado');
  rmSync(work, { recursive: true, force: true });
}

// platforms.json de um release daqui (rascunho incluído): versão, commit da MAW e código-fonte
function platformsOf(tag) {
  const text = quiet('release', 'download', tag, '-R', SITE, '-p', 'platforms.json', '-O', '-');
  try {
    return text ? JSON.parse(text) : null;
  } catch {
    return null;
  }
}

// último Build Windows de uma versão (o run-name do workflow leva a versão)
function lastWindowsBuild(version) {
  const runs = JSON.parse(quiet('run', 'list', '-R', SITE, '-w', 'build-windows.yml', '-L', '30', '--json', 'displayTitle,status,conclusion') ?? '[]');
  return runs.find((r) => r.displayTitle === `Build Windows ${version}`) ?? null;
}

async function fromSource(rebuild) {
  run('git', ['-C', MAW_CLONE, 'fetch', '--quiet', '--tags', 'origin']);
  const head = git('rev-parse', 'origin/main');
  const tags = git('tag', '--list', 'v*').split('\n').filter((t) => parseVersion(t));
  const tag = tags.reduce((a, b) => (compareVersions(b, a) > 0 ? b : a), null);

  const releases = JSON.parse(gh('release', 'list', '-R', SITE, '--json', 'tagName,isDraft', '--limit', '30'));
  const draftTag = releases.filter((r) => r.isDraft && parseVersion(r.tagName)).map((r) => r.tagName).sort(compareVersions).pop();
  const publishedTag = latestTag(SITE);
  const draft = draftTag ? { version: draftTag.slice(1), commit: platformsOf(draftTag)?.commit ?? null } : null;
  const published = publishedTag ? { version: publishedTag.slice(1), commit: platformsOf(publishedTag)?.commit ?? null } : null;

  // a versão publicada aqui ganha a tag na MAW: as versões seguintes (e a esteira de lá, quando voltar) contam dela
  if (published?.commit && !tags.includes(publishedTag)) {
    git('tag', publishedTag, published.commit);
    git('push', '--quiet', 'origin', `refs/tags/${publishedTag}`);
    log(`tag ${publishedTag} criada na MAW em ${published.commit.slice(0, 7)}`);
  }

  const plan = sourcePlan({ draft, published, head, tag, run: draft ? lastWindowsBuild(draft.version) : null, rebuild });
  const tagName = `v${plan.version}`;
  if (plan.action === 'none') return log(`a main da MAW (${head.slice(0, 7)}) já está publicada em ${tagName}`);
  if (plan.action === 'wait') return log(`o Build Windows da ${tagName} ainda está rodando; o rascunho fica como está`);
  if (plan.action === 'failed') {
    log(`o Build Windows da ${tagName} terminou em ${plan.conclusion}: veja o log em Actions; roda de novo com commit novo na main ou com --rebuild`);
    process.exitCode = 1;
    return;
  }

  if (plan.action === 'create' || plan.action === 'refresh') {
    const work = join(tmpdir(), `maw-source-${plan.version}`);
    mkdirSync(work, { recursive: true });
    const source = await sourceZip(work, plan.version, head);
    writeFileSync(join(work, 'platforms.json'), `${JSON.stringify({ version: plan.version, commit: head, source }, null, 2)}\n`);
    writeFileSync(join(work, 'notes.md'), releaseNotes(plan.version));
    log(`código-fonte da main ${head.slice(0, 7)}: ${source.file} (${(source.bytes / 1048576).toFixed(1)} MB)`);
    if (plan.action === 'create') gh('release', 'create', tagName, '-R', SITE, '--draft', '--title', `MAW ${plan.version}`, '--notes-file', join(work, 'notes.md'));
    for (const name of [source.file, 'platforms.json']) {
      log(`enviando ${name}`);
      uploadWithRetry(tagName, join(work, name), name);
    }
    const now = JSON.parse(gh('release', 'view', tagName, '-R', SITE, '--json', 'isDraft,assets'));
    for (const name of [source.file, 'platforms.json']) {
      const up = now.assets.find((a) => a.name === name);
      if (!up || up.size !== statSync(join(work, name)).size) throw new Error(`${name} não subiu inteiro; rode de novo`);
    }
    rmSync(work, { recursive: true, force: true });
  }

  gh('workflow', 'run', 'build-windows.yml', '-R', SITE, '-f', `version=${plan.version}`);
  log(`${tagName} em rascunho com o código-fonte; Build Windows disparado (Actions > Build Windows)`);
}

const args = process.argv.slice(2);
const asked = args.find((a) => parseVersion(a));
const privateTag = asked ? `v${asked.replace(/^v/, '')}` : latestTag(MAW);
if (asked || (privateTag && compareVersions(privateTag, latestTag(SITE)) > 0)) await copyFromPrivate(privateTag);
else await fromSource(args.includes('--rebuild'));
