import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { loadSharedConfigFiles } from '@smithy/core/config';
import { AwsConfigFile, configFilePath } from '../src/util/aws-config-file';

// A config file with every oddity the SDK accepts.
const FIXTURE = [
  '# Top-of-file comment',
  '; semicolon comment',
  'orphan = key before any section',
  '',
  '[default]',
  'region = eu-west-1 # inline comment',
  'output=json',
  '',
  '  [profile dev]   ; indented header with a comment',
  'region   =   us-east-1',
  's3 =',
  '  max_concurrent_requests = 10',
  '  region = nested-region',
  'cli_pager = less',
  '',
  '[profile "quoted"]',
  'region = ap-southeast-2',
  '',
  '[profile dotted.name]',
  'region = us-west-2',
  'region = us-west-2-duplicate',
  '',
  '[sso-session my-sso]',
  'sso_region = us-east-1',
  'sso_start_url = https://example.awsapps.com/start#/',
  '',
  '[services my-services]',
  's3 =',
  '  endpoint_url = http://localhost:4566',
  '',
  '[profile dev]',
  'mfa_serial = arn:aws:iam::123456789012:mfa/me',
  '',
  '[profile nested-last]',
  's3 =',
  '  addressing_style = path',
  '',
  '# About the next section',
  '[not-a-type thing]',
  'region = ignored-by-sdk',
  '',
].join('\n');

let dir: string;
let file: string;

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'aws-config-test-'));
  file = path.join(dir, 'config');
});

afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

/** What the AWS SDK reads from a config file. */
async function sdkView(text: string) {
  const f = path.join(dir, `sdk-view-${Math.random()}`);
  await fs.writeFile(f, text);
  const { configFile } = await loadSharedConfigFiles({ configFilepath: f, filepath: path.join(dir, 'nope'), ignoreCache: true });
  return configFile;
}

/** Replace exactly one line (which must exist exactly once) in a config text. */
function withLine(text: string, oldLine: string, ...newLines: string[]) {
  const lines = text.split('\n');
  expect(lines.filter(l => l === oldLine)).toHaveLength(1);
  lines.splice(lines.indexOf(oldLine), 1, ...newLines);
  return lines.join('\n');
}

/**
 * Apply an edit to the fixture, then check two things: the output is exactly `expected`
 * (nothing else rewritten), and the SDK's view changed only as `sdkChange` says.
 */
async function expectEdit(edit: (c: AwsConfigFile) => void, expected: string, sdkChange: (cfg: any) => void, input = FIXTURE) {
  const config = AwsConfigFile.parse(input, file);
  edit(config);
  const actual = config.toString();
  expect(actual).toEqual(expected);

  const wanted = await sdkView(input);
  sdkChange(wanted);
  expect(await sdkView(actual)).toEqual(wanted);
}

describe('inspecting', () => {
  test.each(['default', 'dev', 'quoted', 'dotted.name', 'nested-last'])('getProfile matches what the SDK reads for %s (top-level keys)', async (profile) => {
    const sdk = (await sdkView(FIXTURE))[profile]!;
    const topLevel = Object.fromEntries(Object.entries(sdk).filter(([k]) => !k.includes('.')));
    expect(AwsConfigFile.parse(FIXTURE).getProfile(profile)).toEqual(topLevel);
  });

  test('getProfile returns undefined for a missing profile', () => {
    expect(AwsConfigFile.parse(FIXTURE).getProfile('nope')).toBeUndefined();
  });

  test('get returns one setting, as the SDK reads it', () => {
    const config = AwsConfigFile.parse(FIXTURE);
    expect(config.get('default', 'region')).toEqual('eu-west-1');
    expect(config.get('dotted.name', 'region')).toEqual('us-west-2-duplicate');
    expect(config.get('dev', 'mfa_serial')).toEqual('arn:aws:iam::123456789012:mfa/me');
    expect(config.get('dev', 'nope')).toBeUndefined();
    expect(config.get('nope', 'region')).toBeUndefined();
  });

  test('profileNames lists the profiles the SDK sees, once each', async () => {
    const profiles = Object.keys(await sdkView(FIXTURE)).filter(k => !k.includes('sso-session.') && !k.includes('services.'));
    expect(AwsConfigFile.parse(FIXTURE).profileNames().sort()).toEqual(profiles.sort());
    expect(AwsConfigFile.parse('[profile default]\na = b\n').profileNames()).toEqual(['default']);
  });

  test('sees its own changes', () => {
    const config = AwsConfigFile.parse(FIXTURE);
    config.set('new', 'region', 'us-east-1');
    config.deleteProfile('dev');
    expect(config.get('new', 'region')).toEqual('us-east-1');
    expect(config.profileNames()).toEqual(['default', 'quoted', 'dotted.name', 'nested-last', 'new']);
  });
});

