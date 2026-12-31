/**
 * Read and edit the AWS shared config file (~/.aws/config).
 *
 * Changes are made line by line, so comments, blank lines, spacing, nested sub-sections,
 * line endings and sections this module doesn't understand all stay as they are. Lines are
 * classified the same way the AWS SDK for JavaScript (`@smithy/core/config` `parseIni`) reads
 * them, so an edit changes exactly the value the SDK would read.
 */
import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';

/** Same as the SDK: a `#` or `;` at line start or after whitespace starts a comment. */
const COMMENT_RE = /(^|\s)[;#]/;
/** Same as the SDK: `[<type> <name>]` or `[<type> "<name>"]`. */
const PREFIXED_SECTION_RE = /^([\w-]+)\s(["'])?([\w-@+.%:/]+)\2$/;
const SECTION_TYPES = ['profile', 'sso-session', 'services'];
const PROFILE_NAME_RE = /^[\w-@+.%:/]+$/;

type Line =
  | { kind: 'other' }
  | { kind: 'section'; name?: string }
  /** A top-level `key = value`. `section` is undefined for keys the SDK ignores. */
  | { kind: 'key'; section?: string; key: string; value: string }
  /** `key =` with an empty value. The SDK reads the indented lines that follow as `key.subkey`. */
  | { kind: 'subsection'; section?: string; key: string }
  | { kind: 'subkey'; section?: string };

/** Classify each line exactly like the SDK's `parseIni`. */
function classify(lines: string[]): Line[] {
  let section: string | undefined;
  let subsection: string | undefined;
  return lines.map((raw): Line => {
    const line = raw.split(COMMENT_RE)[0].trim();
    if (line.startsWith('[') && line.endsWith(']')) {
      subsection = undefined;
      const name = line.substring(1, line.length - 1);
      const m = PREFIXED_SECTION_RE.exec(name);
      section = m ? (SECTION_TYPES.includes(m[1]) ? `${m[1]}.${m[3]}` : undefined) : name;
      return { kind: 'section', name: section };
    }
    const eq = line.indexOf('=');
    if (eq <= 0) return { kind: 'other' };
    const key = line.substring(0, eq).trim();
    const value = line.substring(eq + 1).trim();
    if (value === '') {
      subsection = key;
      return { kind: 'subsection', section, key };
    }
    if (subsection && raw.trimStart() === raw) subsection = undefined;
    return subsection ? { kind: 'subkey', section } : { kind: 'key', section, key, value };
  });
}

/** Internal section names the SDK reads for this profile. */
function sectionNamesFor(profile: string, parsed: Line[]): string[] {
  if (profile === '__proto__' || !PROFILE_NAME_RE.test(profile)) {
    throw new Error(`Invalid profile name: ${JSON.stringify(profile)}`);
  }
  if (profile !== 'default') return [`profile.${profile}`];
  // If the file has a [profile default] section, the SDK reads that and ignores [default].
  return parsed.some(l => l.kind === 'section' && l.name === 'profile.default') ? ['profile.default'] : ['default'];
}

function headerFor(sectionName: string): string {
  return sectionName === 'default' ? '[default]' : `[${sectionName.replace('.', ' ')}]`;
}

function validateKeyValue(key: string, value?: string) {
  if (!/^[^\s=#;[\]]+$/.test(key)) throw new Error(`Invalid key: ${JSON.stringify(key)}`);
  // An empty value would start a sub-section, and a comment marker would cut the value short.
  if (value !== undefined && (value.trim() === '' || /[\r\n]/.test(value) || COMMENT_RE.test(value) || value !== value.trim())) {
    throw new Error(`Invalid value for ${key}: ${JSON.stringify(value)}`);
  }
}

/** The config file, found the same way the SDK finds it. */
export function configFilePath(): string {
  const file = process.env.AWS_CONFIG_FILE || path.join(os.homedir(), '.aws', 'config');
  return file.startsWith('~/') ? path.join(os.homedir(), file.slice(2)) : file;
}

/** Replace the value in a `key = value` line, keeping its spacing and any trailing comment. */
function replaceValue(raw: string, value: string): string {
  const c = raw.search(COMMENT_RE);
  const content = c === -1 ? raw : raw.slice(0, c);
  const comment = c === -1 ? '' : raw.slice(c);
  return content.replace(/(=\s*)\S.*?(\s*)$/, `$1${value}$2`) + comment;
}

/**
 * An AWS config file, loaded into memory.
 *
 * Inspect and change it with the methods below, then call `save()` to write it back.
 * Only the lines you change are touched.
 */
export class AwsConfigFile {
  /** Load a config file. A missing file loads as empty, and `save()` creates it. */
  public static async load(file = configFilePath()): Promise<AwsConfigFile> {
    try {
      return AwsConfigFile.parse(await fs.readFile(file, 'utf-8'), file);
    } catch (e: any) {
      if (e.code !== 'ENOENT') throw e;
      return new AwsConfigFile(file, [''], os.EOL);
    }
  }

  /** Parse config file contents. `file` is where `save()` writes to. */
  public static parse(text: string, file = configFilePath()): AwsConfigFile {
    // shortcut: a file that mixes line endings is saved with the first one used everywhere.
    return new AwsConfigFile(file, text.split(/\r?\n/), text.includes('\r\n') ? '\r\n' : '\n');
  }

  private parsed: Line[];

  private constructor(public readonly file: string, private lines: string[], private readonly eol: string) {
    this.parsed = classify(lines);
  }

  /** Names of the profiles the SDK sees, in file order. */
  public profileNames(): string[] {
    const names = new Set<string>();
    for (const l of this.parsed) {
      if (l.kind !== 'section' || !l.name) continue;
      if (l.name === 'default' || l.name === 'profile.default') names.add('default');
      else if (l.name.startsWith('profile.')) names.add(l.name.slice('profile.'.length));
    }
    return [...names];
  }

  /** A profile's top-level settings, as the SDK sees them. Sub-sections are not returned. */
  public getProfile(profile: string): Record<string, string> | undefined {
    const names = sectionNamesFor(profile, this.parsed);
    if (!this.parsed.some(l => l.kind === 'section' && names.includes(l.name!))) return undefined;
    const out: Record<string, string> = {};
    for (const l of this.parsed) {
      if (l.kind === 'key' && names.includes(l.section!)) out[l.key] = l.value;
    }
    return out;
  }

  /** One top-level setting of a profile. */
  public get(profile: string, key: string): string | undefined {
    return this.getProfile(profile)?.[key];
  }

  /** Whether the SDK would find this profile (even if it has no settings). */
  public hasProfile(profile: string): boolean {
    return this.getProfile(profile) !== undefined;
  }

  /**
   * Make a profile's top-level settings exactly `settings`, creating the profile if needed.
   *
   * Changed keys are updated in place, new ones are added and missing ones are removed.
   * Nested sub-sections are left alone. If any setting is invalid, nothing changes.
   */
  public setProfile(profile: string, settings: Record<string, string>): void {
    const before = this.lines.slice();
    try {
      if (!this.hasProfile(profile)) this.addSection(sectionNamesFor(profile, this.parsed)[0]);
      const wanted = new Set(Object.keys(settings));
      for (const key of Object.keys(this.getProfile(profile)!)) {
        if (!wanted.has(key)) this.delete(profile, key);
      }
      for (const [key, value] of Object.entries(settings)) this.set(profile, key, value);
    } catch (e) {
      this.lines = before;
      this.reparse();
      throw e;
    }
  }

  /** Set a top-level setting in a profile, creating the profile if needed. */
  public set(profile: string, key: string, value: string): void {
    validateKeyValue(key, value);
    const { lines, parsed } = this;
    const names = sectionNamesFor(profile, parsed);
    const inProfile = (l: Line) => l.kind !== 'section' && l.kind !== 'other' && names.includes(l.section!);

    if (parsed.some(l => l.kind === 'subsection' && l.key === key && inProfile(l))) {
      throw new Error(`${key} is a nested sub-section in profile ${profile}; not replacing it with a value`);
    }

    // The SDK uses the last occurrence of a key, so that's the one to change.
    const existing = parsed.map((l, i) => (l.kind === 'key' && l.key === key && inProfile(l) ? i : -1)).filter(i => i >= 0);
    if (existing.length > 0) {
      const i = existing[existing.length - 1];
      lines[i] = replaceValue(lines[i], value);
      return this.reparse();
    }

    const headers = parsed.map((l, i) => (l.kind === 'section' && names.includes(l.name!) ? i : -1)).filter(i => i >= 0);
    if (headers.length === 0) {
      this.addSection(names[0]);
      return this.set(profile, key, value);
    }

    // Add the key after the last setting in the last matching section. Blank lines and comments
    // after that (which usually belong to the next section) stay below it.
    const start = headers[headers.length - 1];
    let last = start;
    for (let i = start + 1; i < parsed.length && parsed[i].kind !== 'section'; i++) {
      if (parsed[i].kind !== 'other') last = i;
    }
    // Not indented, so the SDK also reads it as the end of any sub-section above it.
    lines.splice(last + 1, 0, `${key} = ${value}`);
    this.reparse();
  }

  /** Remove a top-level setting from a profile (every copy of it, so no older value takes over). */
  public delete(profile: string, key: string): void {
    validateKeyValue(key);
    const names = sectionNamesFor(profile, this.parsed);
    this.keepLines(this.parsed.map(l => !(l.kind === 'key' && l.key === key && names.includes(l.section!))));
  }

  /**
   * Remove a profile: every section the SDK would read for it, up to the next section header.
   * For `default`, both `[default]` and `[profile default]` are removed.
   */
  public deleteProfile(profile: string): void {
    const { lines, parsed } = this;
    const names = sectionNamesFor(profile, parsed);
    const targets = profile === 'default' ? ['default', 'profile.default'] : names;
    const keep = parsed.map(() => true);
    // Never remove the empty string after the final newline, so the file still ends with one.
    const limit = lines[lines.length - 1] === '' ? parsed.length - 1 : parsed.length;
    for (let i = 0; i < parsed.length; i++) {
      const l = parsed[i];
      if (l.kind !== 'section' || !targets.includes(l.name!)) continue;
      let end = i + 1;
      while (end < limit && parsed[end].kind !== 'section') end++;
      // Keep a comment block that sits right above the next section: it's about that section.
      let keepFrom = end;
      while (keepFrom > i + 1 && parsed[keepFrom - 1].kind === 'other') keepFrom--;
      while (keepFrom < end && lines[keepFrom].trim() === '') keepFrom++;
      // At the end of the file, also drop the blank lines that separated this section.
      let removeFrom = i;
      if (end === limit && keepFrom === end) {
        while (removeFrom > 0 && lines[removeFrom - 1].trim() === '') removeFrom--;
      }
      for (let j = removeFrom; j < keepFrom; j++) keep[j] = false;
      i = end - 1;
    }
    this.keepLines(keep);
  }

  /** The file contents, as `save()` would write them. */
  public toString(): string {
    return this.lines.join(this.eol);
  }

  /** Write the file back (or to another path). */
  public async save(file = this.file): Promise<void> {
    // Write through symlinks (dotfile managers often symlink ~/.aws/config) and keep the file mode.
    const target = await fs.realpath(file).catch(() => file);
    // eslint-disable-next-line no-bitwise
    const mode = await fs.stat(target).then(s => s.mode & 0o777, () => 0o600);
    await fs.mkdir(path.dirname(target), { recursive: true });
    // Write a temp file, then rename, so a crash can't leave a half-written config.
    const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
    try {
      await fs.writeFile(tmp, this.toString(), { mode });
      await fs.chmod(tmp, mode); // writeFile's mode is filtered by the umask
      await fs.rename(tmp, target);
    } catch (e) {
      await fs.rm(tmp, { force: true });
      throw e;
    }
  }

  /** Add an empty section at the end, keeping the trailing newline (if any) last. */
  private addSection(sectionName: string) {
    const { lines } = this;
    const trailing = lines.length > 0 && lines[lines.length - 1] === '' ? lines.pop() : undefined;
    if (lines.length > 0 && lines[lines.length - 1].trim() !== '') lines.push('');
    lines.push(headerFor(sectionName));
    if (trailing !== undefined) lines.push(trailing);
    this.reparse();
  }

  private keepLines(keep: boolean[]) {
    this.lines = this.lines.filter((_, i) => keep[i]);
    this.reparse();
  }

  private reparse() {
    this.parsed = classify(this.lines);
  }
}
