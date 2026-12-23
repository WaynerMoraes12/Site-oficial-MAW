import { describe, expect, it } from 'vitest';
import { PRIVATE_PATHS, archivePathspec, compareVersions, nextPatch, publicFiles, releaseNotes, sourcePlan, sourceZipName } from '../../tools/lib/publish.mjs';

describe('the public copy of a MAW release', () => {
  it('keeps the TCC, the deliverables and the internal plans out of the source zip', () => {
    for (const p of ['entregas', 'docs/TCC.md', 'docs/TCC-artigo.md', 'docs/figuras', 'docs/superpowers']) {
      expect(PRIVATE_PATHS).toContain(p);
    }
    const spec = archivePathspec();
    expect(spec[0]).toBe('.');
    for (const p of PRIVATE_PATHS) expect(spec).toContain(`:(exclude)${p}`);
  });

  it('names the source zip after the version', () => {
    expect(sourceZipName('1.0.7')).toBe('MAW-1.0.7-source.zip');
  });

  it('publishes every file of the private release, plus the source zip and the platforms index', () => {
    const files = publicFiles('1.0.7', ['MAW-Setup-1.0.7.exe', 'release.json', 'MAW-FFmpeg-7.1.1-source.zip']);
    expect(files).toEqual(['MAW-Setup-1.0.7.exe', 'release.json', 'MAW-FFmpeg-7.1.1-source.zip', 'MAW-1.0.7-source.zip', 'platforms.json']);
  });

  it('writes release notes that point to the license and to every source', () => {
    const notes = releaseNotes('1.0.7');
    expect(notes).toContain('GNU GPL v3');
    expect(notes).toContain('MAW-1.0.7-source.zip');
    expect(notes).toContain('FFmpeg');
    expect(notes).toContain('PyAV');
    expect(notes).toContain('waynermoraes12.github.io/Site-oficial-MAW');
    expect(notes).not.toMatch(/areaincrivel/);
  });
});

// a esteira da MAW parada: o rascunho com o código-fonte da main e o Build Windows daqui
describe('a release built here from the published source', () => {
  const published = { version: '1.0.27', commit: 'a'.repeat(40) };
  const head = 'b'.repeat(40);

  it('orders versions by number, not by text', () => {
    expect(compareVersions('1.0.10', '1.0.9')).toBe(1);
    expect(compareVersions('v1.0.27', '1.0.27')).toBe(0);
    expect(compareVersions('1.0.27', null)).toBe(1);
    expect(compareVersions(null, 'v1.0.1')).toBe(-1);
    expect(nextPatch('v1.0.27')).toBe('1.0.28');
  });

  it('opens the next patch after the newest of the release here and the MAW tag', () => {
    expect(sourcePlan({ draft: null, published, head, tag: 'v1.0.27', run: null })).toEqual({ action: 'create', version: '1.0.28' });
    expect(sourcePlan({ draft: null, published, head, tag: 'v1.0.30', run: null })).toEqual({ action: 'create', version: '1.0.31' });
  });

  it('does nothing when the release here already is the head of main', () => {
    expect(sourcePlan({ draft: null, published: { ...published, commit: head }, head, tag: 'v1.0.27', run: null }).action).toBe('none');
  });

  it('never changes a draft while its build is running, even with new commits', () => {
    const draft = { version: '1.0.28', commit: 'c'.repeat(40) };
    expect(sourcePlan({ draft, published, head, tag: 'v1.0.27', run: { status: 'in_progress' } }).action).toBe('wait');
    expect(sourcePlan({ draft, published, head, tag: 'v1.0.27', run: { status: 'queued' } }).action).toBe('wait');
  });

  it('refreshes the open draft with the new head instead of opening another version', () => {
    const draft = { version: '1.0.28', commit: 'c'.repeat(40) };
    expect(sourcePlan({ draft, published, head, tag: 'v1.0.27', run: { status: 'completed', conclusion: 'failure' } })).toEqual({ action: 'refresh', version: '1.0.28' });
  });

  it('builds a draft that was never built, and repeats a failed build only when asked', () => {
    const draft = { version: '1.0.28', commit: head };
    const failed = { status: 'completed', conclusion: 'failure' };
    expect(sourcePlan({ draft, published, head, tag: 'v1.0.27', run: null }).action).toBe('build');
    expect(sourcePlan({ draft, published, head, tag: 'v1.0.27', run: failed })).toEqual({ action: 'failed', version: '1.0.28', conclusion: 'failure' });
    expect(sourcePlan({ draft, published, head, tag: 'v1.0.27', run: failed, rebuild: true }).action).toBe('build');
  });
});