describe('set', () => {
  test('setting the same value leaves the file byte-identical', async () => {
    await expectEdit(c => c.set('dev', 'region', 'us-east-1'), FIXTURE, () => {});
  });

  test('keeps an inline comment on the changed line', async () => {
    await expectEdit(
      c => c.set('default', 'region', 'eu-west-2'),
      withLine(FIXTURE, 'region = eu-west-1 # inline comment', 'region = eu-west-2 # inline comment'),
      cfg => { cfg.default.region = 'eu-west-2'; },
    );
  });

  test('keeps the spacing around =', async () => {
    await expectEdit(
      c => c.set('default', 'output', 'text'),
      withLine(FIXTURE, 'output=json', 'output=text'),
      cfg => { cfg.default.output = 'text'; },
    );
  });

  test('changes the top-level key, not the same key inside a sub-section', async () => {
    await expectEdit(
      c => c.set('dev', 'region', 'eu-central-1'),
      withLine(FIXTURE, 'region   =   us-east-1', 'region   =   eu-central-1'),
      cfg => { cfg.dev.region = 'eu-central-1'; },
    );
  });

  test('changes the last copy of a duplicated key, because that is the one the SDK reads', async () => {
    await expectEdit(
      c => c.set('dotted.name', 'region', 'eu-north-1'),
      withLine(FIXTURE, 'region = us-west-2-duplicate', 'region = eu-north-1'),
      cfg => { cfg['dotted.name'].region = 'eu-north-1'; },
    );
  });

  test('works with a quoted profile name', async () => {
    await expectEdit(
      c => c.set('quoted', 'region', 'sa-east-1'),
      withLine(FIXTURE, 'region = ap-southeast-2', 'region = sa-east-1'),
      cfg => { cfg.quoted.region = 'sa-east-1'; },
    );
  });

  test('adds a new key to the last section of a profile that appears twice', async () => {
    await expectEdit(
      c => c.set('dev', 'output', 'yaml'),
      withLine(FIXTURE, 'mfa_serial = arn:aws:iam::123456789012:mfa/me', 'mfa_serial = arn:aws:iam::123456789012:mfa/me', 'output = yaml'),
      cfg => { cfg.dev.output = 'yaml'; },
    );
  });

  test('adds a new key after a nested block without putting it inside the block', async () => {
    await expectEdit(
      c => c.set('nested-last', 'region', 'us-east-2'),
      withLine(FIXTURE, '  addressing_style = path', '  addressing_style = path', 'region = us-east-2'),
      cfg => { cfg['nested-last'].region = 'us-east-2'; },
    );
  });

  test('adds a new key above comments that belong to the next section', async () => {
    const input = '[profile a]\nx = 1\n\n# about b\n[profile b]\ny = 2\n';
    await expectEdit(
      c => c.set('a', 'z', '3'),
      '[profile a]\nx = 1\nz = 3\n\n# about b\n[profile b]\ny = 2\n',
      cfg => { cfg.a.z = '3'; },
      input,
    );
  });

  test('adds a new profile at the end, keeping the trailing newline', async () => {
    await expectEdit(
      c => c.set('new', 'region', 'us-east-1'),
      FIXTURE.replace(/\n$/, '\n\n[profile new]\nregion = us-east-1\n'),
      cfg => { cfg.new = { region: 'us-east-1' }; },
    );
  });

  test('adds [default] (not [profile default]) for the default profile', async () => {
    await expectEdit(
      c => c.set('default', 'region', 'us-east-1'),
      '[profile x]\na = b\n\n[default]\nregion = us-east-1\n',
      cfg => { cfg.default = { region: 'us-east-1' }; },
      '[profile x]\na = b\n',
    );
  });

  test('edits [profile default] when it exists, because the SDK ignores [default] then', async () => {
    await expectEdit(
      c => c.set('default', 'region', 'us-east-2'),
      '[default]\nregion = ignored\n[profile default]\nregion = us-east-2\n',
      cfg => { cfg.default.region = 'us-east-2'; },
      '[default]\nregion = ignored\n[profile default]\nregion = used\n',
    );
  });

  test('does not touch keys before the first section', async () => {
    await expectEdit(
      c => c.set('default', 'orphan', 'new'),
      withLine(FIXTURE, 'output=json', 'output=json', 'orphan = new'),
      cfg => { cfg.default.orphan = 'new'; },
    );
  });

  test('keeps CRLF line endings', async () => {
    const crlf = FIXTURE.replace(/\n/g, '\r\n');
    await expectEdit(
      c => c.set('default', 'output', 'text'),
      crlf.replace('output=json', 'output=text'),
      cfg => { cfg.default.output = 'text'; },
      crlf,
    );
  });

  test('keeps a missing trailing newline missing', async () => {
    await expectEdit(
      c => c.set('a', 'x', '2'),
      '[profile a]\nx = 2',
      cfg => { cfg.a.x = '2'; },
      '[profile a]\nx = 1',
    );
  });

  test('refuses to replace a nested sub-section with a value', () => {
    const config = AwsConfigFile.parse(FIXTURE);
    expect(() => config.set('dev', 's3', 'x')).toThrow(/sub-section/);
    expect(config.toString()).toEqual(FIXTURE);
  });

  test.each([
    ['empty value', 'p', 'k', ''],
    ['value with a comment marker', 'p', 'k', 'a #b'],
    ['value with a newline', 'p', 'k', 'a\nb = c'],
    ['value with surrounding spaces', 'p', 'k', ' a'],
    ['key with =', 'p', 'a=b', 'v'],
    ['key with spaces', 'p', 'a b', 'v'],
    ['profile name with a space', 'a b', 'k', 'v'],
    ['profile name with a bracket', 'a]', 'k', 'v'],
    ['__proto__ profile', '__proto__', 'k', 'v'],
  ])('rejects %s', (_, profile, key, value) => {
    const config = AwsConfigFile.parse(FIXTURE);
    expect(() => config.set(profile, key, value)).toThrow(/Invalid/);
    expect(config.toString()).toEqual(FIXTURE);
  });
});

