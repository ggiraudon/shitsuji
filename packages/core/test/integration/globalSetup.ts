import { execFileSync } from 'node:child_process';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import type { TestProject } from 'vitest/node';
import { TEST_LABEL, isProcessAlive, isStaleTestResource, testLabels } from './testResources.js';

let container: StartedPostgreSqlContainer | undefined;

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

type ResourceKind = 'container' | 'network' | 'volume';

/** The labelled resources of one kind, alive or not. */
function listLeftovers(kind: ResourceKind): string[] {
  const list = kind === 'container' ? ['ps', '-aq'] : [kind, 'ls', '-q'];
  return docker([...list, '--filter', `label=${TEST_LABEL}`])
    .split(/\s+/)
    .filter(Boolean);
}

/** A resource's labels, or undefined when it vanished or Docker could not tell us. */
function labelsOf(kind: ResourceKind, id: string): Record<string, string | undefined> | undefined {
  const expression = kind === 'container' ? '{{json .Config.Labels}}' : '{{json .Labels}}';
  const json = docker(['inspect', '--type', kind, '--format', expression, id]);
  if (!json) return undefined;
  try {
    const labels: unknown = JSON.parse(json);
    return labels && typeof labels === 'object'
      ? (labels as Record<string, string | undefined>)
      : undefined;
  } catch {
    return undefined;
  }
}

/** The leftovers whose owning process is gone (or that are too old); never another live run's. */
function staleLeftovers(kind: ResourceKind, now = Date.now()): string[] {
  return listLeftovers(kind).filter((id) => {
    const labels = labelsOf(kind, id);
    return labels !== undefined && isStaleTestResource(labels, { isAlive: isProcessAlive, now });
  });
}

/**
 * Remove what a killed or timed-out earlier run left behind: its `afterAll` never ran, so the
 * sandbox, gateway, network and volumes kept running and holding memory (#162). Scoped by the
 * owner pid in the labels, so another worktree's live run is left alone. Containers go first, then
 * their networks and volumes.
 */
function removeLeftoverTestResources(): void {
  const containers = staleLeftovers('container');
  if (containers.length) docker(['rm', '-f', ...containers]);
  const networks = staleLeftovers('network');
  if (networks.length) docker(['network', 'rm', ...networks]);
  const volumes = staleLeftovers('volume');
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
    // withResourcesQuota takes memory in GB in testcontainers 11 (it multiplies by 1024³), so this
    // is 1 GB. Labelled so a killed run's leftover is caught by the next cleanup (#162).
    .withLabels(testLabels())
    .withResourcesQuota({ memory: 1 })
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
