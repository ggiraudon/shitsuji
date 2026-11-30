import {
  SANDBOX_ROUTES,
  capabilitiesReplySchema,
  viewerCredentialsReplySchema,
} from '@shitsuji/sandbox-protocol';
import type { Logger } from '../../../ports/Logger.js';
import type {
  DriverHealth,
  FullViewerCredentials,
  LeaseRequest,
  Sandbox,
  SandboxCapabilities,
  SandboxDriver,
  ViewerCredentials,
} from '../../../ports/SandboxDriver.js';
import {
  SandboxClient,
  ShitsujiBrowser,
  ShitsujiDesktop,
  ShitsujiEgress,
  ShitsujiExec,
  ShitsujiFiles,
} from './ShitsujiSandbox.js';

/** How to reach the shitsuji sandbox: the daemon's URL, the shared token and the logger. */
export interface ShitsujiDriverOptions {
  /** The sandboxd service, e.g. http://sandbox:4555. */
  baseUrl: string;
  /** The generated token, from `<dataDir>/sandbox.token`; never logged. */
  token: string;
  /** Structured logger; driver failures are reported by the service that owns it. */
  log: Logger;
  /** Injected in tests. */
  fetch?: typeof fetch;
}

/**
 * F08's own sandbox driver (S48): `sandboxd` in the `sandbox` container, reached over the internal
 * network. It claims the LAN is blocked because the sandbox has no route out except egress-proxy,
 * and no credential swapping (that is F12's proxy, later).
 */
export class ShitsujiSandboxDriver implements SandboxDriver {
  readonly id = 'shitsuji';
  /** The HTTP client shared by every port this driver hands out. */
  private readonly client: SandboxClient;

  constructor(
    /** The daemon URL, token and fetch seam. */
    private readonly options: ShitsujiDriverOptions,
  ) {
    this.client = new SandboxClient({
      baseUrl: options.baseUrl,
      token: options.token,
      ...(options.fetch && { fetch: options.fetch }),
    });
  }

  async capabilities(): Promise<SandboxCapabilities> {
    const reply = await this.client.call(SANDBOX_ROUTES.capabilities, capabilitiesReplySchema);
    return {
      files: { roots: reply.files.roots.map((root) => `/${root}`) },
      exec: { maxTimeoutMs: reply.exec.maxTimeoutMs },
      ...(reply.desktop && { desktop: reply.desktop }),
      ...(reply.browser && { browser: reply.browser }),
      egress: { lanBlocked: true, credentialSwap: false },
    };
  }

  async open(_lease: LeaseRequest): Promise<Sandbox> {
    const capabilities = await this.capabilities();
    const desktop = capabilities.desktop;
    return {
      files: new ShitsujiFiles(this.client),
      exec: new ShitsujiExec(this.client, capabilities.exec!.maxTimeoutMs),
      ...(desktop && { desktop: new ShitsujiDesktop(this.client, desktop.accessibility) }),
      ...(capabilities.browser && { browser: new ShitsujiBrowser(this.client) }),
      egress: new ShitsujiEgress(this.client),
      close: async () => undefined,
    };
  }

  async viewerCredentials(): Promise<ViewerCredentials> {
    const reply = await this.client.call(
      SANDBOX_ROUTES.viewerCredentials,
      viewerCredentialsReplySchema,
    );
    return { viewOnlyPassword: reply.viewOnly };
  }

  async fullViewerCredentials(): Promise<FullViewerCredentials> {
    return this.client.fullViewerCredentials();
  }

  async health(): Promise<DriverHealth> {
    return this.client.health();
  }
}