describe('hasProfile', () => {
  test.each([
    ['default', true],
    ['dev', true],
    ['quoted', true],
    ['dotted.name', true],
    ['nope', false],
    ['my-sso', false], // an sso-session, not a profile
    ['thing', false], // an unknown section type
  ])('%s: %s', (profile, expected) => {
    expect(AwsConfigFile.parse(FIXTURE).hasProfile(profile)).toBe(expected);
  });

  test('is true for a profile with no settings', () => {
    expect(AwsConfigFile.parse('[profile empty]\n').hasProfile('empty')).toBe(true);
  });
});

describe('setProfile', () => {
  test('updates, adds and removes keys, leaving nested blocks and everything else alone', async () => {
    const settings = { region: 'eu-central-1', output: 'yaml' };
    await expectEdit(
      c => c.setProfile('dev', settings),
      FIXTURE
        .replace('region   =   us-east-1', 'region   =   eu-central-1')
        .replace('cli_pager = less\n', '')
        .replace('mfa_serial = arn:aws:iam::123456789012:mfa/me\n', 'output = yaml\n'),
      cfg => {
        delete cfg.dev.cli_pager;
        delete cfg.dev.mfa_serial;
        Object.assign(cfg.dev, settings);
      },
    );
  });

  test('getProfile returns exactly what was set', () => {
    const config = AwsConfigFile.parse(FIXTURE);
    config.setProfile('dev', { a: '1', b: '2' });
    expect(config.getProfile('dev')).toEqual({ a: '1', b: '2' });
  });

  test('setting the current settings leaves the file byte-identical', async () => {
    const current = AwsConfigFile.parse(FIXTURE).getProfile('dev')!;
    await expectEdit(c => c.setProfile('dev', current), FIXTURE, () => {});
  });

  test('creates a new profile', async () => {
    await expectEdit(
      c => c.setProfile('new', { region: 'us-east-1', output: 'json' }),
      FIXTURE.replace(/\n$/, '\n\n[profile new]\nregion = us-east-1\noutput = json\n'),
      cfg => { cfg.new = { region: 'us-east-1', output: 'json' }; },
    );
  });

  test('creates an empty profile', () => {
    const config = AwsConfigFile.parse('');
    config.setProfile('empty', {});
    expect(config.toString()).toEqual('[profile empty]\n');
    expect(config.getProfile('empty')).toEqual({});
  });

  test('an empty object clears the settings but keeps the section', () => {
    const config = AwsConfigFile.parse('[profile a]\nx = 1\ny = 2\n');
    config.setProfile('a', {});
    expect(config.toString()).toEqual('[profile a]\n');
  });

  test.each([
    ['an invalid value in an existing profile', 'dev', { region: 'x', bad: '' }],
    ['an invalid value in a new profile', 'new', { region: 'x', bad: 'a #b' }],
    ['a key that is a nested block', 'dev', { region: 'x', s3: 'y' }],
  ])('changes nothing on %s', (_, profile, settings) => {
    const config = AwsConfigFile.parse(FIXTURE);
    expect(() => config.setProfile(profile, settings)).toThrow();
    expect(config.toString()).toEqual(FIXTURE);
    expect(config.hasProfile('new')).toBe(false);
  });
});

