/**
 * The pinned noVNC client, loaded from core's `/desktop/vendor/novnc/` route rather than bundled
 * (S67). The tab therefore uses the same client and relay as the standalone viewer (S51); only the
 * React shell around it is new.
 */

/** The route core serves the pinned `@novnc/novnc` tree from. */
export const NOVNC_CLIENT_URL = '/desktop/vendor/novnc/core/rfb.js';

/** What the tab sets on one noVNC connection. */
export interface NovncOptions {
  credentials?: { password?: string };
  shared?: boolean;
}

/** The parts of noVNC's RFB object the tab uses. */
export interface NovncConnection {
  /** True blocks every keyboard and pointer event; the tab sets it unless the owner has control. */
  viewOnly: boolean;
  /** Fit the remote screen to the holder instead of showing scrollbars. */
  scaleViewport: boolean;
  addEventListener(
    type: 'connect' | 'disconnect' | 'securityfailure',
    listener: (event: { detail?: { clean?: boolean } }) => void,
  ): void;
  disconnect(): void;
  focus?(): void;
}

/** Constructs one connection; the loaded client's default export has this shape. */
export type CreateNovnc = (
  target: HTMLElement,
  url: string,
  options: NovncOptions,
) => NovncConnection;

/** Loads the client on demand; tests pass a fake so no network is touched. */
export type LoadNovnc = () => Promise<CreateNovnc>;

interface NovncModule {
  default: new (target: HTMLElement, url: string, options: NovncOptions) => NovncConnection;
}

/** Fetch the client from core and adapt its constructor to `CreateNovnc`. */
export const loadNovnc: LoadNovnc = async () => {
  const url = NOVNC_CLIENT_URL;
  const module = (await import(/* @vite-ignore */ url)) as unknown as NovncModule;
  return (target, streamUrl, options) => new module.default(target, streamUrl, options);
};
