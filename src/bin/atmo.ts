import { promises as fs } from 'fs';
import { parseArgs } from 'node:util';
import * as os from 'os';
import * as path from 'path';
import { fromNodeProviderChain } from '@aws-sdk/credential-providers';
import { Allocation, AtmosphereClient, Credentials } from '../client';
import { AwsConfigFile } from '../util/aws-config-file';

const GLOBAL_OPTIONS = {
  help: { short: 'h', type: 'boolean' },
  endpoint: { short: 'e', type: 'string', default: process.env.AWS_ATMOSPHERE_ENDPOINT },
  verbose: { short: 'v', type: 'boolean' },
  profile: { short: 'p', type: 'string', default: process.env.AWS_PROFILE },
} satisfies NonNullable<Parameters<typeof parseArgs>[0]>['options'];

const FISHBASH = {
  bash: { type: 'boolean' },
  fish: { type: 'boolean' },
} satisfies NonNullable<Parameters<typeof parseArgs>[0]>['options'];

async function main() {
  const args = process.argv.slice(2);
  const { values, positionals } = parseArgs({
    args,
    options: {
      ...GLOBAL_OPTIONS,
    },
    strict: false,
  });

  const commands: Record<string, (client: AtmosphereClient, args: string[]) => Promise<void>> = {
    'acquire': commandAcquire,
    'release': commandRelease,
    'admin-list': commandAdminList,
    'admin-dangerously-acquire': commandAdminDangerouslyAcquire,
    'creds': commandCreds,
    'renew': commandRenew,
  };

  if (values.help || positionals.length === 0 || !commands[positionals[0]]) {
    console.log([
      'Usage: atmo [options] <command>',
      'Options:',
      '    -h, --help       Show help',
      '    -e, --endpoint   Set the AWS Atmosphere endpoint (or $AWS_ATMOSPHERE_ENDPOINT)',
      '    -p, --profile    Specify the AWS profile to call into Atmosphere',
      '    -v, --verbose    Enable verbose output',
      '',
      'atmo acquire [--make-profile|-m] [--requester|-r <requester>] --pool|-o <pool> [--bash|--fish]',
      '    Acquires an environment from the given pool. Returns the allocation ID, or a new',
      '    AWS profile name if --make-profile is specified. Refreshing in the created profile requires either refreshable',
      '    ambient credentials (like in ECS) or a refreshable base profile.',
      '',
      'atmo release [--outcome|-o <outcome>] [--atmo-profile|-P <profile>] [--allocation|-a <allocation-id>]',
      '    Releases the environment associated with the given allocation ID or Atmosphere-created profile.',
      '    Exactly one must be specified, a profile will be deleted.',
      '',
      'atmo admin-list [--pools]',
      '    Lists all environments using the admin endpoint (requires additional permissions).',
      '    Or only list the pools and not the individual accounts.',
      '',
      'atmo admin-dangerously-acquire --pool|-o <pool> --account|-a <account> --region|-r <region> [--bash|--fish]',
      '    Acquire a specific environment (unlocked) from the given pool, account, and region using the admin endpoint.',
      '',
      'atmo renew [--allocation|-a <allocation-id>] [--bash|--fish]',
      '    Renews the credentials for the environment associated with the given allocation.',
    ].join('\n'));
    process.exit(0);
  }

  const endpoint = values.endpoint;
  if (!endpoint || typeof endpoint !== 'string') {
    throw new Error('Set --endpoint or $AWS_ATMOSPHERE_ENDPOINT');
  }

  const client = new AtmosphereClient(endpoint, {
    credentials: values.profile && typeof values.profile === 'string' ? fromNodeProviderChain({ profile: values.profile }) : undefined,
    logStream: values.verbose ? process.stderr : { write: () => {} },
  });
  const command = positionals[0];
  args.splice(args.indexOf(command), 1);
  await commands[command](client, args);
}