describe('delete', () => {
  test('removes every copy of the key, so an older one does not take over', async () => {
    await expectEdit(
      c => c.delete('dotted.name', 'region'),
      FIXTURE.replace('region = us-west-2\nregion = us-west-2-duplicate\n', ''),
      cfg => { delete cfg['dotted.name']; }, // the section is now empty, so the SDK drops it
    );
  });

  test('leaves the same key inside a sub-section alone', async () => {
    await expectEdit(
      c => c.delete('dev', 'region'),
      withLine(FIXTURE, 'region   =   us-east-1'),
      cfg => { delete cfg.dev.region; },
    );
  });

  test('does nothing if the key is not there', async () => {
    await expectEdit(c => c.delete('dev', 'nope'), FIXTURE, () => {});
  });
});

describe('deleteProfile', () => {
  test('removes every section of the profile and keeps everything else', async () => {
    const expected = FIXTURE
      .replace('  [profile dev]   ; indented header with a comment\nregion   =   us-east-1\ns3 =\n  max_concurrent_requests = 10\n  region = nested-region\ncli_pager = less\n\n', '')
      .replace('[profile dev]\nmfa_serial = arn:aws:iam::123456789012:mfa/me\n\n', '');
    await expectEdit(c => c.deleteProfile('dev'), expected, cfg => { delete cfg.dev; });
  });

  test('keeps the comment that belongs to the next section', async () => {
    const expected = FIXTURE.replace('[profile nested-last]\ns3 =\n  addressing_style = path\n\n', '');
    await expectEdit(c => c.deleteProfile('nested-last'), expected, cfg => { delete cfg['nested-last']; });
  });

  test('removes both [default] and [profile default]', async () => {
    await expectEdit(
      c => c.deleteProfile('default'),
      '[profile a]\nx = 1\n',
      cfg => { delete cfg.default; },
      '[default]\nx = 1\n[profile a]\nx = 1\n[profile default]\ny = 2\n',
    );
  });

  test('removing the last profile leaves no blank lines behind, and keeps the final newline', async () => {
    await expectEdit(
      c => c.deleteProfile('b'),
      '[profile a]\nx = 1\n',
      cfg => { delete cfg.b; },
      '[profile a]\nx = 1\n\n[profile b]\ny = 2\n',
    );
  });

  test('does nothing if the profile is not there', async () => {
    await expectEdit(c => c.deleteProfile('nope'), FIXTURE, () => {});
  });
});

