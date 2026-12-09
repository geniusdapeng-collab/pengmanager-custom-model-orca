import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import test from 'node:test';

const root = path.resolve(import.meta.dirname, '..');

test('an empty verified character library requires an explicit person or an explicit no-person scene', () => {
  const code = `
    import assert from 'node:assert/strict';
    import { readVideoLibrary, resolveVideoCharacters } from './engines/video-edit/packages/video-studio/src/video-library.ts';
    const options = { bundleRoot: './engines/video-edit/bundles' };
    const library = readVideoLibrary('characters', options);
    assert.equal(library.defaultModel, null);
    assert.deepEqual(library.characters, []);
    assert.equal(library.productionAuthorityGranted, false);
    assert.equal(library.paidCalls, 0);
    assert.throws(() => resolveVideoCharacters({ intent: '拍摄一段口播' }, options), /未配置内置角色/);
    assert.throws(() => resolveVideoCharacters({ intent: '用1号模特作为主角' }, options), /未找到明确指定/);
    const scene = resolveVideoCharacters({ intent: '全片无人，只拍产品' }, options);
    assert.equal(scene.mode, 'none');
    const custom = resolveVideoCharacters({ intent: '拍摄演讲片段', metadata: {
      characters: [{ id: 'synthetic-host', name: '合成角色', description: '灰色西装配黑色眼镜的虚构角色。' }],
    } }, options);
    assert.equal(custom.mode, 'custom');
    assert.equal(custom.characters[0].id, 'synthetic-host');
    assert.deepEqual(custom.archives, []);
    assert.equal(custom.productionAuthorityGranted, false);
    assert.equal(custom.paidCalls, 0);
  `;
  assert.doesNotThrow(() => execFileSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', code], {
    cwd: root, encoding: 'utf8', timeout: 20_000, env: { PATH: process.env.PATH },
  }));
});