async function commandAcquire(client: AtmosphereClient, args: string[]) {
  const { values: options } = parseArgs({
    args,
    options: {
      ...GLOBAL_OPTIONS,
      'make-profile': { short: 'm', type: 'boolean' },
      'requester': { short: 'r', type: 'string' },
      'pool': { short: 'o', type: 'string' },
      ...FISHBASH,
    },
    allowPositionals: true,
  });

  const requester = options.requester ?? `${os.userInfo().username}@atmocli`;
  const pool = options.pool;
  if (!pool) {
    throw new Error('--pool is required');
  }

  const allocation = await client.acquire({
    pool,
    requester,
  });

  if (options['make-profile']) {
    if (!options.profile && !(process.env.AWS_CONTAINER_CREDENTIALS_FULL_URI || process.env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI)) {
      console.error('(refreshing credentials in this profile may not work unless --profile is specified)');
    }
    console.log(await createProfileForAllocation(client.endpoint, allocation, options.profile));
  } else {
    console.log(formatCredentialsResponseForShell(allocation, options));
  }
}

async function commandRenew(client: AtmosphereClient, args: string[]) {
  const { values: options } = parseArgs({
    args,
    options: {
      ...GLOBAL_OPTIONS,
      allocation: { short: 'a', type: 'string' },
      ...FISHBASH,
    },
    allowPositionals: true,
  });

  const allocation = options.allocation;
  if (!allocation) {
    throw new Error('allocation is required');
  }

  const response = await client.renew(allocation);
  console.log(formatCredentialsResponseForShell(response, options));
}

async function commandRelease(client: AtmosphereClient, args: string[]) {
  const { values } = parseArgs({
    args,
    options: {
      ...GLOBAL_OPTIONS,
      'outcome': { short: 'o', type: 'string' },
      'atmo-profile': { short: 'P', type: 'string' },
      'allocation': { short: 'a', type: 'string' },
    },
    allowPositionals: true,
  });

  const outcome = values.outcome ?? 'success';
  if (!!values['atmo-profile'] === !!values.allocation) {
    throw new Error('Exactly one of --profile or --allocation must be specified');
  }
  if (values.allocation) {
    await client.release(values.allocation, outcome);
  } else {
    await releaseProfileAllocation(values['atmo-profile']!, (id) => client.release(id, outcome));
  }
}

async function commandAdminList(client: AtmosphereClient, args: string[]) {
  const { values } = parseArgs({
    args,
    options: {
      ...GLOBAL_OPTIONS,
      pools: { type: 'boolean' },
    },
    allowPositionals: true,
  });

  const result = await client.admin().listEnvironments();

  if (values.pools) {
    const pools = Array.from(new Set(result.map(env => env.pool))).sort();
    for (const pool of pools) {
      console.log(pool);
    }
  } else {
    console.log(JSON.stringify(result, undefined, 2));
  }
}

async function commandCreds(client: AtmosphereClient, args: string[]) {
  const { values: options } = parseArgs({
    args,
    options: {
      ...GLOBAL_OPTIONS,
      'atmo-profile': { short: 'P', type: 'string' },
    },
    allowPositionals: true,
  });

  const profileName = options['atmo-profile'];
  if (!profileName) {
    throw new Error('atmo-profile name is required');
  }

  let allocation = await readAllocation(profileName);

  if (allocation.credentialsExpiration) {
    const remainingLifetimeMs = Date.parse(allocation.credentialsExpiration) - Date.now();
    if (remainingLifetimeMs <= 5 * 60 * 1000) {
      allocation = await client.renew(allocation.id);
      await writeAllocation(profileName, allocation);
    }
  }

  const response: SdkCredentialProcessOutput = {
    Version: 1,
    AccessKeyId: allocation.credentials.accessKeyId,
    SecretAccessKey: allocation.credentials.secretAccessKey,
    SessionToken: allocation.credentials.sessionToken,
    Expiration: allocation.credentialsExpiration,
    AccountId: allocation.environment.account,
  };

  console.log(JSON.stringify(response, undefined, 2));
}