describe('load and save', () => {
  test('round-trips a file byte for byte', async () => {
    await fs.writeFile(file, FIXTURE);
    const config = await AwsConfigFile.load(file);
    expect(config.file).toEqual(file);
    await config.save();
    expect(await fs.readFile(file, 'utf-8')).toEqual(FIXTURE);
  });

  test('changes are written only by save()', async () => {
    await fs.writeFile(file, FIXTURE);
    const config = await AwsConfigFile.load(file);
    config.set('default', 'output', 'text');
    config.deleteProfile('dev');
    expect(await fs.readFile(file, 'utf-8')).toEqual(FIXTURE);

    await config.save();
    expect((await AwsConfigFile.load(file)).toString()).toEqual(config.toString());
  });

  test('can save to another file', async () => {
    await fs.writeFile(file, FIXTURE);
    const other = path.join(dir, 'other');
    await (await AwsConfigFile.load(file)).save(other);
    expect(await fs.readFile(other, 'utf-8')).toEqual(FIXTURE);
  });

  test('loads a missing file as empty, and save() creates it (and its directory) readable only by the owner', async () => {
    const newFile = path.join(dir, 'sub', 'config');
    const config = await AwsConfigFile.load(newFile);
    expect(config.profileNames()).toEqual([]);
    config.set('default', 'region', 'us-east-1');
    await config.save();
    expect(await fs.readFile(newFile, 'utf-8')).toEqual(`[default]\nregion = us-east-1${os.EOL}`);
    expect((await fs.stat(newFile)).mode % 0o1000).toEqual(0o600);
  });

  test('passes on other read errors', async () => {
    await expect(AwsConfigFile.load(dir)).rejects.toThrow(/EISDIR/);
  });

  test('keeps the file mode', async () => {
    await fs.writeFile(file, FIXTURE);
    await fs.chmod(file, 0o640);
    await (await AwsConfigFile.load(file)).save();
    expect((await fs.stat(file)).mode % 0o1000).toEqual(0o640);
  });

  test('writes through a symlink instead of replacing it', async () => {
    const real = path.join(dir, 'real-config');
    await fs.writeFile(real, FIXTURE);
    await fs.symlink(real, file);
    const config = await AwsConfigFile.load(file);
    config.set('default', 'output', 'text');
    await config.save();
    expect((await fs.lstat(file)).isSymbolicLink()).toBe(true);
    expect(await fs.readFile(real, 'utf-8')).toEqual(FIXTURE.replace('output=json', 'output=text'));
  });

  test('leaves no temp files behind, and the old file intact, when the write fails', async () => {
    await fs.writeFile(file, FIXTURE);
    const config = await AwsConfigFile.load(file);
    config.set('default', 'region', 'x');

    const rename = jest.spyOn(fs, 'rename').mockRejectedValueOnce(new Error('disk full'));
    await expect(config.save()).rejects.toThrow('disk full');
    rename.mockRestore();
    expect(await fs.readdir(dir)).toEqual(['config']);
    expect(await fs.readFile(file, 'utf-8')).toEqual(FIXTURE);
  });
});

describe('configFilePath', () => {
  const saved = process.env.AWS_CONFIG_FILE;
  afterEach(() => {
    if (saved === undefined) delete process.env.AWS_CONFIG_FILE;
    else process.env.AWS_CONFIG_FILE = saved;
  });

  test('defaults to ~/.aws/config', () => {
    delete process.env.AWS_CONFIG_FILE;
    expect(configFilePath()).toEqual(path.join(os.homedir(), '.aws', 'config'));
  });

  test('uses AWS_CONFIG_FILE, expanding ~/ like the SDK', () => {
    process.env.AWS_CONFIG_FILE = '/tmp/x';
    expect(configFilePath()).toEqual('/tmp/x');
    process.env.AWS_CONFIG_FILE = '~/other';
    expect(configFilePath()).toEqual(path.join(os.homedir(), 'other'));
  });
});
