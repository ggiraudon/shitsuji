import { execFileSync } from 'node:child_process';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import type { TestProject } from 'vitest/node';

let container: StartedPostgreSqlContainer | undefined;

/** Every container, network and volume an integration test starts carries this label (#162). */
const TEST_LABEL = 'shitsuji.test=1';

/** Best effort: a missing Docker daemon is the test's problem to report, not this cleanup's. */
function docker(args: string[]): string {
  try {
    return execFileSync('docker', args, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return '';
  }
}

/**
 * Remove what a killed or timed-out earlier run left behind: its `afterAll` never ran, so the
 * sandbox, gateway, network and volumes kept running and holding memory (#162). Containers go
 * first, then their networks and volumes. Never touches an unlabelled container.
 */
function removeLeftoverTestResources(): void {
  const ids = (value: string) => value.split(/\s+/).filter(Boolean);
  const containers = ids(docker(['ps', '-aq', '--filter', `label=${TEST_LABEL}`]));
  const networks = ids(docker(['network', 'ls', '-q', '--filter', `label=${TEST_LABEL}`]));
  const volumes = ids(docker(['volume', 'ls', '-q', '--filter', `label=${TEST_LABEL}`]));

  if (containers.length) docker(['rm', '-f', ...containers]);
  if (networks.length) docker(['network', 'rm', ...networks]);
  if (volumes.length) docker(['volume', 'rm', '-f', ...volumes]);
  if (containers.length + networks.length + volumes.length > 0) {
    console.log(
      `Removed leftover test resources: ${containers.length} containers, ` +
        `${networks.length} networks, ${volumes.length} volumes.`,
    );
  }
}

/** Starts one Postgres (same image as compose.yaml) for the whole integration run. */
export async function setup(project: TestProject) {
  try {
    removeLeftoverTestResources();
  } catch {
    // A cleanup failure must not hide the real error from starting the database.
  }
  const started = await new PostgreSqlContainer('pgvector/pgvector:pg17')
    .withDatabase('shitsuji')
    .withUsername('shitsuji')
    .withPassword('shitsuji')
    // Labelled so a killed run's leftover is caught by the next cleanup; capped like the Compose
    // service so a test database cannot grow into the whole VM (#162).
    .withLabels({ 'shitsuji.test': '1' })
    .withResourcesQuota({ memory: 1024 * 1024 * 1024 })
    .start();
  container = started;
  project.provide('postgresUrl', started.getConnectionUri());
}

export async function teardown() {
  await container?.stop();
}

declare module 'vitest' {
  export interface ProvidedContext {
    postgresUrl: string;
  }
}