async function commandAdminDangerouslyAcquire(client: AtmosphereClient, args: string[]) {
  const { values: options } = parseArgs({
    args,
    options: {
      ...GLOBAL_OPTIONS,
      pool: { short: 'o', type: 'string' },
      account: { short: 'a', type: 'string' },
      region: { short: 'r', type: 'string' },
      ...FISHBASH,
    },
    allowPositionals: true,
  });

  const pool = options.pool;
  const account = options.account;
  const region = options.region;

  if (!pool || !account || !region) {
    throw new Error('Usage: atmo admin-dangerously-acquire --pool <pool> --account <account> --region <region>');
  }

  const result = await client.admin().dangerouslyAcquireSession({
    account,
    pool,
    region,
  });

  console.log(formatCredentialsResponseForShell(result, options));
}

function formatCredentialsResponseForShell(response: { credentials: Credentials; id?: string }, options: { bash?: boolean; fish?: boolean }) {
  const creds = response.credentials;
  if (options.bash) {
    return [
      `export AWS_ACCESS_KEY_ID=${creds.accessKeyId}`,
      `export AWS_SECRET_ACCESS_KEY=${creds.secretAccessKey}`,
      `export AWS_SESSION_TOKEN=${creds.sessionToken}`,
      ...response.id ? [`export ATMO_ALLOCATION_ID=${response.id}`] : [],
    ].join('\n');
  } else if (options.fish) {
    return [
      `set -x AWS_ACCESS_KEY_ID ${creds.accessKeyId}`,
      `set -x AWS_SECRET_ACCESS_KEY ${creds.secretAccessKey}`,
      `set -x AWS_SESSION_TOKEN ${creds.sessionToken}`,
      ...response.id ? [`set -x ATMO_ALLOCATION_ID ${response.id}`] : [],
    ].join('\n');
  } else {
    return JSON.stringify(response, undefined, 2);
  }
}

async function createProfileForAllocation(endpoint: string, allocation: Allocation, baseProfileName?: string): Promise<string> {
  const config = await AwsConfigFile.load();

  let profileName = randomProfileName();
  while (config.hasProfile(profileName)) {
    profileName = randomProfileName();
  }

  await writeAllocation(profileName, allocation);

  config.setProfile(profileName, {
    credential_process: [
      process.execPath,
      ...process.execArgv,
      process.argv[1],
      'creds',
      ...(baseProfileName ? [`--profile=${baseProfileName}`] : []),
      `--endpoint=${endpoint}`,
      `--atmo-profile=${profileName}`,
    ].map(x => x.includes(' ') ? `"${x}"` : x)
      .join(' '),
  });
  await config.save();

  return profileName;
}

async function releaseProfileAllocation(profileName: string, doRelease: (id: string) => Promise<void>): Promise<void> {
  try {
    const allocation = await readAllocation(profileName);
    await doRelease(allocation.id);
    await fs.rm(allocationFile(profileName), { force: true });

    const config = await AwsConfigFile.load();
    if (config.hasProfile(profileName)) {
      config.deleteProfile(profileName);
      await config.save();
    }
  } catch (e: any) {
    if (e.code === 'ENOENT') {
      return;
    }
    throw e;
  }
}


function randomProfileName(): string {
  return `atmo-${Math.random().toString(36).substring(2, 10)}`;
}

async function writeAllocation(profileName: string, allocation: Allocation): Promise<void> {
  await fs.mkdir(path.dirname(allocationFile(profileName)), { recursive: true });
  await fs.writeFile(allocationFile(profileName), JSON.stringify(allocation, undefined, 2), 'utf-8');
}

async function readAllocation(profileName: string): Promise<Allocation> {
  const data = await fs.readFile(allocationFile(profileName), 'utf-8');
  return JSON.parse(data);
}

function allocationFile(profileName: string): string {
  return `${process.env.HOME}/.aws/atmo/${profileName}.json`;
}

interface SdkCredentialProcessOutput {
  Version: 1;
  AccessKeyId: string;
  SecretAccessKey: string;
  SessionToken: string;
  Expiration?: string;
  AccountId?: string;
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});