# CDK Atmosphere Client

Client for the Atmosphere service, which hands out AWS environments (account + region)
from a pool for the duration of a test run.

Has both a library interface and a CLI interface.

## Library

```ts
import { AtmosphereClient } from '@cdklabs/cdk-atmosphere-client';

const client = new AtmosphereClient('https://atmosphere.example.com');

// Waits (up to 10 minutes by default) until an environment is available
const allocation = await client.acquire({
  pool: 'release',
  requester: 'my-integ-tests',
});

const { account, region } = allocation.environment;
const { accessKeyId, secretAccessKey, sessionToken } = allocation.credentials;

let outcome = 'success';
try {
  // ... run tests in `account`/`region` using the allocation credentials ...

  // Refresh credentials if the run outlives them (see `allocation.credentialsExpiration`)
  const renewed = await client.renew(allocation.id);
} catch (e) {
  outcome = 'failure';
  throw e;
} finally {
  // Always release; this deactivates the credentials
  await client.release(allocation.id, outcome);
}
```

Options:

- `acquire({ timeoutSeconds, constraints })`: how long to wait for an environment, and
  constraints on which environment to hand out.
- `new AtmosphereClient(endpoint, { credentials, logStream })`: AWS credentials (static, or
  a credential provider) to sign requests with, and a stream to write log lines to
  (default `console.log`).

To sign requests with something other than the default credential chain, pass any AWS SDK v3
credential provider:

```ts
import { fromIni } from '@aws-sdk/credential-providers';

const client = new AtmosphereClient('https://atmosphere.example.com', {
  credentials: fromIni({ profile: 'atmosphere-caller' }),
});
```

## CLI

The package ships an `atmo` command. Set the endpoint once:

```sh
export AWS_ATMOSPHERE_ENDPOINT=https://atmosphere.example.com   # or pass --endpoint
```

### As an AWS profile (recommended)

`--make-profile` writes a profile to `~/.aws/config` whose `credential_process` renews
credentials automatically when they are about to expire.

When working with profiles, be careful to distinguish the `--profile` argument (credentials
used to call into the Atmosphere endpoint) from the `--atmo-profile` argument (name
of the profile to manipulate).

```sh
PROFILE=$(atmo acquire --profile $BASE_PROFILE --pool release --make-profile)
aws sts get-caller-identity --profile $PROFILE
atmo release --atmo-profile $PROFILE              # releases and deletes the profile
```

### As environment variables

```sh
eval "$(atmo --profile $BASE_PROFILE acquire --pool release --bash)"     # or --fish, or neither for JSON
# AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY, AWS_SESSION_TOKEN, ATMO_ALLOCATION_ID are now set
aws sts get-caller-identity

eval "$(atmo renew --profile $BASE_PROFILE --allocation $ATMO_ALLOCATION_ID --bash)"   # refresh credentials
atmo release --profile $BASE_PROFILE --allocation $ATMO_ALLOCATION_ID --outcome failure
```

`--outcome` defaults to `success`. `--requester` defaults to `<username>@atmocli`.
